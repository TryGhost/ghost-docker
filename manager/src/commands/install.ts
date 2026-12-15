// `install`: a local or production site, configured, started and verified.
// A production site has Caddy, or with --no-caddy, the operator's own proxy;
// with --infra, the shared Caddy (shared.ts), and on a server that has one, a
// production site's own Caddy is put behind it.
// `run` takes the parts in order, each a function of its own: refusals that
// need nothing; with --import, the bundle (import.ts); preflight, ports, the
// exact Ghost image and a free project name, still changing nothing; then
// writing, from which point a failure removes what was created (undo.ts);
// then starting and verifying. What each step does, and refuses, is
// docs/reference.md#what-installation-does.
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ACME_EMAIL, isHostname, SHARED_GLOBAL_FILE, SITE_FILE, writeRoutes } from '../caddy.ts';
import { ALL_PROFILES, compose, upAndWait } from '../compose.ts';
import { createNetwork, MANAGED_LABEL } from '../docker/client.ts';
import { z } from 'zod';
import { defineCommand, flag, refused } from '../command.ts';
import { findingErrors, validate } from '../config.ts';
import type { Context } from '../context.ts';
import * as env from '../env.ts';
import { CliError, describeError, EXIT, UsageError } from '../errors.ts';
import { atomicWrite, PRIVATE } from '../fs.ts';
import {
    channelImage,
    GHOST_CHANNELS,
    ghostChannelOf,
    nightlyTrack,
    resolveGhost,
    UPGRADE_ADAPTER,
    type ResolvedGhost,
} from '../ghost.ts';
import { clearUnfinishedImport, Importing, importConflict } from '../import.ts';
import type { Io, Prompter } from '../io.ts';
import { infraMetadata, installationMetadata, writeMetadata } from '../meta.ts';
import {
    isCheckout,
    makeDirectories,
    managerPin,
    payloadConflicts,
    infraStackDir,
    payloadFiles,
    stackDir,
    writeLauncher,
    writePayload,
} from '../payload.ts';
import { failed, heading, note, ok, printChecks } from '../report.ts';
import {
    DATA_DIRS,
    ENV_FILE,
    generatedSettings,
    GHOST_ENV_FILE,
    INFRA_PROFILE,
    INTERNAL_CADDY,
    MAILPIT_DATA_DIR,
    SHARED_CADDY_PROFILE,
    META_FILE,
    profileConflict,
    NO_CADDY_PROFILE,
    type Layout,
    type SiteMode,
} from '../site.ts';
import {
    describeShared,
    findSharedCaddy,
    INFRA_DIR_LABEL,
    INFRA_PROJECT,
    INFRA_PROJECT_LABEL,
    INGRESS_NETWORK,
    refuseTaken,
    refuseNotServing,
    type SharedCaddy,
} from '../shared.ts';
import { takenPorts } from '../ports.ts';
import { knownProjects, PROJECT_NAME, projectName, refuseForeignProject } from '../project.ts';
import { Created } from '../undo.ts';
import { verifySite } from '../verify.ts';
import {
    channelOption,
    releaseOf,
    releaseOption,
    requestedRelease,
    siteContext,
    type ManagerRelease,
    type Requested,
} from './common.ts';
import { collect } from './doctor.ts';
import { refuseUnsupportedDaemon } from './supervisor.ts';

/** Where a local site's port search starts, and how far it goes. */
export const DEFAULT_PORT = 2368;
/** Where the search for Mailpit's inbox port starts. */
export const DEFAULT_MAILPIT_PORT = 8025;
const PORT_SEARCH = 200;
const PRODUCTION_PORTS = { http: 80, https: 443 } as const;
/** Compose waits this long for health checks; pulls and builds come before it. */

/** The services `--with` can name. */
const OPTIONAL_SERVICES = ['activitypub', 'mailpit', 'redis', 'supervisor'];

/** `--with a,b`: each service once. Whether it suits the site's mode is plan's to say. */
const services = z.string().transform((list, ctx) => {
    const refuse = (message: string) => {
        ctx.addIssue({ code: 'custom', message, input: list });
        return z.NEVER;
    };
    const named: string[] = [];
    for (const service of list.split(',').map((item) => item.trim())) {
        if (service === '' || named.includes(service)) {
            continue;
        }
        if (service === 'local' || service === 'production') {
            return refuse(
                'selects optional services; the site mode comes from --local or --domain',
            );
        }
        if (service === 'analytics') {
            // Its tinybird-login job is an interactive browser login, and
            // Ghost waits for the Tinybird jobs, so it cannot start here.
            return refuse(
                'analytics is set up after installation: its Tinybird login is interactive.\n' +
                    '  Install without it, then follow TINYBIRD.md.',
            );
        }
        if (!OPTIONAL_SERVICES.includes(service)) {
            return refuse(
                `names an unknown optional service: ${service} (${OPTIONAL_SERVICES.join(', ')})`,
            );
        }
        named.push(service);
    }
    return named;
});

const hostname = z
    .string()
    .refine(isHostname, refused('must be a hostname, not a URL'))
    .transform((value) => value.toLowerCase());

