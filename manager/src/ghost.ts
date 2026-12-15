// Resolving the Ghost image a site runs to one exact artifact.
//
// The requested tag is pulled, and the pulled image is asked for its
// repository digest, its own version and its layout. Only the layout of the
// `next` variants is supported: an image installed by Ghost-CLI, as the older
// `-alpine` variants are, is refused. The pin written is `ghost@sha256:...`: a tag can move between two
// requests and on the next `docker compose pull`; a digest cannot. Changing
// GHOST_VERSION alone never changes what a site runs.
import { major, valid } from 'semver';
import { DaemonError, inspectImage, pullImage } from './docker/client.ts';
import { DaemonTimeout, DaemonUnreachable } from './docker/transport.ts';
import { CliError } from './errors.ts';
import type { Io } from './io.ts';

export const DEFAULT_IMAGE = 'ghost';

/**
 * Ghost's nightly builds, one a day: an opt-in channel, never for production
 * (docs/configuration.md#ghost-channel). Each build is tagged by the major in
 * its ghost/package.json, `<major>` and `<major>-YYYYMMDD`; the builds of
 * Ghost's main branch also move `latest` and `YYYYMMDD`. While the next major
 * is built from its own branch, `latest` and the next major's tag differ.
 * Never tagged by version: each reports a prerelease version with its commit,
 * such as 6.70.1-rc.0+53d6a80, so two builds can share a version.
 */
export const NIGHTLY_IMAGE = 'ghost/nightly';
export const NIGHTLY_LATEST = 'latest';
/** `latest`, a build's date (YYYYMMDD), a major (`7`), or a major's build by date (`7-20261215`). */
export const NIGHTLY_TAG = /^(latest|\d{8}|[1-9]\d{0,3}(-\d{8})?)$/;
/** What a nightly tag can be, for a message refusing another. */
export const NIGHTLY_TAG_FORMS =
    'a major, such as 7, a build date, such as 20261015 or 7-20261015, or latest';

/**
 * The nightly tag a site on `version` follows: its major's, so a site keeps to
 * its major's builds whichever major `latest` has moved to. Null when the
 * version names no major.
 */
export function nightlyTrack(version: string): string | null {
    return valid(version) === null ? null : String(major(version));
}

export const GHOST_CHANNELS = ['stable', 'nightly'] as const;
export type GhostChannel = (typeof GHOST_CHANNELS)[number];

/** The channel a site's Ghost image is on: its repository says. */
export const ghostChannelOf = (image: string): GhostChannel =>
    image === NIGHTLY_IMAGE ? 'nightly' : 'stable';

export const channelImage = (channel: GhostChannel): string =>
    channel === 'nightly' ? NIGHTLY_IMAGE : DEFAULT_IMAGE;
/** The `next` variants install Ghost directly under /home/ghost. */
export const DEFAULT_TAG = '6-next-alpine';
const DEFAULT_VARIANT = DEFAULT_TAG.slice(DEFAULT_TAG.indexOf('-') + 1);
/**
 * The oldest Ghost an import accepts: 6.61.0 is the first release published
 * as a `next` image (amd64 and arm64), and an import runs at exactly the
 * source's version. `ghost migrate-export` refuses older sources too.
 */
export const MINIMUM_IMPORT_VERSION = '6.61.0';

/**
 * Ghost's settings for HttpUpgradeAdapter, the upgrade supervisor's client
 * (docs/upgrade-supervisor.md#installation), in ghost.env. Safe on any Ghost:
 * one without the `upgrade` adapter type ignores them.
 */
export const UPGRADE_ADAPTER: readonly (readonly [string, string])[] = [
    ['adapters__upgrade__active', 'HttpUpgradeAdapter'],
    ['adapters__upgrade__HttpUpgradeAdapter__socketPath', '/run/ghost-upgrade/supervisor.sock'],
];

/**
 * What the operator asked for, as a tag. A bare version selects the default
 * variant (`6.3.1` is `6.3.1-next-alpine`); anything else is a tag already.
 */
export function ghostTag(requested: string | undefined, variant = DEFAULT_VARIANT): string {
    if (!requested) {
        return DEFAULT_TAG;
    }
    const bare = requested.replace(/^v/, '');
    if (/^\d+(\.\d+)*$/.test(bare)) {
        return `${bare}-${variant}`;
    }
    return requested;
}

/** The variant a tag names, `next-alpine` in `6.61.0-next-alpine`; the default for a bare version. */
export function variantOf(tag: string): string {
    const match = /^v?\d+(?:\.\d+)*-(.+)$/.exec(tag);
    return match?.[1] ?? DEFAULT_VARIANT;
}

export interface ResolvedGhost {
    readonly image: string;
    readonly tag: string;
    /** As the image reports it, in its GHOST_VERSION. */
    readonly version: string;
    readonly digest: string;
    /** `ghost@sha256:...`, what GHOST_IMAGE_REF pins. */
    readonly reference: string;
    /** When the image was built; what orders nightly builds, which can share a version. */
    readonly created: string | null;
    readonly contentPath: string;
    readonly tinybirdPath: string;
}

