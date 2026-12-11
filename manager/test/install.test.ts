// install, against a scripted daemon and Compose. What a real installation
// does on a real host is tests/e2e/install.sh; this is what it decides.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { choosePort, secret } from '../src/commands/install.ts';
import { projectName, slug } from '../src/project.ts';
import * as env from '../src/env.ts';
import { ghostTag } from '../src/ghost.ts';
import { failed, harness, json, ok, type Harness } from './helpers.ts';
import { imageApi, imageStack, INDEX, REFERENCE, REPO, rootContainer } from './site.ts';

let h: Harness;
let stack: string;
let compose: string[][];
let up: () => ReturnType<typeof ok>;
beforeEach(() => {
    h = harness();
    stack = imageStack(h);

    compose = [];
    up = () => ok('');
    h.daemon.api = imageApi();
    h.daemon.run = rootContainer;
    h.daemon.composeRun = (args) => {
        compose.push(args);
        switch (args[0]) {
            case 'config':
                return ok(JSON.stringify({ services: { ghost: { environment: {} } } }));
            case 'up':
                return up();
            default:
                return ok('');
        }
    };
});
afterEach(() => h.cleanup());

const install = (...args: string[]) => h.run('install', ...args);
const siteFiles = () =>
    readdirSync(h.dir)
        .filter((name) => name !== '.ghost-docker-probe')
        .sort();