const options = z
    .object({
        local: flag(
            'A local site: Ghost and MySQL on 127.0.0.1:PORT. Without it, the site is a production one.',
        ),
        domain: hostname
            .optional()
            .describe(
                "The production site's domain: Ghost, MySQL and Caddy with HTTPS. Asked for at a terminal.",
            ),
        adminDomain: hostname
            .optional()
            .describe('Serve Ghost Admin on a separate domain. Production only.'),
        noCaddy: flag(
            'A production site behind your own proxy (nginx, Apache) on this host: Ghost on 127.0.0.1:PORT, no Caddy, and ports 80 and 443 left to your proxy. See docs/install.md#your-own-proxy.',
        ),
        email: z
            .string()
            .regex(ACME_EMAIL, refused('must be an email address'))
            .optional()
            .describe(
                'The ACME account email Let’s Encrypt sends expiry and incident notices to. Production only.',
            ),
        name: z
            .string()
            .regex(
                PROJECT_NAME,
                refused(
                    'must be lowercase letters, digits and dashes, starting with a letter or digit, at most 45 characters',
                ),
            )
            .optional()
            .describe(
                "The site's Compose project name, used as given. Default: ghost-<domain> in production, ghost-local-<directory>-<adjective>-<animal> locally.",
            ),
        port: z
            .string()
            .refine(
                (input) => /^\d+$/.test(input) && Number(input) >= 1 && Number(input) <= 65_535,
                refused('must be a port number'),
            )
            .transform(Number)
            .optional()
            .describe(
                'The loopback port Ghost is published on. Default: the first at or above 2368 that no container publishes.',
            ),
        version: z
            .string()
            .optional()
            .describe(
                'A Ghost version (6.61.0) or image tag (6-next-alpine); on the nightly channel, a major (7), a build date (20261015 or 7-20261015), or latest. Resolved to an exact digest.',
            ),
        ghostImage: z
            .string()
            .regex(
                /^[a-z0-9][a-z0-9.-]*(:[0-9]+)?(\/[a-z0-9]+([._-][a-z0-9]+)*)*$/,
                refused(
                    'must be an image repository, such as localhost:5000/ghost, without a tag or digest',
                ),
            )
            .optional()
            .describe(
                "Ghost's image repository, for testing your own builds of Ghost, such as localhost:5000/ghost. --version names its tag. Default: ghost.",
            ),
        ghostChannel: z
            .enum(GHOST_CHANNELS, refused('must be stable or nightly'))
            .default('stable')
            .describe(
                "Ghost's channel: stable releases, or Ghost's nightly builds (ghost/nightly), for testing only. Default: stable.",
            ),
        with: services
            .default([])
            .describe(
                "Optional per-site services: activitypub for a production site, mailpit for a local one, and for either redis (Ghost's cache; docs/configuration.md#redis) and supervisor (Ghost updates from Admin; docs/upgrade-supervisor.md).",
            ),
        import: z
            .string()
            .min(1, { error: 'needs the path of a migration bundle' })
            .optional()
            .describe(
                'Import a Ghost-CLI site from the bundle `ghost migrate-export` made: a directory, .tgz, .tar or .zip.',
            ),
        channel: channelOption(
            'Install the newest release on this channel: stable or beta. The launcher resolves it.',
        ),
        release: releaseOption(
            'Install this release, vX.Y.Z or vX.Y.Z-beta.N. The launcher resolves it.',
        ),
        infra: flag(
            'Set up the shared Caddy in this directory, for several production sites on this server; each later production install joins it, unless --no-caddy. See docs/caddy.md.',
        ),
        noPrompt: flag('Never ask: every input must be an option.'),
        noStart: flag('Write the configuration and routes; start nothing.'),
    })
    .superRefine((flags, ctx) => {
        const conflict =
            (flags.local && flags.domain !== undefined
                ? 'choose one site mode: --local, or --domain example.com, not both'
                : null) ??
            (flags.local && flags.noCaddy
                ? '--no-caddy applies to production sites: a local site has no Caddy'
                : null) ??
            (flags.noCaddy && flags.email !== undefined
                ? "--email is Caddy's ACME account; with --no-caddy, your proxy obtains the certificate"
                : null) ??
            (flags.channel !== undefined && flags.release !== undefined
                ? 'choose --channel or --release, not both'
                : null) ??
            (flags.import !== undefined && flags.ghostChannel === 'nightly'
                ? '--ghost-channel nightly cannot be combined with --import: an import runs at the source site’s exact Ghost release'
                : null) ??
            (flags.ghostImage !== undefined && flags.ghostChannel === 'nightly'
                ? 'choose --ghost-image or --ghost-channel nightly, not both: the channel is its image'
                : null) ??
            (flags.ghostImage !== undefined && flags.import !== undefined
                ? '--ghost-image cannot be combined with --import: an import runs on the published Ghost release'
                : null) ??
            (flags.import === undefined ? null : importConflict(flags)) ??
            (flags.infra ? infraConflict(flags) : null);
        if (conflict !== null) {
            ctx.addIssue({ code: 'custom', message: conflict });
        }
    });

type Flags = z.output<typeof options>;

/** The options --infra cannot take: it sets up Caddy alone, for sites installed after it. */
function infraConflict(flags: Flags): string | null {
    const given = (
        [
            ['--local', flags.local],
            ['--domain', flags.domain !== undefined],
            ['--admin-domain', flags.adminDomain !== undefined],
            ['--no-caddy', flags.noCaddy],
            ['--port', flags.port !== undefined],
            ['--version', flags.version !== undefined],
            ['--ghost-image', flags.ghostImage !== undefined],
            ['--ghost-channel', flags.ghostChannel !== 'stable'],
            ['--with', flags.with.length > 0],
            ['--import', flags.import !== undefined],
        ] as const
    )
        .filter(([, set]) => set)
        .map(([option]) => option);
    return given.length === 0
        ? null
        : `--infra sets up the shared Caddy alone, so it takes no ${given.join(', ')}; install each site afterwards, in its own directory`;
}

// --- What to install ---------------------------------------------------------

interface Plan {
    readonly mode: SiteMode;
    /** Its mode, or for a production site behind the operator's proxy, `no-caddy`. */
    readonly layout: Layout;
    readonly domain: string;
    readonly adminDomain: string;
    readonly email: string;
    readonly services: readonly string[];
}