const describeDaemonError = (error: unknown): string =>
    error instanceof DaemonError ||
    error instanceof DaemonUnreachable ||
    error instanceof DaemonTimeout
        ? error.message
        : String(error);

export async function resolveGhost(
    io: Io,
    requested: string | undefined,
    image = DEFAULT_IMAGE,
): Promise<ResolvedGhost> {
    let tag: string;
    if (ghostChannelOf(image) === 'nightly') {
        tag = requested || NIGHTLY_LATEST;
        if (!NIGHTLY_TAG.test(tag)) {
            throw new CliError(`a nightly build is chosen by ${NIGHTLY_TAG_FORMS}: got '${tag}'`);
        }
    } else {
        tag = ghostTag(requested);
    }
    return pullAndDescribe(io, image, tag, tag);
}

/**
 * Exactly `image@digest`, recorded under `tag`, the tag it was found by: what
 * the supervisor discovered, so a job runs that image and not whatever the
 * tag points to by then.
 */
export const resolvePinned = (
    io: Io,
    image: string,
    tag: string,
    digest: string,
): Promise<ResolvedGhost> => pullAndDescribe(io, image, digest, tag);

/**
 * When the build pinned at `digest` was built: read from the image the daemon
 * already holds, and pulled only when it holds none. A site's own build stays
 * on its host after its registry drops it, as old nightly builds are.
 */
export async function pinnedCreated(
    io: Io,
    image: string,
    tag: string,
    digest: string,
): Promise<string | null> {
    const held = await inspectImage(io.docker, `${image}@${digest}`);
    if (held !== null) {
        return held.created;
    }
    return (await resolvePinned(io, image, tag, digest)).created;
}

/** A tag the registry does not have: never published, or since removed. */
export class ImageNotFound extends CliError {}

/** `image` pulled at `ref` (a tag or a digest), and what it is. */
async function pullAndDescribe(
    io: Io,
    image: string,
    ref: string,
    tag: string,
): Promise<ResolvedGhost> {
    const wanted = ref.startsWith('sha256:') ? `${image}@${ref}` : `${image}:${ref}`;

    try {
        await pullImage(io.docker, image, ref);
    } catch (error) {
        const Failure =
            error instanceof DaemonError && error.status === 404 ? ImageNotFound : CliError;
        throw new Failure(
            `${wanted} could not be pulled: ${describeDaemonError(error)}.\n` +
                '  Check the version, and that this host can reach the registry.',
        );
    }
    const pulled = await inspectImage(io.docker, wanted);
    // The pin is the digest of what was just pulled, read from the image
    // itself rather than inferred from another tag.
    const reference = pulled?.repoDigests.find((entry) =>
        ref.startsWith('sha256:') ? entry === wanted : entry.startsWith(`${image}@`),
    );
    if (pulled === null || reference === undefined) {
        throw new CliError(`${wanted} has no repository digest; refusing an unpinned install`);
    }
    const digest = reference.slice(image.length + 1);
    const version = pulled.env.GHOST_VERSION;
    if (!version) {
        throw new CliError(
            `${wanted} does not declare GHOST_VERSION; it does not look like a Ghost image`,
        );
    }
    if (pulled.env.GHOST_CLI_INSTALL) {
        throw new CliError(
            `${wanted} is installed by Ghost-CLI, a layout this release does not run.\n` +
                `  Use a \`next\` variant instead, such as ${image}:${DEFAULT_TAG}.`,
        );
    }
    const contentPath = pulled.env.GHOST_CONTENT || '/home/ghost/content';
    const install = pulled.env.GHOST_INSTALL || '/home/ghost';
    return {
        image,
        tag,
        version,
        digest,
        reference,
        created: pulled.created,
        contentPath,
        tinybirdPath: `${install}/core/server/data/tinybird`,
    };
}

/**
 * The image of exactly `version`, for an import, which happens at the source
 * site's version: the default variant of that release, a prerelease too. An
 * image reporting any other version is refused.
 */
export async function resolveExactGhost(
    io: Io,
    version: string,
    image = DEFAULT_IMAGE,
): Promise<ResolvedGhost> {
    const tag = `${version}-${DEFAULT_VARIANT}`;
    let resolved: ResolvedGhost;
    try {
        resolved = await resolveGhost(io, tag, image);
    } catch (error) {
        throw new CliError(
            `no ${image} image for Ghost ${version} could be used:\n` +
                `  ${(error as Error).message.split('\n')[0]}\n` +
                '  An import runs at the exact version of the source site. Check that this host can\n' +
                '  reach the registry.',
        );
    }
    if (resolved.version !== version) {
        throw new CliError(
            `${image}:${tag} is Ghost ${resolved.version}, but the bundle was exported from Ghost ${version}`,
        );
    }
    return resolved;
}
