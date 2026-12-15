// Which updates the status offers, and which it only describes
// (docs/upgrade-supervisor.md#available-updates).
//
// Ghost is found as `update --check` finds it: by pulling the site's major tag
// and reading the version the image declares, never by trusting a tag name.
// A component whose check fails keeps its last result for a day, then offers
// nothing one-click: an update is only offered while it is known to exist.
import { gt, major, valid } from 'semver';
import { pullImage, runOnce, splitReference } from '../docker/client.ts';
import { nightlyOrder } from '../ghost-update.ts';
import {
    ghostChannelOf,
    ImageNotFound,
    NIGHTLY_LATEST,
    nightlyTrack,
    resolveGhost,
    variantOf,
    type ResolvedGhost,
} from '../ghost.ts';
import type { Io } from '../io.ts';
import type { Metadata } from '../meta.ts';
import { compareReleases, isRelease } from '../release.ts';
import { diagnostic } from './diagnostics.ts';
import type { ManualUpdate, UpgradeDiagnostic } from './protocol.ts';
import type { Discovery, Offer } from './store.ts';

/** How often discovery runs while nothing asks for it. */
export const DISCOVERY_EVERY_MS = 6 * 60 * 60_000;
/** How long a component's last result stands in for a failed check. */
export const DISCOVERY_KEPT_MS = 24 * 60 * 60_000;

/**
 * The one-click offers that still stand at `now`: those of a component whose
 * last successful check is within DISCOVERY_KEPT_MS. Both the status and a
 * request's acceptance go through this, so an offer kept from an old
 * discovery, as one read back on start is, expires on time whether or not
 * discovery has run since.
 */
export function freshOffers(discovery: Discovery | undefined, now: Date): Offer[] {
    if (discovery === undefined) {
        return [];
    }
    return discovery.oneClick.filter((entry) => {
        const checked = discovery.succeededAt[entry.component];
        return checked !== undefined && now.getTime() - Date.parse(checked) < DISCOVERY_KEPT_MS;
    });
}

interface Found {
    readonly oneClick: Offer[];
    readonly manual: ManualUpdate[];
}

const NOTHING: Found = { oneClick: [], manual: [] };

/** Ghost `to`, offered one-click from `fromVersion`, pinned to the digest just pulled. */
const offerOf = (fromVersion: string, to: ResolvedGhost): Offer => ({
    component: 'ghost',
    fromVersion,
    toVersion: to.version,
    target: { image: to.image, tag: to.tag, digest: to.digest },
});

const OPERATOR_GUIDE = 'https://github.com/TryGhost/ghost-docker/blob/next-docker/docs/install.md';

/**
 * `tag` of the site's nightly image, or null when the registry has no such
 * tag: a major whose builds are not published, or no longer are. Any other
 * failure propagates, a failed check.
 */
async function nightlyTag(io: Io, image: string, tag: string): Promise<ResolvedGhost | null> {
    try {
        return await resolveGhost(io, tag, image);
    } catch (error) {
        if (error instanceof ImageNotFound) {
            io.stdout(`${image}:${tag} is not published.\n`);
            return null;
        }
        throw error;
    }
}

/**
 * The nightly updates of a site on Ghost's nightly channel. The newest build
 * of the site's own major, `<major>`, is offered one-click; `latest`, the
 * builds of Ghost's main branch, is read only to describe a move to a newer
 * major, a manual step. The site's major is read from the version it runs, so
 * a site installed from `latest` follows its major's tag from then on.
 */
async function nightlyUpdates(io: Io, metadata: Metadata): Promise<Found> {
    const from = metadata.ghost;
    const track = nightlyTrack(from.version);
    if (track === null) {
        io.stdout(`the site runs Ghost ${from.version}, which names no major to follow.\n`);
        return NOTHING;
    }
    const current = Number(track);
    const found: Found = { oneClick: [], manual: [] };

    const latest = await nightlyTag(io, from.image, NIGHTLY_LATEST);
    if (latest !== null && valid(latest.version) !== null && major(latest.version) > current) {
        io.stdout(
            `${from.image}:${NIGHTLY_LATEST} is Ghost ${latest.version}, another major, offered as a manual step.\n`,
        );
        found.manual.push({
            component: 'ghost',
            fromVersion: from.version,
            toVersion: latest.version,
            reason: `Ghost's nightly builds have moved to Ghost ${major(latest.version)}, a major upgrade, which is never run from Admin.`,
            steps: [
                `ghost-docker does not yet upgrade a site across Ghost major versions. Follow the operator guide: ${OPERATOR_GUIDE}`,
            ],
        });
    }

    const newest = await nightlyTag(io, from.image, track);
    if (newest === null) {
        return found;
    }
    // What the pull resolved, for an offer that does not appear: a registry
    // mirror can serve an older tag, which looks like nothing newer. Logged
    // before ordering, which can fail, then the verdict.
    const name = `${from.image}:${track}`;
    io.stdout(
        `${name} is ${newest.digest} (Ghost ${newest.version}, built ${newest.created ?? 'at an unknown time'}); ` +
            `the site runs ${from.digest}.\n`,
    );
    const verdict = (said: string) => io.stdout(`${name} is ${said}.\n`);
    if (newest.digest === from.digest) {
        verdict("the site's own build");
        return found;
    }
    if (valid(newest.version) === null || major(newest.version) !== current) {
        verdict(`Ghost ${newest.version}, not a build of Ghost ${track}`);
        return found;
    }
    // A failure to read the site's build propagates: a failed check, which
    // discover() reports, keeping the last result. Older or unorderable
    // builds are nothing to offer; the job orders them again before it runs.
    const { order, built } = await nightlyOrder(io, from, newest);
    verdict(
        `${order === 'unknown' ? 'cannot be ordered against' : `${order} than`} the site's build, ` +
            `built ${built ?? 'at an unknown time'}`,
    );
    if (order === 'newer') {
        found.oneClick.push(offerOf(from.version, newest));
    }
    return found;
}