/** What the options ask for, and at a terminal, what they leave out. */
async function plan(flags: Flags, prompt: Prompter | null): Promise<Plan> {
    const ask = flags.noPrompt ? null : prompt;
    // As Ghost-CLI's `ghost install`: production unless --local says otherwise.
    const mode: SiteMode = flags.local ? 'local' : 'production';
    let domain = flags.domain ?? '';
    if (mode === 'production' && domain === '') {
        if (ask === null) {
            throw new UsageError(
                'a production site needs --domain example.com; for a local site, use --local',
            );
        }
        domain = (
            await ask.text('Its domain (example.com):', (answer) =>
                isHostname(answer) ? null : 'a hostname such as example.com, not a URL',
            )
        ).toLowerCase();
    }

    if (mode === 'local') {
        for (const [option, value] of [
            ['--admin-domain', flags.adminDomain],
            ['--email', flags.email],
        ] as const) {
            if (value !== undefined) {
                throw new UsageError(`${option} applies to production sites only`);
            }
        }
    }
    return checked({
        mode,
        layout: layoutFor(mode, flags),
        domain,
        adminDomain: flags.adminDomain ?? '',
        email: flags.email ?? '',
        services: flags.with,
    });
}

/** An import's plan: the bundle says what kind of site it is, and options may name its domains. */
function imported(importing: Importing, flags: Flags): Plan {
    const address = importing.address(flags);
    if (address.mode === 'local' && flags.noCaddy) {
        throw new UsageError(
            '--no-caddy applies to production sites, and this bundle is of a local site,\n' +
                '  which is imported as one.',
        );
    }
    return checked({
        ...address,
        layout: layoutFor(address.mode, flags),
        email: flags.email ?? '',
        services: flags.with,
    });
}

/** A production site's ingress is Caddy unless --no-caddy says it is the operator's proxy. */
const layoutFor = (mode: SiteMode, flags: Flags): Layout =>
    mode === 'production' && flags.noCaddy ? NO_CADDY_PROFILE : mode;

/** What a site of its mode cannot be, however its domains were given. */
function checked(intent: Plan): Plan {
    for (const service of intent.services) {
        const conflict = profileConflict(intent.layout, service);
        if (conflict !== null) {
            throw new UsageError(`--with ${service} ${conflict}`);
        }
    }
    if (intent.adminDomain !== '' && intent.adminDomain === intent.domain) {
        throw new UsageError('--admin-domain must differ from --domain');
    }
    return intent;
}

// --- Identity -----------------------------------------------------------------

/** 192 bits, hex: nothing in it a dotenv file, a shell or MySQL treats specially. */
export const secret = (): string => randomBytes(24).toString('hex');

/** The first port at or above `start` (Ghost's default) that is not taken. */
export function choosePort(taken: ReadonlySet<number>, start = DEFAULT_PORT): number {
    for (let port = start; port < start + PORT_SEARCH; port += 1) {
        if (!taken.has(port)) {
            return port;
        }
    }
    throw new CliError(
        `every port from ${start} to ${start + PORT_SEARCH - 1} is taken` +
            (start === DEFAULT_PORT ? '; choose one with --port' : ''),
    );
}

// --- The installation ---------------------------------------------------------

/** The site directory, and what installation would write into it. */
interface Target {
    readonly io: Io;
    readonly context: Context;
    readonly dir: string;
    /** A checkout of the repository, whose files are used in place. */
    readonly clone: boolean;
    readonly stack: string;
    /**
     * The payload's files, relative to `stack`; none in a checkout. Every
     * file until the mode is known, then those the site's mode uses.
     */
    readonly files: readonly string[];
}

/** Everything decided before the first write. */
interface Site extends Target {
    readonly flags: Flags;
    readonly intent: Plan;
    readonly port: number;
    /** Where Mailpit's inbox is published, with --with mailpit. */
    readonly mailpitPort: number | null;
    /** Redis's, with --with redis, in .env; Redis and Ghost read it as a secret file. */
    readonly redisPassword: string | null;
    readonly ghost: ResolvedGhost;
    /** The manager image the launcher is pinned to; none in a checkout. */
    readonly pin: string | null;
    readonly project: string;
    /** Its intent's layout, or behind the shared Caddy, `shared-caddy`. */
    readonly layout: Layout;
    readonly profiles: string;
    readonly production: boolean;
    /** The shared Caddy this production site is installed behind, if the server has one. */
    readonly shared: SharedCaddy | null;
    readonly url: string;
    /** This manager's release, and the channel the site follows. */
    readonly release: ManagerRelease;
}

export const installCommand = defineCommand({
    brief: 'Install a local or production site into the site directory, start it, and verify it. See docs/install.md.',
    options,
    async run(flags, _positionals, io) {
        // 1. Refusals. The options were checked as they were parsed.
        const release = requestedRelease(flags.channel, flags.release, '--release');
        const context = siteContext(io);
        const dir = context.siteDir;
        if (flags.infra) {
            return installInfra(refuseOccupied(io, context, dir, true), flags, release);
        }
        await clearUnfinishedImport(io, context, dir, flags.import !== undefined);
        const target = refuseOccupied(io, context, dir);

        // 2. The bundle, then 3. everything decided before the first write.
        const importing =
            flags.import === undefined ? null : await Importing.read(io, dir, flags.import, flags);
        let site: Site;
        try {
            site = await prepare(target, flags, release, importing);
        } catch (error) {
            importing?.abandon();
            throw error;
        }

        // 4, 5. Writing, starting and verifying. From here on a failure
        // removes what this installation created.
        const created = new Created(io, context, dir);
        try {
            await createSite(site, created, importing);
        } catch (error) {
            return await undoInstall(site, created, importing, error);
        }
        printSummary(site, importing);
        return EXIT.ok;
    },
});

/** The files installation writes that are in no payload, by what is installed. */
const ACME_FILE = join('caddy', 'global', 'acme.caddy');
const GENERATED = { site: [SITE_FILE, SHARED_GLOBAL_FILE], infra: [ACME_FILE] };