describe('refusals that change nothing', () => {
    test('usage errors exit 2', async () => {
        for (const [args, message] of [
            [[], /a production site needs --domain example\.com; for a local site, use --local/],
            [['--local', '--domain', 'example.com'], /not both/],
            [['--local', '--with', 'analytics'], /set up after installation.*\n.*TINYBIRD\.md/],
            [['--local', '--without', 'redis'], /without/],
            [
                ['--local', '--admin-domain', 'admin.example.com'],
                /--admin-domain applies to production sites only/,
            ],
            [['--local', '--email', 'ops@example.com'], /--email applies to production sites only/],
            [['--domain', 'https://example.com'], /--domain must be a hostname, not a URL/],
            [['--domain', 'example.com', '--email', 'nobody'], /--email must be an email address/],
            [['--domain', 'example.com', '--admin-domain', 'example.com'], /must differ/],
            [['--local', '--with', 'memcached'], /unknown optional service: memcached/],
            [['--domain', 'example.com', '--with', 'mailpit'], /mailpit is for local sites only/],
            [['--local', '--with', 'activitypub'], /activitypub is for production sites only/],
            [['--local', '--no-caddy'], /--no-caddy applies to production sites/],
            [
                ['--domain', 'example.com', '--no-caddy', '--email', 'ops@example.com'],
                /--email is Caddy's ACME account/,
            ],
            [
                ['--domain', 'example.com', '--no-caddy', '--with', 'activitypub'],
                /--with activitypub needs Caddy's routes, and this site is behind your own proxy[\s\S]*docs\/configuration\.md#your-own-proxy/,
            ],
            [['--local', '--with', 'production'], /--with selects optional services/],
            [['--local', '--port', '70000'], /port number/],
            [['--local', '--frobnicate'], /frobnicate/],
            // Options whose step has not landed do not exist yet.
            [['--migrate'], /Unknown option '--migrate'/],
            [
                ['--local', '--channel', 'nightly'],
                /--channel must be stable or beta: got 'nightly'/,
            ],
            [
                ['--local', '--release', '1.2.3'],
                /--release must be a release, vX\.Y\.Z or vX\.Y\.Z-beta\.N/,
            ],
            [
                ['--local', '--channel', 'beta', '--release', 'v1.0.0'],
                /choose --channel or --release, not both/,
            ],
        ] as const) {
            const result = await install(...args);
            assert.equal(result.code, 2, `${args.join(' ')}: ${result.stderr}`);
            assert.match(result.stderr, message);
        }
        assert.deepEqual(siteFiles(), []);
    });

    test('without --local, it is a production site, and at a terminal the domain is asked for', async () => {
        h.answers = ['example.com'];
        assert.equal((await install('--no-start')).code, 0);
        assert.deepEqual(h.asked, ['Its domain (example.com):']);
        assert.equal(
            env.get(readFileSync(join(h.dir, '.env'), 'utf8'), 'URL'),
            'https://example.com',
        );
    });

    test('--no-prompt never asks, even at a terminal', async () => {
        h.answers = ['example.com'];
        const result = await install('--no-prompt');
        assert.equal(result.code, 2);
        assert.match(result.stderr, /a production site needs --domain/);
        assert.deepEqual(h.asked, []);
    });

    test('nothing is asked before the directory is known to be free', async () => {
        h.answers = ['local'];
        writeFileSync(join(h.dir, '.env'), 'A="b"\n');
        assert.equal((await install()).code, 1);
        assert.deepEqual(h.asked, []);
    });

    test('an existing site is never installed over', async () => {
        writeFileSync(join(h.dir, '.env'), 'A="b"\n');
        const result = await install('--local');
        assert.equal(result.code, 1);
        assert.match(result.stderr, /already holds a site.*\n.*Nothing has been changed/);
    });

    test('files the payload would write over are refused, by name', async () => {
        writeFileSync(join(h.dir, 'compose.yml'), 'mine\n');
        const result = await install('--local');
        assert.equal(result.code, 1);
        assert.match(result.stderr, /already has compose\.yml, which installation would write/);
        assert.equal(readFileSync(join(h.dir, 'compose.yml'), 'utf8'), 'mine\n');
    });

    test('existing data is never installed over', async () => {
        mkdirSync(join(h.dir, 'data', 'mysql'), { recursive: true });
        writeFileSync(join(h.dir, 'data', 'mysql', 'ibdata1'), '');
        const result = await install('--local');
        assert.match(result.stderr, /data\/mysql is not empty/);
    });

    test('a port a container publishes is refused before anything is written, naming the container', async () => {
        h.daemon.containers = [
            {
                Id: 'p',
                Names: ['/operators-proxy'],
                Ports: [
                    { PrivatePort: 80, PublicPort: 80, Type: 'tcp' },
                    { PrivatePort: 443, PublicPort: 443, Type: 'tcp' },
                ],
            },
        ];
        const result = await install('--domain', 'example.com');
        assert.equal(result.code, 1);
        assert.match(
            result.stderr,
            /port 80 is already in use by the Docker container operators-proxy/,
        );
        assert.match(result.stderr, /port 443/);
        assert.match(result.stderr, /Nothing was stopped\. Nothing has been changed\./);
        assert.deepEqual(siteFiles(), []);
        assert.ok(
            !compose.some((args) => args[0] === 'up' || args[0] === 'down'),
            'Compose was asked to change something',
        );
    });

    test('an explicit --port a container publishes is refused, not moved', async () => {
        h.daemon.containers = [
            {
                Id: 'o',
                Names: ['/other-site-ghost-1'],
                Ports: [{ PrivatePort: 2368, PublicPort: 2400, Type: 'tcp' }],
            },
        ];
        const result = await install('--local', '--port', '2400');
        assert.match(
            result.stderr,
            /port 2400 is already in use by the Docker container other-site-ghost-1\n.*--port/,
        );
    });

    const stoppedSite = () => {
        h.daemon.containers = [
            {
                Id: 'a',
                Names: ['/ghost-local-a-ghost-1'],
                State: 'exited',
                Labels: { 'org.ghost.docker.managed': 'true' },
                Ports: [],
                HostConfig: {
                    PortBindings: { '2368/tcp': [{ HostIp: '127.0.0.1', HostPort: '2368' }] },
                },
            },
            // Anything else that is stopped is not looked into.
            { Id: 'x', Names: ['/something-else'], State: 'exited', Labels: {}, Ports: [] },
        ];
    };

    test('a chosen port skips the port of a stopped site', async () => {
        stoppedSite();
        const result = await install('--local', '--no-start');
        assert.equal(result.code, 0, result.stderr);
        assert.equal(env.get(readFileSync(join(h.dir, '.env'), 'utf8'), 'GHOST_PORT'), '2369');
    });

    test('an explicit --port a stopped site takes is only warned about', async () => {
        stoppedSite();
        const result = await install('--local', '--port', '2368', '--no-start');
        assert.equal(result.code, 0, result.stderr);
        assert.match(
            result.stderr,
            /warning +port +port 2368 is also published by the stopped container ghost-local-a-ghost-1; only one can run at a time/,
        );
        assert.equal(env.get(readFileSync(join(h.dir, '.env'), 'utf8'), 'GHOST_PORT'), '2368');
    });

    test('an explicit --port a stopped site takes is still refused when a host process holds it', async () => {
        stoppedSite();
        h.daemon.hostPorts = [2368];
        const result = await install('--local', '--port', '2368', '--no-start');
        assert.equal(result.code, 1);
        assert.match(
            result.stderr,
            /port 2368 is already in use on this host by something outside Docker/,
        );
        assert.deepEqual(siteFiles(), []);
    });

    test('an explicit --port a host process holds is refused where Docker would publish over it', async () => {
        h.daemon.hostPorts = [2368];
        const result = await install('--local', '--port', '2368', '--no-start');
        assert.equal(result.code, 1);
        assert.match(
            result.stderr,
            /port 2368 is already in use on this host by something outside Docker.*\n.*ghost ls[\s\S]*--port/,
        );
        assert.deepEqual(siteFiles(), []);
    });

    test('a chosen port skips those a host process holds', async () => {
        h.daemon.hostPorts = [2368, 2369];
        assert.equal((await install('--local', '--no-start')).code, 0);
        assert.equal(env.get(readFileSync(join(h.dir, '.env'), 'utf8'), 'GHOST_PORT'), '2370');
    });

    test('where the host cannot be asked (a Linux engine), the default port is taken as free', async () => {
        h.daemon.hostPorts = null;
        assert.equal((await install('--local', '--no-start')).code, 0);
        assert.equal(env.get(readFileSync(join(h.dir, '.env'), 'utf8'), 'GHOST_PORT'), '2368');
    });

    test('existing Mailpit data is never installed over either', async () => {
        mkdirSync(join(h.dir, 'data', 'mailpit'), { recursive: true });
        writeFileSync(join(h.dir, 'data', 'mailpit', 'mailpit.db'), '');
        const result = await install('--local', '--with', 'mailpit');
        assert.match(result.stderr, /data\/mailpit is not empty/);
    });

    test("Mailpit's port skips those a container publishes, a host process holds, and Ghost's", async () => {
        h.daemon.containers = [
            {
                Id: 'o',
                Names: ['/other-mailpit-1'],
                Ports: [{ PrivatePort: 8025, PublicPort: 8025, Type: 'tcp' }],
            },
        ];
        h.daemon.hostPorts = [8026];
        const result = await install(
            '--local',
            '--port',
            '8027',
            '--with',
            'mailpit',
            '--no-start',
        );
        assert.equal(result.code, 0, result.stderr);
        const values = env.toRecord(readFileSync(join(h.dir, '.env'), 'utf8'));
        assert.equal(values.GHOST_PORT, '8027');
        assert.equal(values.MAILPIT_PORT, '8028');
    });

    test('a failed preflight changes nothing', async () => {
        h.daemon.info = { ServerVersion: '24.0.0', OSType: 'linux', Architecture: 'x86_64' };
        const result = await install('--local');
        assert.equal(result.code, 1);
        assert.match(result.stderr, /preflight failed\. Nothing has been changed/);
        assert.deepEqual(siteFiles(), []);
    });

    test('the supervisor is refused under user-namespace remapping, changing nothing', async () => {
        h.daemon.info = {
            ...h.daemon.info,
            SecurityOptions: ['name=seccomp,profile=builtin', 'name=userns'],
        };
        const result = await install('--local', '--with', 'supervisor');
        assert.equal(result.code, 1);
        assert.match(
            result.stderr,
            /not supported under rootless Docker or user-namespace remapping/,
        );
        assert.deepEqual(siteFiles(), []);
    });

    test('a Ghost version that cannot be resolved changes nothing', async () => {
        const api = h.daemon.api!;
        h.daemon.api = (request) =>
            request.path === '/images/create'
                ? json(404, { message: 'manifest unknown' })
                : api(request);
        const result = await install('--local', '--version', '0.0.1');
        assert.equal(result.code, 1);
        assert.match(
            result.stderr,
            /ghost:0\.0\.1-next-alpine could not be pulled: manifest unknown/,
        );
        assert.deepEqual(siteFiles(), []);
    });

    test('an image installed by Ghost-CLI is refused and changes nothing', async () => {
        h.daemon.api = imageApi({ ghost: { '6-alpine': '6.67.0' }, legacy: ['6-alpine'] });
        const result = await install('--local', '--version', '6-alpine');
        assert.equal(result.code, 1);
        assert.match(
            result.stderr,
            /ghost:6-alpine is installed by Ghost-CLI, a layout this release does not run\.\n.*ghost:6-next-alpine/,
        );
        assert.deepEqual(siteFiles(), []);
    });
});