/**
 * The Ghost updates of the site's major and the next one. Whatever the site's
 * major tag points to is offered one-click: the tag is the policy.
 */
async function ghostUpdates(io: Io, metadata: Metadata): Promise<Found> {
    const from = metadata.ghost;
    if (ghostChannelOf(from.image) === 'nightly') {
        return nightlyUpdates(io, metadata);
    }
    if (valid(from.version) === null) {
        return NOTHING;
    }
    const variant = variantOf(from.tag);
    const current = major(from.version);
    const found: Found = { oneClick: [], manual: [] };

    const latest = await resolveGhost(io, `${current}-${variant}`, from.image);
    if (
        valid(latest.version) !== null &&
        major(latest.version) === current &&
        gt(latest.version, from.version)
    ) {
        found.oneClick.push(offerOf(from.version, latest));
    }

    let next;
    try {
        next = await resolveGhost(io, `${current + 1}-${variant}`, from.image);
    } catch {
        // No such major yet: the usual case.
        return found;
    }
    if (valid(next.version) !== null && major(next.version) === current + 1) {
        found.manual.push({
            component: 'ghost',
            fromVersion: from.version,
            toVersion: next.version,
            reason: `Ghost ${current + 1} is a major upgrade, which is never run from Admin.`,
            steps: [
                `ghost-docker does not yet upgrade a site across Ghost major versions. Follow the operator guide: ${OPERATOR_GUIDE}`,
            ],
        });
    }
    return found;
}

/** A newer release of the stack on the site's channel; image installations only. */
async function stackUpdates(io: Io, metadata: Metadata): Promise<Found> {
    const { version, image } = metadata.stack;
    if (
        metadata.source !== 'image' ||
        version === null ||
        image === null ||
        metadata.channel === null
    ) {
        return NOTHING;
    }
    const { repository } = splitReference(image);
    const channelImage = `${repository}:${metadata.channel}`;
    await pullImage(io.docker, repository, metadata.channel);
    const read = await runOnce(io.docker, {
        image: channelImage,
        entrypoint: ['cat'],
        cmd: ['/opt/ghost-docker/VERSION.json'],
        network: 'none',
        timeoutMs: 60_000,
    });
    if (read.status !== 0) {
        throw new Error(
            `${channelImage} could not be read: ${read.stderr.trim() || 'it did not run'}`,
        );
    }
    const newest = (JSON.parse(read.stdout) as { version?: unknown }).version;
    if (
        typeof newest !== 'string' ||
        !isRelease(newest) ||
        !isRelease(version) ||
        compareReleases(newest, version) <= 0
    ) {
        return NOTHING;
    }
    return {
        oneClick: [],
        manual: [
            {
                component: 'stack',
                fromVersion: version,
                toVersion: newest,
                reason: 'A stack update replaces the upgrade supervisor itself, so it runs on the host.',
                steps: ['In the site directory, run `./ghost-docker self-update`'],
            },
        ],
    };
}

export interface DiscoverInput {
    readonly io: Io;
    readonly metadata: Metadata;
    readonly previous: Discovery | undefined;
    readonly now: Date;
}

export type Discoverer = (input: DiscoverInput) => Promise<Discovery>;

const CHECKS: Record<string, (input: DiscoverInput) => Promise<Found>> = {
    ghost: ({ io, metadata }) => ghostUpdates(io, metadata),
    stack: ({ io, metadata }) => stackUpdates(io, metadata),
};

/** Every component checked; a failed one keeps its last result for DISCOVERY_KEPT_MS, without one-click entries after. */
export const discover: Discoverer = async (input) => {
    const { previous, now } = input;
    const checkedAt = now.toISOString();
    const oneClick: Offer[] = [];
    const manual: ManualUpdate[] = [];
    const diagnostics: UpgradeDiagnostic[] = [];
    const succeededAt: Record<string, string> = {};
    for (const [component, check] of Object.entries(CHECKS)) {
        try {
            const found = await check(input);
            oneClick.push(...found.oneClick);
            manual.push(...found.manual);
            succeededAt[component] = checkedAt;
        } catch (error) {
            const last = previous?.succeededAt[component];
            diagnostics.push(
                diagnostic(
                    'discovery-failed',
                    'warning',
                    `Could not check for ${component} updates; showing what was found ${last ? `at ${last}` : 'before, if anything'}.`,
                    (error as Error).message,
                ),
            );
            if (last === undefined || previous === undefined) {
                continue;
            }
            succeededAt[component] = last;
            oneClick.push(
                ...freshOffers(previous, now).filter((entry) => entry.component === component),
            );
            manual.push(...previous.manual.filter((entry) => entry.component === component));
        }
    }
    return { oneClick, manual, succeededAt, diagnostics };
};