/** Refuses a directory that already holds a site, or files installation would write over. */
function refuseOccupied(io: Io, context: Context, dir: string, infra = false): Target {
    for (const file of [ENV_FILE, META_FILE]) {
        if (existsSync(join(dir, file))) {
            throw new CliError(
                `${join(dir, file)} already exists, so this directory already holds a site.\n` +
                    '  Install into a new, empty directory instead. Nothing has been changed.',
            );
        }
    }
    const clone = isCheckout(context, dir);
    const stack = infra ? infraStackDir(io.env) : stackDir(io.env);
    const files = clone ? [] : payloadFiles(stack);
    // The payload, and what installation generates beside it, which a
    // failed one would otherwise remove as its own.
    const conflicts = [
        ...(clone ? [] : payloadConflicts(dir, files)),
        ...(infra ? GENERATED.infra : GENERATED.site).filter((file) => existsSync(join(dir, file))),
    ];
    if (conflicts.length > 0) {
        throw new CliError(
            `${dir} already has ${conflicts.slice(0, 5).join(', ')}${conflicts.length > 5 ? ', …' : ''}, which installation would write.\n` +
                '  Install into a new, empty directory, or move these aside. Nothing has been changed.',
        );
    }
    for (const data of [...DATA_DIRS, MAILPIT_DATA_DIR]) {
        const path = join(dir, data);
        if (existsSync(path) && readdirSync(path).length > 0) {
            throw new CliError(
                `${path} is not empty. A new site is never installed over existing data. Nothing has been changed.`,
            );
        }
    }
    return { io, context, dir, clone, stack, files };
}

// --- Before anything is written -----------------------------------------------

/** Decides everything about the site, changing nothing. */
async function prepare(
    target: Target,
    flags: Flags,
    requested: Requested,
    importing: Importing | null,
): Promise<Site> {
    const { io, context, dir, clone } = target;
    const release = releaseOf(requested, io.env);
    // Asked only now, so nobody answers questions to be told the directory is taken.
    const intent = importing === null ? await plan(flags, io.prompt) : imported(importing, flags);
    await preflight(io, context);
    if (intent.services.includes('supervisor')) {
        await refuseUnsupportedDaemon(io, context);
    }
    // A production site with Caddy, on a server with the shared Caddy, is
    // installed behind it.
    const shared = intent.layout === 'production' ? await findSharedCaddy(io) : null;
    if (shared !== null) {
        refuseNotServing(shared);
        if (flags.email !== undefined) {
            throw new UsageError(
                `--email is the ACME account of the Caddy that obtains certificates, which for this site is\n` +
                    `  ${describeShared(shared)}: set it there (caddy/global/, docs/caddy.md#the-shared-caddy).`,
            );
        }
        ok(io, 'shared caddy', `${describeShared(shared)} will serve this site`);
    }
    const layout: Layout = shared === null ? intent.layout : SHARED_CADDY_PROFILE;
    const { port, mailpitPort } = await sitePorts(
        io,
        layout,
        flags.port,
        intent.services.includes('mailpit'),
    );

    heading(io, 'Resolving the Ghost image');
    const ghost = await io.busy('Resolving the Ghost image', () =>
        importing === null
            ? resolveGhost(io, flags.version, flags.ghostImage ?? channelImage(flags.ghostChannel))
            : importing.resolveGhost(),
    );
    ok(io, 'ghost', `${ghost.image}:${ghost.tag} is Ghost ${ghost.version}, ${ghost.reference}`);

    const pin = clone
        ? null
        : await io.busy('Resolving the manager image', () => managerPin(io, context));

    const project =
        flags.name ?? projectName(intent.mode, intent.domain, dir, await knownProjects(io));
    // A production name is the domain's, and --name is the operator's: another
    // directory may already have either.
    await refuseForeignProject(io, project, dir);
    if (shared !== null) {
        await refuseTaken(io, shared, project, [intent.domain, intent.adminDomain].filter(Boolean));
    }

    const production = intent.mode === 'production';
    return {
        ...target,
        files: clone ? [] : payloadFiles(target.stack, layout),
        flags,
        intent,
        port,
        mailpitPort,
        redisPassword: intent.services.includes('redis') ? secret() : null,
        ghost,
        pin,
        project,
        layout,
        profiles: [layout, ...intent.services].join(','),
        production,
        shared,
        url: production ? `https://${intent.domain}` : `http://localhost:${port}`,
        release,
    };
}

/** Doctor's checks: Docker, the platform and the site directory. */
async function preflight(io: Io, context: Context): Promise<void> {
    heading(io, 'Checking this host');
    const checks = await io.busy('Checking Docker and the site directory', () =>
        collect(context, io),
    );
    printChecks(io, checks);
    if (failed(checks)) {
        throw new CliError('preflight failed. Nothing has been changed on this host.');
    }
}

/**
 * The ports Ghost, and with --with mailpit Mailpit's inbox, are published on.
 * Any port the site needs, Caddy's 80 and 443 among them when it has Caddy,
 * that a running container publishes is refused,
 * naming the container; one only a stopped site publishes is warned about. Where Docker would publish over a port a host process
 * holds (io.hostListens), Ghost's port must also be free on the host: a
 * chosen one skips it, a requested one is refused. Mailpit's is always
 * chosen, the same way.
 */