describe('a local site, not started', () => {
    beforeEach(async () => {
        h.daemon.containers = [
            {
                Id: 'o',
                Names: ['/other'],
                Ports: [{ PrivatePort: 2368, PublicPort: 2368, Type: 'tcp' }],
            },
        ];
        const result = await install('--local', '--no-start');
        assert.equal(result.code, 0, result.stderr);
    });

    test('ghost.env turns off new-device verification, which would email a code', () => {
        const values = env.toRecord(readFileSync(join(h.dir, 'ghost.env'), 'utf8'));
        assert.deepEqual(values, { security__staffDeviceVerification: 'false' });
    });

    test('the default port skips one a container publishes', () => {
        assert.equal(env.get(readFileSync(join(h.dir, '.env'), 'utf8'), 'GHOST_PORT'), '2369');
    });

    test('.env holds the exact pin, the image layout and generated credentials, privately', () => {
        const values = env.toRecord(readFileSync(join(h.dir, '.env'), 'utf8'));
        assert.equal(values.GHOST_IMAGE_REF, REFERENCE);
        assert.equal(values.GHOST_VERSION, '6-next-alpine');
        assert.equal(values.GHOST_TINYBIRD_PATH, '/home/ghost/core/server/data/tinybird');
        assert.equal(values.COMPOSE_PROFILES, 'local');
        assert.equal(values.PROJECT_DIR, h.dir);
        assert.equal(values.RESTART_POLICY, 'no');
        assert.match(values.DATABASE_PASSWORD!, /^[0-9a-f]{48}$/);
        assert.notEqual(values.DATABASE_PASSWORD, values.DATABASE_ROOT_PASSWORD);
        for (const file of ['.env', 'ghost.env', '.ghost-docker.json']) {
            assert.equal(statSync(join(h.dir, file)).mode & 0o777, 0o600, file);
        }
    });

    test('the payload is written with its checksums, and the launcher pinned', () => {
        const metadata = JSON.parse(readFileSync(join(h.dir, '.ghost-docker.json'), 'utf8'));
        assert.equal(metadata.source, 'image');
        assert.equal(metadata.ghost.digest, INDEX);
        assert.ok(metadata.payload['compose.yml'] && metadata.payload['ghost-docker']);
        assert.equal(
            readFileSync(join(h.dir, 'compose.yml'), 'utf8'),
            readFileSync(join(REPO, 'compose.yml'), 'utf8'),
        );
        const launcher = readFileSync(join(h.dir, 'ghost-docker'), 'utf8');
        assert.match(
            launcher,
            new RegExp(`^readonly GD_PINNED_IMAGE="sha256:${'2'.repeat(64)}"$`, 'm'),
        );
        // A development build follows no channel.
        assert.match(launcher, /^readonly GD_PINNED_CHANNEL=""$/m);
        assert.equal(statSync(join(h.dir, 'ghost-docker')).mode & 0o777, 0o755);
        assert.equal(
            statSync(join(h.dir, 'mysql-init', 'create-multiple-databases.sh')).mode & 0o111,
            statSync(join(REPO, 'mysql-init', 'create-multiple-databases.sh')).mode & 0o111,
        );
    });

    test('each silent wait had a spinner, and nothing was started behind one', () => {
        assert.deepEqual(h.spun, [
            'Checking Docker and the site directory',
            'Resolving the Ghost image',
            'Resolving the manager image',
            'Validating the configuration',
        ]);
    });

    test('nothing was started', () => {
        assert.ok(!compose.some((args) => args[0] === 'up' || args[0] === 'run'));
    });

    test('caddy/ and tinybird/ are left out, as only production sites use them', () => {
        const metadata = JSON.parse(readFileSync(join(h.dir, '.ghost-docker.json'), 'utf8'));
        assert.ok(!existsSync(join(h.dir, 'caddy')));
        assert.ok(!existsSync(join(h.dir, 'tinybird')));
        assert.deepEqual(
            Object.keys(metadata.payload).filter((file) => /^(caddy|tinybird)\//.test(file)),
            [],
        );
        assert.ok(metadata.payload['mysql-init/create-multiple-databases.sh']);
    });
});

describe('a local site with Mailpit, not started', () => {
    let result: Awaited<ReturnType<typeof install>>;
    beforeEach(async () => {
        result = await install('--local', '--with', 'mailpit', '--no-start');
        assert.equal(result.code, 0, result.stderr);
    });

    test('.env selects it and publishes its inbox on a port of its own', () => {
        const values = env.toRecord(readFileSync(join(h.dir, '.env'), 'utf8'));
        assert.equal(values.COMPOSE_PROFILES, 'local,mailpit');
        assert.equal(values.GHOST_PORT, '2368');
        assert.equal(values.MAILPIT_PORT, '8025');
    });

    test('ghost.env sends mail to it by its unique alias, and nothing else is added', () => {
        const values = env.toRecord(readFileSync(join(h.dir, 'ghost.env'), 'utf8'));
        const project = env.get(readFileSync(join(h.dir, '.env'), 'utf8'), 'COMPOSE_PROJECT_NAME');
        assert.deepEqual(values, {
            security__staffDeviceVerification: 'false',
            mail__transport: 'SMTP',
            mail__options__host: `mailpit-${project}`,
            mail__options__port: '1025',
            mail__options__secure: 'false',
        });
    });

    test('its inbox has a data directory, and the summary says where it is', () => {
        assert.ok(statSync(join(h.dir, 'data', 'mailpit')).isDirectory());
        assert.match(result.stdout, /data\/ghost, data\/mysql and data\/mailpit/);
        assert.match(result.stdout, /Mailpit +http:\/\/127\.0\.0\.1:8025/);
        const metadata = JSON.parse(readFileSync(join(h.dir, '.ghost-docker.json'), 'utf8'));
        assert.deepEqual(metadata.profiles, ['local', 'mailpit']);
    });
});

describe('a local site with Redis, not started', () => {
    test("ghost.env points Ghost's awaited caches at it, with its password as a file; never settings", async () => {
        const result = await install('--local', '--with', 'redis', '--no-start');
        assert.equal(result.code, 0, result.stderr);
        const site = env.toRecord(readFileSync(join(h.dir, '.env'), 'utf8'));
        assert.equal(site.COMPOSE_PROFILES, 'local,redis');
        assert.match(site.REDIS_PASSWORD ?? '', /^[0-9a-f]{48}$/);
        const ghost = env.toRecord(readFileSync(join(h.dir, 'ghost.env'), 'utf8'));
        assert.equal(ghost.adapters__cache__Redis__host, `redis-${site.COMPOSE_PROJECT_NAME}`);
        // From the secret file compose.yml mounts; the password is never in ghost.env.
        assert.equal(ghost.adapters__cache__Redis__password_FILE, '/run/secrets/redis_password');
        assert.equal(ghost.adapters__cache__Redis__password, undefined);
        assert.ok(!readFileSync(join(h.dir, 'ghost.env'), 'utf8').includes(site.REDIS_PASSWORD!));
        // The settings cache is read synchronously, so it must stay in memory.
        assert.equal(ghost.adapters__cache__active, undefined);
        assert.equal(ghost.adapters__cache__settings__adapter, undefined);
        for (const cache of ['imageSizes', 'gscan', 'postsPublic', 'tagsPublic']) {
            assert.equal(ghost[`adapters__cache__${cache}__adapter`], 'Redis');
            assert.equal(ghost[`adapters__cache__${cache}__keyPrefix`], `${cache}:`);
        }
        assert.match(result.stdout, /Redis +Ghost's cache/);
    });
});

describe('a local site with the upgrade supervisor, not started', () => {
    let result: Awaited<ReturnType<typeof install>>;
    beforeEach(async () => {
        h.env.GD_HOST_SOCKET = '/run/user-docker.sock';
        result = await install('--local', '--with', 'supervisor', '--no-start');
        assert.equal(result.code, 0, result.stderr);
    });

    test('.env selects it, runs it as the installer, on the pinned manager, at minor updates', () => {
        const values = env.toRecord(readFileSync(join(h.dir, '.env'), 'utf8'));
        assert.equal(values.COMPOSE_PROFILES, 'local,supervisor');
        assert.equal(values.SUPERVISOR_UPDATES, undefined);
        assert.equal(values.SUPERVISOR_UID, String(h.env.GD_UID));
        assert.equal(values.SUPERVISOR_GID, String(h.env.GD_GID));
        assert.match(values.MANAGER_IMAGE_REF ?? '', /@sha256:|^sha256:/);
        assert.equal(values.DOCKER_SOCKET, '/run/user-docker.sock');
    });

    test('ghost.env turns on HttpUpgradeAdapter on its socket, whatever the Ghost', () => {
        // The harness's Ghost is 6.67.0, which has no upgrade adapter type and ignores these.
        const values = env.toRecord(readFileSync(join(h.dir, 'ghost.env'), 'utf8'));
        assert.equal(values.adapters__upgrade__active, 'HttpUpgradeAdapter');
        assert.equal(
            values.adapters__upgrade__HttpUpgradeAdapter__socketPath,
            '/run/ghost-upgrade/supervisor.sock',
        );
        assert.match(result.stdout, /Supervisor +running; Ghost Admin offers updates/);
    });
});

describe('a site on your own build of Ghost', () => {
    test('--ghost-image installs from that repository, pinned by digest', async () => {
        h.daemon.api = imageApi({
            ghost: { '6.72.0-local': '6.72.0' },
            repository: 'localhost:5000/ghost',
        });
        const result = await install(
            '--local',
            '--ghost-image',
            'localhost:5000/ghost',
            '--version',
            '6.72.0-local',
            '--no-start',
        );
        assert.equal(result.code, 0, result.stderr);
        const values = env.toRecord(readFileSync(join(h.dir, '.env'), 'utf8'));
        assert.equal(values.GHOST_IMAGE, 'localhost:5000/ghost');
        assert.equal(values.GHOST_VERSION, '6.72.0-local');
        assert.equal(values.GHOST_IMAGE_REF, `localhost:5000/ghost@${INDEX}`);
        const metadata = JSON.parse(readFileSync(join(h.dir, '.ghost-docker.json'), 'utf8'));
        assert.equal(metadata.ghost.image, 'localhost:5000/ghost');
        assert.equal(metadata.ghost.version, '6.72.0');
    });

    test('refuses a reference with a tag, and the nightly channel or an import beside it', async () => {
        for (const [args, pattern] of [
            [['--ghost-image', 'localhost:5000/ghost:6-local'], /must be an image repository/],
            [
                ['--ghost-image', 'x/ghost', '--ghost-channel', 'nightly'],
                /not both: the channel is its image/,
            ],
            [
                ['--ghost-image', 'x/ghost', '--import', '/nonexistent.tgz'],
                /--ghost-image cannot be combined with --import/,
            ],
        ] as const) {
            const result = await install('--local', ...args);
            assert.equal(result.code, 2, `${args.join(' ')}: ${result.stderr}`);
            assert.match(result.stderr, pattern);
        }
    });
});

describe('which release', () => {
    const release = (version: string) => {
        h.env.GD_VERSION_FILE = `${stack}-version.json`;
        writeFileSync(h.env.GD_VERSION_FILE, JSON.stringify({ version, commit: 'c'.repeat(40) }));
    };
    const metadata = () => JSON.parse(readFileSync(join(h.dir, '.ghost-docker.json'), 'utf8'));
    const pinnedChannel = () =>
        /^readonly GD_PINNED_CHANNEL="(.*)"$/m.exec(
            readFileSync(join(h.dir, 'ghost-docker'), 'utf8'),
        )?.[1];

    test('a release records itself and its channel, and the launcher follows it', async () => {
        release('v0.2.0-beta.3');
        const result = await install('--local', '--no-start');
        assert.equal(result.code, 0, result.stderr);
        assert.equal(metadata().channel, 'beta');
        assert.deepEqual(metadata().stack, {
            version: 'v0.2.0-beta.3',
            ref: 'v0.2.0-beta.3',
            image: `sha256:${'2'.repeat(64)}`,
            previous: null,
        });
        assert.equal(pinnedChannel(), 'beta');
    });

    test('the channel the launcher resolved is the one recorded', async () => {
        // `beta` resolves to a release when it is the newest of all.
        release('v1.0.0');
        h.env.GD_CHANNEL = 'beta';
        const result = await install('--local', '--no-start');
        assert.equal(result.code, 0, result.stderr);
        assert.equal(metadata().channel, 'beta');
        assert.equal(pinnedChannel(), 'beta');
    });

    test('--channel and --release are recorded as asked', async () => {
        release('v1.0.0');
        h.env.GD_CHANNEL = 'beta';
        const result = await install('--local', '--no-start', '--release', 'v1.0.0');
        assert.equal(result.code, 0, result.stderr);
        assert.equal(metadata().channel, 'stable');
    });

    test('a manager that is not the release asked for changes nothing', async () => {
        release('v1.0.0');
        const result = await install('--local', '--no-start', '--release', 'v1.1.0');
        assert.equal(result.code, 1);
        assert.match(
            result.stderr,
            /--release v1\.1\.0 was asked for, but this manager is v1\.0\.0/,
        );
        assert.deepEqual(siteFiles(), []);
    });
});

describe('a production site, not started', () => {
    test('its routes are written once, with the ACME account, and nothing is run to do it', async () => {
        const result = await install(
            '--domain',
            'example.com',
            '--email',
            'ops@example.com',
            '--no-start',
        );
        assert.equal(result.code, 0, result.stderr);
        const routes = readFileSync(join(h.dir, 'caddy', 'sites', 'site.caddy'), 'utf8');
        assert.match(routes, /^example\.com \{$/m);
        assert.match(routes, /^\ttls ops@example\.com$/m);
        assert.match(routes, /reverse_proxy ghost-ghost-example-com:2368/);
        const metadata = JSON.parse(readFileSync(join(h.dir, '.ghost-docker.json'), 'utf8'));
        assert.ok(metadata.payload['caddy/Caddyfile'] && metadata.payload['tinybird/Dockerfile']);
        // The email lives in the routes, where changing it takes effect.
        assert.equal(env.get(readFileSync(join(h.dir, '.env'), 'utf8'), 'ACME_EMAIL'), undefined);
        // Production keeps Ghost's new-device verification.
        assert.equal(
            env.get(
                readFileSync(join(h.dir, 'ghost.env'), 'utf8'),
                'security__staffDeviceVerification',
            ),
            undefined,
        );
        assert.ok(!compose.some((args) => args[0] === 'run' || args[0] === 'up'));
    });
});

describe('a production site behind your own proxy', () => {
    test('ports 80 and 443 are left to the proxy, even when a container publishes them', async () => {
        h.daemon.containers = [
            {
                Id: 'p',
                Names: ['/operators-proxy'],
                Ports: [
                    { PrivatePort: 80, PublicPort: 80, Type: 'tcp' },
                    { PrivatePort: 443, PublicPort: 443, Type: 'tcp' },
                ],
            },
        ];
        const result = await install('--domain', 'example.com', '--no-caddy', '--no-start');
        assert.equal(result.code, 0, result.stderr);
    });

    test('it is a production site with no Caddy: no routes, no Caddy ports, and the proxy is told where Ghost is', async () => {
        const result = await install(
            '--domain',
            'example.com',
            '--admin-domain',
            'admin.example.com',
            '--no-caddy',
            '--with',
            'supervisor',
            '--no-start',
        );
        assert.equal(result.code, 0, result.stderr);
        const values = env.toRecord(readFileSync(join(h.dir, '.env'), 'utf8'));
        assert.equal(values.COMPOSE_PROFILES, 'no-caddy,supervisor');
        assert.equal(values.SITE_MODE, 'production');
        assert.equal(values.NODE_ENV, 'production');
        assert.equal(values.RESTART_POLICY, 'unless-stopped');
        assert.equal(values.URL, 'https://example.com');
        assert.equal(values.ADMIN_URL, 'https://admin.example.com');
        assert.equal(values.COMPOSE_PROJECT_NAME, 'ghost-example-com');
        assert.equal(values.HTTP_PORT, undefined);
        assert.equal(values.HTTPS_PORT, undefined);
        assert.ok(!existsSync(join(h.dir, 'caddy')));
        assert.ok(!existsSync(join(h.dir, 'tinybird')));
        const metadata = JSON.parse(readFileSync(join(h.dir, '.ghost-docker.json'), 'utf8'));
        assert.equal(metadata.mode, 'production');
        assert.deepEqual(metadata.profiles, ['no-caddy', 'supervisor']);
        assert.deepEqual(
            Object.keys(metadata.payload).filter((file) => /^(caddy|tinybird)\//.test(file)),
            [],
        );
        assert.match(result.stdout, /Loopback {5}127\.0\.0\.1:2368, for your proxy/);
        // Not started, the proxy is still the operator's to set up first.
        assert.match(
            result.stdout,
            /Nothing is running\.[^\n]*\nPoint your proxy at 127\.0\.0\.1:2368 for example\.com and admin\.example\.com,\nover HTTPS, with X-Forwarded-Proto: https/,
        );
        assert.match(result.stdout, /\.env and ghost\.env are valid for a production site/);
        assert.ok(!compose.some((args) => args[0] === 'up' || args[0] === 'run'));
    });

    test('started, it is verified by Ghost alone, and the proxy is left to the operator', async () => {
        h.daemon.composeRun = (args) => {
            compose.push(args);
            switch (args[0]) {
                case 'config':
                    return ok(JSON.stringify({ services: { ghost: { environment: {} } } }));
                case 'ps':
                    return ok(
                        JSON.stringify({
                            Service: 'ghost',
                            State: 'running',
                            Health: 'healthy',
                            Publishers: [{ URL: '127.0.0.1', PublishedPort: 2368 }],
                        }),
                    );
                default:
                    return ok('');
            }
        };
        const result = await install('--domain', 'example.com', '--no-caddy');
        assert.equal(result.code, 0, result.stderr);
        assert.match(
            result.stdout,
            /ingress {12}your own proxy, which the manager does not configure/,
        );
        assert.match(result.stdout, /Point your proxy at 127\.0\.0\.1:2368 for example\.com/);
        assert.doesNotMatch(result.stdout, /caddy\/|ok +caddy|Caddy obtains/);
        assert.deepEqual(h.network.probes, []);
    });
});

describe('the project name', () => {
    /** A container of `project`, made in `dir`, as Compose labels it. */
    const containerOf = (project: string, dir: string) => ({
        Id: `${project}-id`,
        Names: [`/${project}-ghost-1`],
        State: 'exited',
        Labels: {
            'com.docker.compose.project': project,
            'com.docker.compose.project.working_dir': dir,
            'com.docker.compose.service': 'ghost',
        },
        Ports: [],
    });

    test('a local site is named for its directory and a random pair, kept in .env', async () => {
        const result = await install('--local', '--no-start');
        assert.equal(result.code, 0, result.stderr);
        const project = env.get(readFileSync(join(h.dir, '.env'), 'utf8'), 'COMPOSE_PROJECT_NAME');
        const directory = slug(basename(h.dir));
        assert.match(project ?? '', new RegExp(`^ghost-local-${directory}-[a-z]+-[a-z-]+$`));
        assert.equal(
            JSON.parse(readFileSync(join(h.dir, '.ghost-docker.json'), 'utf8')).site.project,
            project,
        );
        assert.match(result.stdout, new RegExp(`Project +${project} `));
    });

    test('--name is used as given, in either mode', async () => {
        const result = await install('--local', '--name', 'acme-theme', '--no-start');
        assert.equal(result.code, 0, result.stderr);
        assert.equal(
            env.get(readFileSync(join(h.dir, '.env'), 'utf8'), 'COMPOSE_PROJECT_NAME'),
            'acme-theme',
        );
        assert.equal(
            JSON.parse(readFileSync(join(h.dir, '.ghost-docker.json'), 'utf8')).site.project,
            'acme-theme',
        );
    });

    test('a --name Compose or DNS would not take is refused before anything is written', async () => {
        for (const name of ['Acme', '_acme', 'acme_theme', 'a'.repeat(46)]) {
            const result = await install('--local', '--name', name, '--no-start');
            assert.equal(result.code, 2, name);
            assert.match(result.stderr, /--name .*lowercase letters, digits and dashes/);
            assert.deepEqual(siteFiles(), []);
        }
    });

    test('a --name another directory has containers for is refused', async () => {
        h.daemon.containers = [containerOf('acme-theme', '/srv/other')];
        const result = await install('--local', '--name', 'acme-theme', '--no-start');
        assert.equal(result.code, 1);
        assert.match(result.stderr, /the Compose project acme-theme belongs to \/srv\/other/);
        assert.deepEqual(siteFiles(), []);
    });

    test('a production name another directory has containers for is refused', async () => {
        h.daemon.containers = [containerOf('ghost-example-com', '/srv/other')];
        const result = await install('--domain', 'example.com', '--no-start');
        assert.equal(result.code, 1);
        assert.match(
            result.stderr,
            /the Compose project ghost-example-com belongs to \/srv\/other: its containers \(ghost-example-com-ghost-1\)/,
        );
        assert.match(result.stderr, /Nothing has been changed/);
        assert.deepEqual(siteFiles(), []);
    });
});

describe('a failed start', () => {
    test('a busy port names itself and --port, and everything created is removed', async () => {
        up = () =>
            failed(
                1,
                ' Container ghost-local-x-ghost-1  Starting\nError response from daemon: failed to set up container networking: driver failed programming external connectivity on endpoint ghost-local-x-ghost-1: Bind for 127.0.0.1:2368 failed: port is already allocated',
            );
        const result = await install('--local');
        assert.equal(result.code, 1);
        // Docker's own words, which name the port, and what to do about it.
        assert.match(result.stderr, /Bind for 127\.0\.0\.1:2368 failed: port is already allocated/);
        assert.match(result.stderr, /choose another for Ghost with --port/);
        assert.match(result.stderr, /Nothing that was already running was stopped/);
        assert.match(result.stderr, /is as it was before/);
        assert.deepEqual(siteFiles(), []);
        assert.ok(
            compose.some((args) => args[0] === 'down' && args.includes('--volumes')),
            'the project was not taken down',
        );
        // The start, then the clean-up after it, each behind its own spinner.
        assert.deepEqual(h.spun.slice(-3), [
            'Pulling images, starting the services and waiting for them to be healthy',
            "Reading the services' logs",
            'Removing what the installation created',
        ]);
    });

    test('a service that never becomes healthy is removed the same way', async () => {
        up = () => failed(1, 'container ghost-local-x-ghost-1 is unhealthy');
        const result = await install('--local');
        assert.equal(result.code, 1);
        assert.match(result.stderr, /did not start and become healthy[\s\S]*is unhealthy/);
        assert.deepEqual(siteFiles(), []);
    });
});

describe('the pieces', () => {
    test('a production identity comes from the domain, a local one from the directory and a random pair', () => {
        assert.equal(projectName('production', 'Example.COM', '/x'), 'ghost-example-com');
        assert.equal(
            projectName('production', 'blog.my-site.co.uk', '/x'),
            'ghost-blog-my-site-co-uk',
        );
        const first = () => 'amazing-kitten';
        assert.equal(
            projectName('local', '', '/home/me/My Site', new Set(), first),
            'ghost-local-my-site-amazing-kitten',
        );
        assert.equal(
            projectName('local', '', '/home/me/---', new Set(), first),
            'ghost-local-site-amazing-kitten',
        );
        assert.equal(
            projectName('local', '', `/home/me/${'long-'.repeat(10)}`, new Set(), first),
            'ghost-local-long-long-long-long-long-amazing-kitten',
        );
        // Two directories of one name are two projects.
        assert.match(projectName('local', '', '/a/blog'), /^ghost-local-blog-[a-z]+-[a-z]+$/);
        assert.notEqual(projectName('local', '', '/a/blog'), projectName('local', '', '/b/blog'));
        assert.equal(slug('  A__b--C  '), 'a-b-c');
    });

    test('a local identity is never one the daemon already has', () => {
        const names = ['amazing-kitten', 'amazing-puppy'];
        const counting = () => names.shift()!;
        assert.equal(
            projectName(
                'local',
                '',
                '/a/blog',
                new Set(['ghost-local-blog-amazing-kitten']),
                counting,
            ),
            'ghost-local-blog-amazing-puppy',
        );
        assert.throws(
            () =>
                projectName(
                    'local',
                    '',
                    '/a/blog',
                    new Set(['ghost-local-blog-amazing-kitten']),
                    () => 'amazing-kitten',
                ),
            /no free project name/,
        );
    });

    test('secrets are long, random and free of dotenv metacharacters', () => {
        const values = new Set(Array.from({ length: 20 }, secret));
        assert.equal(values.size, 20);
        for (const value of values) {
            assert.match(value, /^[0-9a-f]{48}$/);
        }
    });

    test('ports are chosen above the default, skipping taken ones', () => {
        assert.equal(choosePort(new Set()), 2368);
        assert.equal(choosePort(new Set([2368, 2369, 2371])), 2370);
    });

    test('a bare version selects the default variant; a tag is taken as given', () => {
        assert.equal(ghostTag(undefined), '6-next-alpine');
        assert.equal(ghostTag('6.3.1'), '6.3.1-next-alpine');
        assert.equal(ghostTag('v6'), '6-next-alpine');
        assert.equal(ghostTag('6-alpine'), '6-alpine');
    });
});
