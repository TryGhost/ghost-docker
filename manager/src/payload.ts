// The release payload: the files compose.yml needs beside it, which the
// manager image carries and `install` writes into an image-mode site, with a
// checksum of each recorded in the metadata so `self-update` can tell an
// untouched file from an edited one, and a launcher pinned to the image. A
// directory gets only the files its layout uses. A checkout's files are used
// in place (docs/architecture.md#installation-and-import).
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Context } from './context.ts';
import { inspectImage, splitReference } from './docker/client.ts';
import { CliError } from './errors.ts';
import { atomicWrite, filesUnder } from './fs.ts';
import type { Io } from './io.ts';
import type { Layout } from './site.ts';

export const stackDir = (env: NodeJS.ProcessEnv): string =>
    env.GD_STACK_DIR ?? '/opt/ghost-docker/stack';
/**
 * The shared Caddy's own stack (shared.ts): a compose.yml and caddy/ of its
 * own, in the payload's infra/, written into its directory as a site's are.
 */
export const infraStackDir = (env: NodeJS.ProcessEnv): string => join(stackDir(env), INFRA_STACK);
const INFRA_STACK = 'infra';
export const launcherSource = (env: NodeJS.ProcessEnv): string =>
    env.GD_LAUNCHER_SOURCE ?? '/opt/ghost-docker/launcher/ghost-docker';

/** The launcher's name in a site directory. */
export const LAUNCHER = 'ghost-docker';

export const sha256 = (content: string | Buffer): string =>
    createHash('sha256').update(content).digest('hex');

/** Is this site directory a checkout of the repository, whose files are used in place? */
export const isCheckout = (context: Context, dir: string): boolean =>
    context.source === 'checkout' && existsSync(join(dir, 'manager', 'Dockerfile'));

/**
 * The top-level payload entries a directory of each layout does without: a
 * site with no Caddy has no routes, and cannot select analytics, whose
 * Tinybird jobs are built from tinybird/. The shared Caddy's directory takes
 * the whole of its own stack (infraStackDir), which is no part of a site's.
 */
const UNUSED: Record<Layout, readonly string[]> = {
    local: ['caddy', 'tinybird'],
    production: [],
    'no-caddy': ['caddy', 'tinybird'],
    'shared-caddy': [],
    infra: [],
};

/**
 * Every file of the payload, relative to the stack directory, in a stable
 * order; with a layout, only those a directory of that layout uses.
 */
export function payloadFiles(stack: string, layout?: Layout): string[] {
    const unused = [INFRA_STACK, ...(layout === undefined ? [] : UNUSED[layout])];
    return filesUnder(stack).filter((file) => !unused.includes(file.split('/')[0]!));
}

/** Paths, files and directories, the payload and launcher would write over. */
export function payloadConflicts(dir: string, files: readonly string[]): string[] {
    return [...files, LAUNCHER].filter((file) => existsSync(join(dir, file)));
}

export interface Written {
    /** Checksums by relative path, for the metadata. */
    readonly checksums: Record<string, string>;
    /** Absolute paths of files created, in order. */
    readonly files: string[];
    /** Absolute paths of directories created, outermost first. */
    readonly directories: string[];
}

/** Create a directory and its missing parents, recording each one created. */
export function makeDirectories(path: string, created: string[]): void {
    if (existsSync(path)) {
        return;
    }
    makeDirectories(dirname(path), created);
    mkdirSync(path, { mode: 0o755 });
    created.push(path);
}

/**
 * `file` of the stack written into the site, keeping its mode, the
 * directories made recorded in `created`. Returns its checksum.
 */
export function copyStackFile(
    stack: string,
    dir: string,
    file: string,
    created: string[] = [],
): string {
    const source = join(stack, file);
    makeDirectories(dirname(join(dir, file)), created);
    const content = readFileSync(source);
    atomicWrite(join(dir, file), content, statSync(source).mode & 0o777);
    return sha256(content);
}

/** Copy the payload into the site, keeping each file's mode. */
export function writePayload(
    dir: string,
    stack: string,
    files: readonly string[],
    written: Written,
): void {
    for (const file of files) {
        written.checksums[file] = copyStackFile(stack, dir, file, written.directories);
        written.files.push(join(dir, file));
    }
}

/**
 * The image the site's launcher runs: its repository digest, or, for an image
 * that has none, its own ID.
 */
export async function managerPin(io: Io, context: Context): Promise<string> {
    if (context.image === null) {
        throw new CliError(
            'the launcher did not say which image this is, so the site’s launcher cannot be pinned to it',
        );
    }
    const image = await inspectImage(io.docker, context.image);
    if (image === null) {
        throw new CliError(
            `the daemon does not hold ${context.image}, the image this manager runs from`,
        );
    }
    const repository = splitReference(context.image).repository;
    return image.repoDigests.find((entry) => entry.startsWith(`${repository}@`)) ?? image.id;
}

/** What a site's launcher is pinned to: the image it runs, and the channel `self-update` follows. */
export interface LauncherPin {
    readonly image: string;
    readonly channel: string | null;
}

/** The launcher, with the pin written into it. */
export function pinnedLauncher(source: string, pin: LauncherPin): string {
    const image = /^readonly GD_PINNED_IMAGE=""$/m;
    const channel = /^readonly GD_PINNED_CHANNEL=""$/m;
    if (
        !image.test(source) ||
        !channel.test(source) ||
        !/^[A-Za-z0-9._/:@-]+$/.test(pin.image) ||
        !/^[a-z]*$/.test(pin.channel ?? '')
    ) {
        throw new CliError('the launcher in this image cannot be pinned; please report this');
    }
    return source
        .replace(image, `readonly GD_PINNED_IMAGE="${pin.image}"`)
        .replace(channel, `readonly GD_PINNED_CHANNEL="${pin.channel ?? ''}"`);
}

/** The site's launcher as this image would write it. */
export const launcherContent = (env: NodeJS.ProcessEnv, pin: LauncherPin): string =>
    pinnedLauncher(readFileSync(launcherSource(env), 'utf8'), pin);

export function writeLauncher(
    dir: string,
    env: NodeJS.ProcessEnv,
    pin: LauncherPin,
    written: Written,
): void {
    const content = launcherContent(env, pin);
    const target = join(dir, LAUNCHER);
    atomicWrite(target, content, 0o755);
    written.files.push(target);
    written.checksums[LAUNCHER] = sha256(content);
}