async function sitePorts(
    io: Io,
    layout: Layout,
    requested: number | undefined,
    mailpit: boolean,
): Promise<{ port: number; mailpitPort: number | null }> {
    const taken = await takenPorts(io);
    const { published } = taken;
    const port = requested ?? (await freeOnHost(io, published));
    const mailpitPort = mailpit
        ? await freeOnHost(io, new Set([...published, port]), DEFAULT_MAILPIT_PORT)
        : null;
    const wanted = [
        port,
        ...(layout === 'production' ? [PRODUCTION_PORTS.http, PRODUCTION_PORTS.https] : []),
    ];
    const holders = taken.holders(wanted);
    if (holders.size > 0) {
        throw new CliError(
            `${[...holders.values()].join('\n  ')}\n` +
                (holders.has(port)
                    ? `  Choose another port for Ghost with --port.`
                    : '  A production site needs ports 80 and 443 for Caddy. Free them first.') +
                '\n  Nothing was stopped. Nothing has been changed.',
        );
    }
    printChecks(
        io,
        [...taken.stopped(wanted).values()].map((detail) => ({
            status: 'warn',
            label: 'port',
            detail,
        })),
    );
    // A running container's port was refused above, so whatever listens here
    // is not Docker publishing this daemon's own port.
    if (requested !== undefined && (await io.hostListens(port))) {
        throw new CliError(
            `port ${port} is already in use on this host by something outside Docker, such as a\n` +
                '  Ghost-CLI site (`ghost ls` lists those). Docker here would publish the site on it\n' +
                '  anyway, and the other program would keep answering. Choose another port with --port.\n' +
                '  Nothing has been changed.',
        );
    }
    return { port, mailpitPort };
}

/** The first port no container publishes and, where that can be told, nothing on the host holds. */
export async function freeOnHost(
    io: Io,
    published: ReadonlySet<number>,
    start = DEFAULT_PORT,
): Promise<number> {
    const taken = new Set(published);
    for (;;) {
        const port = choosePort(taken, start);
        if (!(await io.hostListens(port))) {
            return port;
        }
        taken.add(port);
    }
}

// --- Writing, starting and verifying --------------------------------------------

/**
 * Everything this does is recorded in `created`, so that a failure removes
 * exactly that.
 */
async function createSite(site: Site, created: Created, importing: Importing | null) {
    importing?.begin(created);
    heading(site.io, 'Writing the site');
    writeStack(site, created);
    writeEnv(site, created);
    await writeGhostEnv(site, created, importing);
    makeDataDirectories(site, created, importing !== null);
    await validateConfiguration(site);
    await importing?.load(created, site.profiles, site.ghost.version);
    writeSiteRoutes(site, created);
    writeSiteMetadata(site, created);
    if (site.flags.noStart) {
        site.io.stdout('\nNot starting: --no-start was given.\n');
        await importing?.stop(created);
    } else {
        await startAndVerify(site, created);
    }
    importing?.finish(created);
}

/** In image mode, the stack's files and the launcher; a checkout's are used in place. */
function writeStack(site: Site, created: Created) {
    const { io, dir, clone, stack, files, pin } = site;
    if (clone) {
        return;
    }
    writePayload(dir, stack, files, created);
    created.save();
    ok(
        io,
        'stack files',
        `compose.yml, ${site.layout === 'production' || site.layout === SHARED_CADDY_PROFILE ? 'caddy/, mysql-init/, tinybird/' : 'mysql-init/'} from the manager image`,
    );
    writeLauncher(dir, io.env, { image: pin!, channel: site.release.channel }, created);
    created.save();
    ok(io, 'ghost-docker', `the launcher, pinned to ${pin!}`);
}

function writeEnv(site: Site, created: Created) {
    const { io, dir, intent, ghost } = site;
    const settings = generatedSettings({
        mode: intent.mode,
        profiles: site.profiles.split(','),
        project: site.project,
        dir,
        url: site.url,
        adminUrl: intent.adminDomain ? `https://${intent.adminDomain}` : '',
        ghost,
        port: site.port,
        mailpitPort: site.mailpitPort,
        ports: { http: String(PRODUCTION_PORTS.http), https: String(PRODUCTION_PORTS.https) },
        database: { user: 'ghost', password: secret(), rootPassword: secret() },
    });
    if (intent.services.includes('supervisor')) {
        // It runs as whoever installed the site, on the manager the launcher is pinned to.
        settings.push(
            ['SUPERVISOR_UID', String(site.context.caller.uid)],
            ['SUPERVISOR_GID', String(site.context.caller.gid)],
            ['MANAGER_IMAGE_REF', site.pin ?? 'ghost-docker:checkout'],
            ['DOCKER_SOCKET', io.env.GD_HOST_SOCKET || '/var/run/docker.sock'],
        );
    }
    if (site.redisPassword !== null) {
        settings.push(['REDIS_PASSWORD', site.redisPassword]);
    }
    const path = join(dir, ENV_FILE);
    created.file(path);
    atomicWrite(
        path,
        env.serializeAll(
            settings,
            '# Generated site settings. See .env.example for the optional ones.\n' +
                '# Write values with ./ghost-docker config set .env KEY VALUE, which encodes them for Compose.\n',
        ),
        PRIVATE,
    );
    ok(io, ENV_FILE, 'Compose and operator settings, with generated database passwords');
}

async function writeGhostEnv(
    { io, dir, project, intent }: Site,
    created: Created,
    importing: Importing | null,
) {
    const path = join(dir, GHOST_ENV_FILE);
    const mailpit = intent.services.includes('mailpit');
    // The source site's configuration, without what the container owns, and
    // with Mailpit, without the source's mail transport.
    const carried = await importing?.ghostEnv(mailpit);
    created.file(path);
    const text = carried?.text ?? '';
    atomicWrite(
        path,
        ghostEnvTemplate(
            project,
            intent.mode,
            intent.services,
            new Set(Object.keys(env.toRecord(text))),
        ) + text,
        PRIVATE,
    );
    ok(io, GHOST_ENV_FILE, carried?.detail ?? 'Ghost application settings');
    for (const { key, reason } of carried?.skipped ?? []) {
        note(io, 'not carried', `${key}: ${reason}`);
    }
}

/**
 * Bind mount sources must exist before the daemon resolves them, or it
 * creates them as root. Ownership inside is the images' own business.
 */
function makeDataDirectories({ io, dir, intent }: Site, created: Created, isImport: boolean) {
    const dirs = [...DATA_DIRS, ...(intent.services.includes('mailpit') ? [MAILPIT_DATA_DIR] : [])];
    for (const data of dirs) {
        const path = join(dir, data);
        const before = created.directories.length;
        makeDirectories(path, created.directories);
        // An import writes into them even when they were there, empty.
        if (created.directories.length > before || isImport) {
            created.data.push(path);
        }
    }
    created.save();
    ok(io, 'data', `${dirs.slice(0, -1).join(', ')} and ${dirs.at(-1)}`);
}

async function validateConfiguration({ io, dir, intent }: Site) {
    const findings = await io.busy('Validating the configuration', () => validate(io, dir));
    const errors = findingErrors(findings);
    if (errors) {
        throw new CliError(
            `the generated configuration did not validate; please report this:\n${errors}`,
        );
    }
    ok(io, 'configuration', `.env and ghost.env are valid for a ${intent.mode} site`);
}

/**
 * A production site's Caddy routes. Behind the shared Caddy they are served
 * over plain HTTP, and the site's Caddy is told to trust it (caddy.ts).
 * Written once; from here on the files are the operator's.
 */
function writeSiteRoutes({ io, dir, layout, project, intent }: Site, created: Created) {
    if (layout !== 'production' && layout !== SHARED_CADDY_PROFILE) {
        return;
    }
    const { domain, adminDomain, email, services } = intent;
    const shared = layout === SHARED_CADDY_PROFILE;
    created.file(join(dir, SITE_FILE));
    if (shared) {
        created.file(join(dir, SHARED_GLOBAL_FILE));
    }
    writeRoutes(dir, {
        project,
        domain,
        adminDomain,
        email,
        activitypub: services.includes('activitypub'),
        shared,
    });
    ok(
        io,
        SITE_FILE,
        `routes for ${[domain, adminDomain].filter(Boolean).join(' and ')}${shared ? ', served to the shared Caddy over HTTP' : ''}; yours to edit`,
    );
}

function writeSiteMetadata(site: Site, created: Created) {
    const { io, dir, clone, intent, ghost } = site;
    created.file(join(dir, META_FILE));
    writeMetadata(
        dir,
        installationMetadata({
            mode: intent.mode,
            channel: clone ? null : site.release.channel,
            source: clone ? 'checkout' : 'image',
            stack: { version: site.release.version, image: site.pin },
            site: {
                project: site.project,
                dir,
                url: site.url,
                domain: intent.domain,
                adminDomain: intent.adminDomain,
            },
            ghost,
            profiles: site.profiles.split(','),
            payload: created.checksums,
        }),
    );
    ok(io, META_FILE, 'installation metadata');
}

async function startAndVerify({ io, dir, layout }: Site, created: Created) {
    heading(io, 'Starting the services');
    created.project = true;
    await upAndWait(
        io,
        dir,
        'Pulling images, starting the services and waiting for them to be healthy',
        (layout === 'production'
            ? '  If a port is already in use, choose another for Ghost with --port; a production\n' +
              '  site needs 80 and 443 free for Caddy.'
            : '  If a port is already in use, choose another for Ghost with --port.') +
            ' Nothing that was already running was stopped.',
    );
    ok(io, 'services', 'healthy, by their own health checks');

    await verifySite(io, dir);
}

// --- The shared Caddy ------------------------------------------------------------

/**
 * `install --infra`: the shared Caddy, alone, in its own directory and
 * project, on a network of its own that each production site installed after
 * it joins. Nothing about a site is written, and there is no Ghost to resolve;
 * its metadata records the stack files, for self-update.
 */
async function installInfra(target: Target, flags: Flags, requested: Requested): Promise<number> {
    const { io, context, dir, clone, stack, files } = target;
    const release = releaseOf(requested, io.env);
    const existing = await findSharedCaddy(io);
    if (existing !== null) {
        throw new CliError(
            `this server already has ${describeShared(existing)}, on the network ${existing.network}.\n` +
                '  Install each production site in its own directory; it joins that Caddy. If that directory no\n' +
                `  longer holds it, remove the network first: docker network rm ${existing.network}. Nothing has been changed.`,
        );
    }
    if (clone) {
        throw new CliError(
            'the shared Caddy is installed from the manager image, into a directory of its own, and this\n' +
                '  directory is a checkout of the repository. Nothing has been changed.',
        );
    }
    await preflight(io, context);
    const pin = await io.busy('Resolving the manager image', () => managerPin(io, context));
    const project = flags.name ?? INFRA_PROJECT;
    await refuseForeignProject(io, project, dir);

    const created = new Created(io, context, dir);
    try {
        heading(io, 'Writing the shared Caddy');
        writePayload(dir, stack, files, created);
        ok(io, 'stack files', 'compose.yml and caddy/ from the manager image');
        writeLauncher(dir, io.env, { image: pin, channel: release.channel }, created);
        ok(io, 'ghost-docker', `the launcher, pinned to ${pin}`);
        if (flags.email !== undefined) {
            const account = join(dir, ACME_FILE);
            created.file(account);
            atomicWrite(
                account,
                `# The ACME account, which receives Let's Encrypt's expiry notices.\nemail ${flags.email}\n`,
                0o644,
            );
            ok(io, ACME_FILE, `the ACME account ${flags.email}; yours to edit`);
        }
        const path = join(dir, ENV_FILE);
        created.file(path);
        atomicWrite(
            path,
            env.serializeAll(
                Object.entries({
                    COMPOSE_PROFILES: INFRA_PROFILE,
                    SITE_MODE: INFRA_PROFILE,
                    COMPOSE_PROJECT_NAME: project,
                    PROJECT_DIR: dir,
                    RESTART_POLICY: 'unless-stopped',
                    HTTP_PORT: String(PRODUCTION_PORTS.http),
                    HTTPS_PORT: String(PRODUCTION_PORTS.https),
                }),
                '# The shared Caddy: Caddy alone, holding ports 80 and 443 for the production sites on\n' +
                    '# this server. Each site keeps its routes in its own directory; see docs/caddy.md.\n',
            ),
            PRIVATE,
        );
        ok(io, ENV_FILE, 'the shared Caddy\u2019s settings');
        // No project owns it, so taking the shared Caddy down leaves its members attached.
        await createNetwork(io.docker, INGRESS_NETWORK, {
            [MANAGED_LABEL.split('=')[0]!]: 'true',
            [INFRA_DIR_LABEL]: dir,
            [INFRA_PROJECT_LABEL]: project,
        });
        created.network = INGRESS_NETWORK;
        ok(io, 'network', `${INGRESS_NETWORK}, which the Caddy of each site behind it joins`);
        created.file(join(dir, META_FILE));
        writeMetadata(
            dir,
            infraMetadata({
                channel: release.channel,
                source: 'image',
                stack: { version: release.version, image: pin },
                project,
                dir,
                payload: created.checksums,
            }),
        );
        ok(io, META_FILE, 'installation metadata, which self-update keeps current');
        const findings = await io.busy('Validating the configuration', () => validate(io, dir));
        const errors = findingErrors(findings);
        if (errors) {
            throw new CliError(
                `the generated configuration did not validate; please report this:\n${errors}`,
            );
        }
        if (flags.noStart) {
            io.stdout('\nNot starting: --no-start was given.\n');
        } else {
            heading(io, 'Starting the shared Caddy');
            created.project = true;
            await upAndWait(
                io,
                dir,
                'Pulling Caddy, starting it and waiting for it to be healthy',
                '  The shared Caddy needs ports 80 and 443 free. Nothing that was already running was stopped.',
            );
            ok(io, 'caddy', 'healthy: its admin API answers, with its configuration loaded');
        }
    } catch (error) {
        io.stderr(
            `\n${describeError(error)}\n\nThe installation did not complete. Removing what it created\n`,
        );
        const leftovers = await io.busy('Removing what the installation created', () =>
            created.remove(),
        );
        io.stderr(
            leftovers.length > 0
                ? `Some of it could not be removed:\n${leftovers.map((item) => `  ${item}\n`).join('')}`
                : `${dir} is as it was before. Nothing that was already running was stopped.\n`,
        );
        throw new CliError(
            'installation failed; fix the error above and run the same command again.',
        );
    }
    io.stdout(
        [
            '',
            'The shared Caddy is installed.',
            '',
            `  Project      ${project} (${INFRA_PROFILE}), in ${dir}`,
            `  Network      ${INGRESS_NETWORK}`,
            '',
            flags.noStart
                ? 'Nothing is running. Start it with: docker compose up -d'
                : 'It serves no site yet. Install each production site in a directory of its own with',
            ...(flags.noStart
                ? []
                : [
                      './ghost-docker install --domain example.com: its own Caddy joins this one, which',
                      'obtains its certificate when the domain is first asked for.',
                  ]),
            '',
        ].join('\n'),
    );
    return EXIT.ok;
}

// --- The outcome ----------------------------------------------------------------

/**
 * Reports a failure after the first write, and removes what this
 * installation created, so the same command can be run again.
 */
async function undoInstall(
    { io, dir }: Site,
    created: Created,
    importing: Importing | null,
    error: unknown,
): Promise<never> {
    io.stderr(`\n${describeError(error)}\n`);
    importing?.markIncomplete();
    if (created.project) {
        const logs = await io.busy(
            "Reading the services' logs",
            () => compose(io, { dir, profiles: ALL_PROFILES })`logs --no-color --tail 30`,
        );
        if (logs.stdout.trim()) {
            io.stderr(`\nThe services' last words:\n${logs.stdout.trimEnd()}\n`);
        }
    }
    io.stderr(
        `\nThe ${importing === null ? 'installation' : 'import'} did not complete. Removing what it created\n`,
    );
    const leftovers = await io.busy('Removing what the installation created', () =>
        created.remove(),
    );
    if (leftovers.length > 0) {
        io.stderr(
            `Some of it could not be removed:\n${leftovers.map((item) => `  ${item}\n`).join('')}`,
        );
    } else if (importing !== null) {
        io.stderr(
            `${dir} is as it was before the import. The bundle and the source site were not changed.\n`,
        );
    } else {
        io.stderr(`${dir} is as it was before. Nothing that was already running was stopped.\n`);
    }
    throw new CliError(
        `${importing === null ? 'installation' : 'the import'} failed; fix the error above and run the same command again.`,
    );
}

function printSummary(site: Site, importing: Importing | null) {
    const { io, flags, intent, url, production, ghost } = site;
    const admin = intent.adminDomain ? `https://${intent.adminDomain}` : url;
    // Started or not, the operator's proxy is theirs to set up.
    const proxy =
        intent.layout === NO_CADDY_PROFILE
            ? [
                  `Point your proxy at 127.0.0.1:${site.port} for ${[intent.domain, intent.adminDomain].filter(Boolean).join(' and ')},`,
                  'over HTTPS, with X-Forwarded-Proto: https (docs/install.md#your-own-proxy).',
              ]
            : [];
    const next = flags.noStart
        ? [
              'Nothing is running. Start the site with: docker compose up -d',
              ...proxy,
              ...(importing?.manifest.kind === 'portable' ? importing.nextSteps : []),
          ]
        : intent.layout === NO_CADDY_PROFILE
          ? [
                ...proxy,
                ...(importing === null
                    ? [
                          'Configure mail (see ghost.env), then open Ghost Admin and create the owner account.',
                      ]
                    : importing.nextSteps),
            ]
          : production
            ? [
                  "Point the domain's DNS at this host; Caddy then obtains a certificate, and",
                  './ghost-docker check reports it.',
                  ...(importing === null
                      ? [
                            'Configure mail (see ghost.env), then open Ghost Admin and create the owner account.',
                        ]
                      : importing.nextSteps),
              ]
            : importing !== null
              ? importing.nextSteps
              : ['Open Ghost Admin and create the owner account.'];
    io.stdout(
        [
            '',
            'Ghost is installed.',
            '',
            `  Site         ${url}`,
            `  Ghost Admin  ${admin}/ghost/`,
            `  Project      ${site.project} (${site.profiles}), in ${site.dir}`,
            `  Ghost        ${ghost.version}, ${ghost.reference}`,
            ...(site.shared === null
                ? []
                : [
                      `  Ingress      ${describeShared(site.shared)}, through this site's ${INTERNAL_CADDY}`,
                  ]),
            ...(ghostChannelOf(ghost.image) === 'nightly'
                ? [
                      `  Channel      nightly: builds of Ghost ${nightlyTrack(ghost.version) ?? ghost.version}, which it follows, for testing, ${production ? 'which this production site should not run' : 'never for production'}`,
                  ]
                : []),
            `  Loopback     127.0.0.1:${site.port}${intent.layout === NO_CADDY_PROFILE ? ', for your proxy' : ''}`,
            ...(site.mailpitPort === null
                ? []
                : [`  Mailpit      http://127.0.0.1:${site.mailpitPort}, the mail Ghost sends`]),
            ...(site.redisPassword === null
                ? []
                : ["  Redis        Ghost's cache, private to this site"]),
            ...(importing === null ? [] : [`  Imported     ${importing.description}`]),
            ...(intent.services.includes('supervisor')
                ? [
                      "  Supervisor   running; Ghost Admin offers updates within the site's Ghost major",
                  ]
                : []),
            '',
            '.env and ghost.env hold the credentials; back them up.',
            ...next,
            '',
        ].join('\n'),
    );
}

/**
 * Written fresh rather than copied from the example, whose SMTP block is a
 * placeholder: a site shipping with smtp.example.com fails to send mail in a
 * way that looks like a Ghost bug. With Mailpit, mail goes to it; the
 * operator owns these lines afterwards. A key in `carried`, the source
 * site's own settings that follow, is left to them. With Redis, Ghost's
 * cache is the site's Redis.
 */
export function ghostEnvTemplate(
    project: string,
    mode: SiteMode,
    services: readonly string[],
    carried: ReadonlySet<string> = new Set(),
): string {
    const mailpit = services.includes('mailpit');
    return [
        `# Ghost application settings for ${project}; see ghost.env.example.`,
        '# Write values with ./ghost-docker config set ghost.env KEY VALUE, which encodes',
        mailpit
            ? '# them for Compose. Mail goes to Mailpit, whose inbox is at MAILPIT_PORT in .env.'
            : '# them for Compose. Staff invites and password resets need mail__* (SMTP) set.',
        '',
        // ActivityPub (and analytics, added later) need Ghost's public API.
        ...(services.includes('activitypub') ? [env.serialize('labs__publicAPI', 'true')] : []),
        // The image's config.development.json is its production config, which
        // turns new-device verification on, so NODE_ENV=development does not
        // turn it off as Ghost's own development config does. Signing in from
        // a second browser would then email a code that, without Mailpit,
        // never arrives.
        ...(mode === 'local' && !carried.has(LOCAL_DEVICE_VERIFICATION[0])
            ? [env.serialize(...LOCAL_DEVICE_VERIFICATION)]
            : []),
        ...(mailpit ? mailpitMail(project).map(([key, value]) => env.serialize(key, value)) : []),
        // Set whatever the Ghost: one without the upgrade adapter type never
        // loads it, and one updated to a Ghost with it then uses it.
        ...(services.includes('supervisor')
            ? UPGRADE_ADAPTER.map(([key, value]) => env.serialize(key, value))
            : []),
        ...(!services.includes('redis')
            ? []
            : redisCache(project)
                  .filter(([key]) => !carried.has(key))
                  .map(([key, value]) => env.serialize(key, value))),
        '',
    ].join('\n');
}

/** A local site's staff sign in without a code emailed to each new device. */
export const LOCAL_DEVICE_VERIFICATION: [string, string] = [
    'security__staffDeviceVerification',
    'false',
];

/** Ghost's SMTP settings for the site's own Mailpit, by its unique alias. */
export const mailpitMail = (project: string): [string, string][] => [
    ['mail__transport', 'SMTP'],
    ['mail__options__host', `mailpit-${project}`],
    ['mail__options__port', '1025'],
    ['mail__options__secure', 'false'],
];

/**
 * The caches Ghost keeps in the site's Redis. Each awaits its reads; the
 * settings cache does not, so it stays in Ghost's memory. The public posts
 * and tags caches are off unless their host setting turns them on, and
 * Ghost empties them whenever the site's content changes.
 */
export const REDIS_CACHES = ['imageSizes', 'gscan', 'postsPublic', 'tagsPublic'] as const;

/** Ghost's settings for the site's own Redis, by its unique alias (docs/configuration.md#redis). */
export const redisCache = (project: string): [string, string][] => [
    ['adapters__cache__Redis__host', `redis-${project}`],
    ['adapters__cache__Redis__port', '6379'],
    // From the secret compose.yml mounts, never Ghost's environment.
    ['adapters__cache__Redis__password_FILE', '/run/secrets/redis_password'],
    // One connection for every cache, rather than one each.
    ['adapters__cache__Redis__reuseConnection', 'true'],
    // While Redis is down, a cache read is a miss rather than a wait: commands
    // fail at once instead of queueing for the reconnect, and a slow read
    // gives up. Without these, every page waits until Redis is back.
    ['adapters__cache__Redis__storeConfig__enableOfflineQueue', 'false'],
    ['adapters__cache__Redis__getTimeoutMilliseconds', '500'],
    // Its own prefix each: the caches' keys could otherwise collide.
    ...REDIS_CACHES.flatMap((cache): [string, string][] => [
        [`adapters__cache__${cache}__adapter`, 'Redis'],
        [`adapters__cache__${cache}__keyPrefix`, `${cache}:`],
    ]),
    ['hostSettings__postsPublicCache__enabled', 'true'],
    ['hostSettings__tagsPublicCache__enabled', 'true'],
];
