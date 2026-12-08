// The shared Caddy, against a scripted daemon and Compose: `install --infra`,
// a production install joining it, the refusals before anything is written,
// and `list`, `check` and `config validate` knowing about it. What the real
// Caddy does with a site behind it is test/integration/shared.test.ts, and
// several sites on one server tests/e2e/shared-caddy.sh.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { ServiceUnreachable } from '../src/clients.ts';
import * as env from '../src/env.ts';
import { infraStackDir, payloadFiles } from '../src/payload.ts';
import { layoutOf, readSettings, siteFacts, siteMode } from '../src/site.ts';
import { failed as failedChecks } from '../src/report.ts';
import { verifyIngress } from '../src/verify.ts';
import { failed, harness, ok, type Harness } from './helpers.ts';
import { CADDY, fakeShared, sharedApi, siteCaddy, type FakeShared } from './shared-caddy.ts';
import { imageApi, imageStack, rootContainer } from './site.ts';

let h: Harness;
let shared: FakeShared;
let compose: string[][];
let ps: () => string;
beforeEach(() => {
    h = harness();
    imageStack(h);
    shared = fakeShared();
    compose = [];
    ps = () => '';
    const images = imageApi();
    const caddy = sharedApi(shared, () => h.daemon.containers ?? []);
    h.daemon.api = (request) => images(request) ?? caddy(request);
    h.daemon.run = rootContainer;
    h.daemon.containers = [CADDY];
    h.daemon.composeRun = (args) => {
        compose.push(args);
        switch (args[0]) {
            case 'config':
                return ok(JSON.stringify({ services: { ghost: { environment: {} } } }));
            case 'ps':
                return ok(ps());
            default:
                return ok('');
        }
    };
});
afterEach(() => h.cleanup());

const settings = () => env.toRecord(readFileSync(join(h.dir, '.env'), 'utf8'));
const files = () =>
    readdirSync(h.dir)
        .filter((name) => name !== '.ghost-docker-probe')
        .sort();

describe('install --infra', () => {
    beforeEach(() => {
        shared.exists = false;
        h.daemon.containers = [];
    });

    test('sets up Caddy alone, on a network no project owns, labelled with where it is', async () => {
        ps = () =>
            JSON.stringify({ ID: 'c', Service: 'caddy', State: 'running', Health: 'healthy' });
        const result = await h.run('install', '--infra');
        assert.equal(result.code, 0, result.stderr);
        assert.deepEqual(shared.created, {
            'org.ghost.docker.managed': 'true',
            'org.ghost.docker.infra.dir': h.dir,
            'org.ghost.docker.infra.project': 'ghost-infra',
        });
        assert.deepEqual(
            {
                profiles: settings().COMPOSE_PROFILES,
                mode: settings().SITE_MODE,
                project: settings().COMPOSE_PROJECT_NAME,
                http: settings().HTTP_PORT,
                url: settings().URL,
            },
            {
                profiles: 'infra',
                mode: 'infra',
                project: 'ghost-infra',
                http: '80',
                url: undefined,
            },
        );
        // Caddy's files, and nothing of a site's: no Ghost or MySQL.
        assert.deepEqual(files(), [
            '.env',
            '.ghost-docker.json',
            'caddy',
            'compose.yml',
            'ghost-docker',
        ]);
        // Its own compose.yml and Caddyfile, which name no site.
        assert.match(readFileSync(join(h.dir, 'compose.yml'), 'utf8'), /profiles: \[infra\]/);
        assert.match(readFileSync(join(h.dir, 'caddy', 'Caddyfile'), 'utf8'), /on_demand/);
        const metadata = JSON.parse(readFileSync(join(h.dir, '.ghost-docker.json'), 'utf8'));
        assert.equal(metadata.mode, 'infra');
        assert.equal(metadata.ghost, null);
        assert.deepEqual(metadata.site, { project: 'ghost-infra', dir: h.dir });
        assert.ok(metadata.payload['caddy/Caddyfile'] && metadata.payload['ghost-docker']);
        assert.ok(!Object.keys(metadata.payload).some((file) => file.startsWith('mysql-init/')));
        assert.ok(!existsSync(join(h.dir, 'caddy', 'sites')), 'it holds no site\u2019s routes');
        assert.ok(compose.some((args) => args[0] === 'up'));
        assert.match(result.stdout, /The shared Caddy is installed/);
    });

    test('a server has one: a second is refused before anything is written', async () => {
        shared.exists = true;
        const result = await h.run('install', '--infra');
        assert.equal(result.code, 1);
        assert.match(result.stderr, /already has the shared Caddy in \/srv\/caddy/);
        assert.deepEqual(files(), []);
    });

    test('80 and 443 must be free', async () => {
        h.daemon.containers = [{ ...CADDY, Id: 'p', Names: ['/operators-proxy'], Labels: {} }];
        const result = await h.run('install', '--infra');
        assert.equal(result.code, 1);
        assert.match(
            result.stderr,
            /port 80 is already in use by the Docker container operators-proxy/,
        );
        assert.equal(shared.created, null);
    });

    test('it needs no port for Ghost, however many are taken', async () => {
        ps = () =>
            JSON.stringify({ ID: 'c', Service: 'caddy', State: 'running', Health: 'healthy' });
        h.daemon.containers = [
            {
                ...CADDY,
                Id: 'g',
                Names: ['/ghosts'],
                Labels: {},
                Ports: Array.from({ length: 200 }, (_, index) => ({
                    PrivatePort: 2368,
                    PublicPort: 2368 + index,
                    Type: 'tcp',
                })),
            },
        ];
        const result = await h.run('install', '--infra');
        assert.equal(result.code, 0, result.stderr);
    });

    test('an ACME account already in the directory is kept, and the install refused', async () => {
        const path = join(h.dir, 'caddy', 'global', 'acme.caddy');
        mkdirSync(join(h.dir, 'caddy', 'global'), { recursive: true });
        writeFileSync(path, 'email mine@example.com\n');
        const result = await h.run('install', '--infra', '--email', 'ops@example.com');
        assert.equal(result.code, 1);
        assert.match(result.stderr, /already has caddy\/global\/acme\.caddy/);
        assert.equal(readFileSync(path, 'utf8'), 'email mine@example.com\n');
        assert.equal(shared.created, null);
    });

    test('it takes no site options', async () => {
        const result = await h.run(
            'install',
            '--infra',
            '--domain',
            'example.com',
            '--with',
            'activitypub',
        );
        assert.equal(result.code, 2);
        assert.match(
            result.stderr,
            /--infra sets up the shared Caddy alone, so it takes no --domain, --with/,
        );
    });

    test('--email is its ACME account, for every site behind it', async () => {
        const result = await h.run('install', '--infra', '--email', 'me@example.com', '--no-start');
        assert.equal(result.code, 0, result.stderr);
        assert.match(
            readFileSync(join(h.dir, 'caddy', 'global', 'acme.caddy'), 'utf8'),
            /^email me@example\.com$/m,
        );
    });

    test('it is Caddy, so it takes no --no-caddy', async () => {
        const result = await h.run('install', '--infra', '--no-caddy');
        assert.equal(result.code, 2);
        assert.match(result.stderr, /so it takes no --no-caddy/);
    });

    test('a failed start removes the network with everything else', async () => {
        h.daemon.composeRun = (args) =>
            args[0] === 'up' ? failed(1, 'Bind for 0.0.0.0:80 failed') : ok('');
        const result = await h.run('install', '--infra');
        assert.equal(result.code, 1);
        assert.equal(shared.exists, false);
        assert.deepEqual(files(), []);
    });

    test('a daemon that stops answering as it fails still has the rest removed', async () => {
        const api = h.daemon.api!;
        let down = false;
        h.daemon.composeRun = (args) => {
            compose.push(args);
            if (args[0] === 'up') {
                down = true;
                return failed(1, 'Cannot connect to the Docker daemon');
            }
            return ok('');
        };
        // Whose the project's containers are can no longer be asked.
        h.daemon.api = (request) =>
            down && request.path === '/containers/json'
                ? { status: 500, body: Buffer.from('{"message":"daemon gone"}') }
                : api(request);
        const result = await h.run('install', '--infra');
        assert.equal(result.code, 1);
        assert.match(result.stderr, /left as they are: whose they are could not be asked/);
        assert.ok(!compose.some((args) => args[0] === 'down'));
        assert.equal(shared.exists, false);
        assert.deepEqual(files(), []);
    });

    test('a network another installation created meanwhile is not removed', async () => {
        shared.raced = true;
        const result = await h.run('install', '--infra');
        assert.equal(result.code, 1);
        assert.equal(shared.exists, true);
        assert.deepEqual(files(), []);
    });
});

describe('self-update of the shared Caddy', () => {
    const FIRST = `sha256:${'2'.repeat(64)}`;
    const SECOND = `sha256:${'3'.repeat(64)}`;
    /** A file of the shared Caddy's own stack that the next release changes. */
    const FILE = join('caddy', 'custom', 'README.md');
    let manager: string;
    let up: () => ReturnType<typeof ok>;
    const release = (version: string) =>
        writeFileSync(h.env.GD_VERSION_FILE!, JSON.stringify({ version, commit: 'c'.repeat(40) }));
    const metadata = () => JSON.parse(readFileSync(join(h.dir, '.ghost-docker.json'), 'utf8'));

    beforeEach(async () => {
        shared.exists = false;
        h.daemon.containers = [];
        h.env.GD_VERSION_FILE = `${h.env.GD_STACK_DIR!}-version.json`;
        manager = FIRST;
        const images = imageApi({ manager: () => manager });
        const caddy = sharedApi(shared, () => h.daemon.containers ?? []);
        h.daemon.api = (request) => images(request) ?? caddy(request);
        up = () => ok('');
        ps = () =>
            JSON.stringify({ ID: 'c', Service: 'caddy', State: 'running', Health: 'healthy' });
        h.daemon.composeRun = (args) => {
            compose.push(args);
            switch (args[0]) {
                case 'config':
                    return ok(JSON.stringify({ services: { caddy: {} } }));
                case 'ps':
                    return ok(ps());
                case 'up':
                    return up();
                default:
                    return ok('');
            }
        };
        release('v0.1.0-beta.1');
        h.env.GD_CHANNEL = 'beta';
        const installed = await h.run('install', '--infra');
        assert.equal(installed.code, 0, installed.stderr);
        compose.length = 0;
        // The next release: a new image, with a changed snippet.
        release('v0.1.0-beta.2');
        manager = SECOND;
        writeFileSync(join(infraStackDir(h.env), FILE), '# changed in beta.2\n');
    });

    test('moves its files and launcher to the release, and recreates Caddy, with no backup', async () => {
        const result = await h.run('self-update');
        assert.equal(result.code, 0, result.stderr);
        assert.equal(readFileSync(join(h.dir, FILE), 'utf8'), '# changed in beta.2\n');
        assert.match(
            readFileSync(join(h.dir, 'ghost-docker'), 'utf8'),
            new RegExp(`GD_PINNED_IMAGE="${SECOND}"`),
        );
        const after = metadata();
        assert.equal(after.mode, 'infra');
        assert.deepEqual(after.stack.previous, { version: 'v0.1.0-beta.1', image: FIRST });
        assert.equal(after.stack.version, 'v0.1.0-beta.2');
        assert.deepEqual(
            compose.map((args) => args[0]),
            ['pull', 'config', 'up', 'exec', 'ps'],
        );
        assert.deepEqual(
            compose.find((args) => args[0] === 'exec'),
            ['exec', '-T', 'caddy', 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile'],
        );
        assert.ok(!existsSync(join(h.dir, 'backups')));
        assert.ok(!existsSync(join(h.dir, '.ghost-docker-update')));
        assert.ok(!existsSync(join(h.dir, '.ghost-docker.lock')));
        assert.match(
            result.stdout,
            /Updated the shared Caddy from v0\.1\.0-beta\.1 to v0\.1\.0-beta\.2/,
        );
    });

    test('--check says what it would change, and changes nothing', async () => {
        const before = readFileSync(join(h.dir, FILE), 'utf8');
        const result = await h.run('self-update', '--check');
        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stdout, /An update is available\. Caddy restarts with it\./);
        assert.match(result.stdout, /caddy\/custom\/README\.md: replaced/);
        assert.equal(readFileSync(join(h.dir, FILE), 'utf8'), before);
        assert.deepEqual(compose, []);
    });

    test("an edited file is kept, with the release's beside it", async () => {
        writeFileSync(join(h.dir, FILE), '# mine\n');
        const result = await h.run('self-update');
        assert.equal(result.code, 0, result.stderr);
        assert.equal(readFileSync(join(h.dir, FILE), 'utf8'), '# mine\n');
        assert.equal(readFileSync(join(h.dir, `${FILE}.new`), 'utf8'), '# changed in beta.2\n');
    });

    test('a Caddy that does not become healthy is put back on the files it ran', async () => {
        const before = readFileSync(join(h.dir, FILE), 'utf8');
        let ups = 0;
        up = () => (ups++ === 0 ? failed(1, 'container caddy is unhealthy') : ok(''));
        const result = await h.run('self-update');
        assert.equal(result.code, 1);
        assert.match(result.stderr, /is back on v0\.1\.0-beta\.1, and running/);
        assert.equal(readFileSync(join(h.dir, FILE), 'utf8'), before);
        assert.match(
            readFileSync(join(h.dir, 'ghost-docker'), 'utf8'),
            new RegExp(`GD_PINNED_IMAGE="${FIRST}"`),
        );
        assert.equal(metadata().stack.version, 'v0.1.0-beta.1');
        assert.equal(compose.filter((args) => args[0] === 'up').length, 2);
        assert.ok(!existsSync(join(h.dir, '.ghost-docker-update')));
        assert.ok(!existsSync(join(h.dir, '.ghost-docker.lock')));
    });

    test('a configuration Caddy will not reload is put back, and the old one loaded again', async () => {
        const before = readFileSync(join(h.dir, FILE), 'utf8');
        let reloads = 0;
        h.daemon.composeRun = (args) => {
            compose.push(args);
            if (args[0] === 'exec') {
                return reloads++ === 0 ? failed(1, 'adapting config: unknown directive') : ok('');
            }
            if (args[0] === 'config') {
                return ok(JSON.stringify({ services: { caddy: {} } }));
            }
            return args[0] === 'ps' ? ok(ps()) : ok('');
        };
        const result = await h.run('self-update');
        assert.equal(result.code, 1);
        assert.match(result.stderr, /did not load its configuration[\s\S]*unknown directive/);
        assert.match(result.stderr, /is back on v0\.1\.0-beta\.1, and running/);
        assert.equal(readFileSync(join(h.dir, FILE), 'utf8'), before);
        assert.equal(reloads, 2);
    });

    test('images it cannot pull refuse the update before any file is written', async () => {
        const before = readFileSync(join(h.dir, FILE), 'utf8');
        h.daemon.composeRun = (args) => {
            compose.push(args);
            return args[0] === 'pull' ? failed(1, 'manifest unknown') : ok('');
        };
        const result = await h.run('self-update');
        assert.equal(result.code, 1);
        assert.match(result.stderr, /could not be pulled[\s\S]*Nothing has been changed/);
        assert.equal(readFileSync(join(h.dir, FILE), 'utf8'), before);
        assert.deepEqual(
            compose.map((args) => args[0]),
            ['pull'],
        );
        assert.equal(metadata().stack.version, 'v0.1.0-beta.1');
    });

    test('a release that does not validate is put back, with Caddy never restarted', async () => {
        const before = readFileSync(join(h.dir, FILE), 'utf8');
        h.daemon.composeRun = (args) => {
            compose.push(args);
            return args[0] === 'config' ? failed(1, 'services.caddy: invalid') : ok('');
        };
        const result = await h.run('self-update');
        assert.equal(result.code, 1);
        assert.match(result.stderr, /back on v0\.1\.0-beta\.1, which it never stopped running/);
        assert.equal(readFileSync(join(h.dir, FILE), 'utf8'), before);
        assert.deepEqual(
            compose.map((args) => args[0]),
            ['pull', 'config'],
        );
        assert.ok(!existsSync(join(h.dir, '.ghost-docker-update')));
    });

    test('a Caddy that will not start again either is left for the operator, with the files kept', async () => {
        up = () => failed(1, 'Bind for 0.0.0.0:443 failed');
        const result = await h.run('self-update');
        assert.equal(result.code, 1);
        assert.match(result.stderr, /Caddy did not start on them[\s\S]*may be unreachable/);
        assert.ok(existsSync(join(h.dir, '.ghost-docker-update', 'files')));
    });

    test('files it cannot put back are left for the operator, with Caddy not started on them', async () => {
        up = () => {
            // A kept file Node cannot copy back.
            const kept = join(h.dir, '.ghost-docker-update', 'files', 'compose.yml');
            rmSync(kept);
            execFileSync('mkfifo', [kept]);
            return failed(1, 'container caddy is unhealthy');
        };
        const result = await h.run('self-update');
        assert.equal(result.code, 1);
        assert.match(
            result.stderr,
            /files could not be put back[\s\S]*\.ghost-docker-update\/files/,
        );
        assert.equal(compose.filter((args) => args[0] === 'up').length, 1);
        assert.ok(existsSync(join(h.dir, '.ghost-docker-update')));
    });

    test('a project another directory owns is refused before anything is pulled', async () => {
        h.daemon.containers = [
            {
                ...CADDY,
                Labels: {
                    ...CADDY.Labels,
                    'com.docker.compose.project.working_dir': '/elsewhere',
                },
            },
        ];
        const result = await h.run('self-update');
        assert.equal(result.code, 1);
        assert.match(result.stderr, /\/elsewhere/);
        assert.deepEqual(compose, []);
        assert.equal(metadata().stack.version, 'v0.1.0-beta.1');
    });

    test('metadata changed while it was planned is refused under the lock', async () => {
        const path = join(h.dir, '.ghost-docker.json');
        manager = '';
        const images = imageApi({
            manager: () => {
                const changed = metadata();
                changed.stack.version = 'v0.1.0-beta.0';
                writeFileSync(path, JSON.stringify(changed));
                return SECOND;
            },
        });
        const caddy = sharedApi(shared, () => h.daemon.containers ?? []);
        h.daemon.api = (request) => images(request) ?? caddy(request);
        const result = await h.run('self-update');
        assert.equal(result.code, 1);
        assert.match(result.stderr, /changed while this update was being prepared/);
        assert.deepEqual(compose, []);
    });

    test('site commands still refuse it', async () => {
        for (const command of ['backup', 'update', 'check']) {
            const result = await h.run(command);
            assert.equal(result.code, 1, command);
            assert.match(result.stderr, /holds the shared Caddy, not a site/, command);
        }
    });
});

describe('a production install on a server with the shared Caddy', () => {
    test('joins it: its own Caddy behind the shared one, its routes in its own directory', async () => {
        const result = await h.run(
            'install',
            '--domain',
            'example.com',
            '--admin-domain',
            'admin.example.com',
            '--with',
            'activitypub',
            '--no-start',
        );
        assert.equal(result.code, 0, result.stderr);
        const values = settings();
        assert.equal(values.COMPOSE_PROFILES, 'shared-caddy,activitypub');
        assert.equal(values.SITE_MODE, 'production');
        // The names its Caddy answers to on the shared Caddy's network.
        assert.equal(values.INGRESS_HOST, 'example.com');
        assert.equal(values.INGRESS_ADMIN_HOST, 'admin.example.com');
        // 80 and 443 are the shared Caddy's.
        assert.equal(values.HTTP_PORT, undefined);
        const routes = readFileSync(join(h.dir, 'caddy', 'sites', 'site.caddy'), 'utf8');
        // Plain HTTP: the shared Caddy holds the certificates.
        assert.match(routes, /^http:\/\/example\.com, http:\/\/admin\.example\.com \{$/m);
        assert.doesNotMatch(routes, /^\s*tls /m);
        assert.match(routes, /reverse_proxy ghost-ghost-example-com:2368/);
        assert.match(routes, /ActivityPub activitypub-ghost-example-com:8080/);
        assert.match(routes, /docker compose exec caddy-internal caddy reload/);
        // Without this Ghost never sees https, and redirects for ever.
        assert.match(
            readFileSync(join(h.dir, 'caddy', 'global', 'shared-caddy.caddy'), 'utf8'),
            /trusted_proxies static private_ranges/,
        );
        const metadata = JSON.parse(readFileSync(join(h.dir, '.ghost-docker.json'), 'utf8'));
        assert.equal(metadata.mode, 'production');
        assert.ok(metadata.payload['caddy/Caddyfile']);
        assert.ok(!Object.keys(metadata.payload).some((file) => file.startsWith('infra/')));
        assert.match(result.stdout, /Ingress +the shared Caddy in \/srv\/caddy/);
    });

    test('a site without an admin domain has one name', async () => {
        const result = await h.run('install', '--domain', 'example.com', '--no-start');
        assert.equal(result.code, 0, result.stderr);
        assert.equal(settings().INGRESS_HOST, 'example.com');
        assert.equal(settings().INGRESS_ADMIN_HOST, undefined);
    });

    test('a domain another site behind it answers to is refused before anything is written', async () => {
        h.daemon.containers = [
            CADDY,
            siteCaddy('ghost-other-com', ['other.com', 'www.example.com']),
        ];
        const result = await h.run(
            'install',
            '--domain',
            'blog.example.com',
            '--admin-domain',
            'WWW.example.com',
            '--no-start',
        );
        assert.equal(result.code, 1);
        assert.match(
            result.stderr,
            /www\.example\.com is already served behind the shared Caddy, by the site ghost-other-com\n {2}in \/srv\/ghost-other-com/,
        );
        assert.deepEqual(files(), []);
    });

    test('a stopped site still holds its domains', async () => {
        h.daemon.containers = [CADDY, siteCaddy('ghost-other-com', ['example.com'], 'exited')];
        const result = await h.run('install', '--domain', 'example.com', '--no-start');
        assert.equal(result.code, 1);
        assert.match(result.stderr, /example\.com is already served behind the shared Caddy/);
        assert.deepEqual(files(), []);
    });

    // Two installations for one domain choose one project name, and Compose
    // takes containers by that name alone.
    describe('started while another directory installs the same domain', () => {
        const theirs = siteCaddy('ghost-example-com', ['example.com']);
        const during = (step: string, then: () => ReturnType<typeof ok> = () => ok('')) => {
            h.daemon.composeRun = (args) => {
                compose.push(args);
                if (args[0] === step) {
                    h.daemon.containers = [CADDY, theirs];
                    return then();
                }
                return ok(args[0] === 'config' ? '{"services":{"ghost":{"environment":{}}}}' : '');
            };
        };
        const calls = () => compose.map((args) => args[0]);

        test('the other’s containers, there by the time this one starts, are not started over', async () => {
            during('config');
            const result = await h.run('install', '--domain', 'example.com');
            assert.equal(result.code, 1);
            assert.match(
                result.stderr,
                /the Compose project ghost-example-com belongs to \/srv\/ghost-example-com/,
            );
            assert.ok(!calls().includes('up'), calls().join(' '));
            assert.ok(!calls().includes('down'), calls().join(' '));
            assert.deepEqual(files(), []);
        });

        test('nor taken down when this one fails after both started', async () => {
            during('up', () => failed(1, 'network ghost-example-com_ghost_network exists'));
            const result = await h.run('install', '--domain', 'example.com');
            assert.equal(result.code, 1);
            assert.ok(!calls().includes('down'), calls().join(' '));
            assert.match(
                result.stderr,
                /the project's containers, left as they are: the Compose project ghost-example-com belongs to \/srv\/ghost-example-com/,
            );
        });
    });

    for (const [what, container] of [
        ['stopped', { ...CADDY, State: 'exited', Status: 'Exited (0) 2 minutes ago' }],
        ['not healthy', { ...CADDY, Status: 'Up 2 minutes (unhealthy)' }],
    ] as const) {
        test(`a shared Caddy that is ${what} is refused before anything is written`, async () => {
            h.daemon.containers = [container];
            const result = await h.run('install', '--domain', 'example.com');
            assert.equal(result.code, 1);
            assert.match(result.stderr, /the shared Caddy in \/srv\/caddy is not serving/);
            assert.match(result.stderr, /Nothing has been changed/);
            assert.deepEqual(compose, []);
            assert.deepEqual(files(), []);
        });
    }

    test('a network left with no Caddy on it is refused before anything is written', async () => {
        h.daemon.containers = [];
        const result = await h.run('install', '--domain', 'example.com', '--no-start');
        assert.equal(result.code, 1);
        assert.match(result.stderr, /has no Caddy container: only its network, ghost-ingress/);
        assert.deepEqual(files(), []);
    });

    test('a file it would generate is the operator’s if it is there, and is kept', async () => {
        const path = join(h.dir, 'caddy', 'global', 'shared-caddy.caddy');
        mkdirSync(join(h.dir, 'caddy', 'global'), { recursive: true });
        writeFileSync(path, '# mine\n');
        const result = await h.run('install', '--domain', 'example.com', '--no-start');
        assert.equal(result.code, 1);
        assert.match(result.stderr, /already has caddy\/global\/shared-caddy\.caddy/);
        assert.equal(readFileSync(path, 'utf8'), '# mine\n');
    });

    test('--email is the shared Caddy’s to set', async () => {
        const result = await h.run(
            'install',
            '--domain',
            'example.com',
            '--email',
            'me@example.com',
            '--no-start',
        );
        assert.equal(result.code, 2);
        assert.match(
            result.stderr,
            /--email is the ACME account[\s\S]*the shared Caddy in \/srv\/caddy/,
        );
        assert.deepEqual(files(), []);
    });

    test('a local site never joins it', async () => {
        const result = await h.run('install', '--local', '--no-start');
        assert.equal(result.code, 0, result.stderr);
        assert.equal(settings().COMPOSE_PROFILES, 'local');
        assert.equal(settings().INGRESS_HOST, undefined);
    });

    test('a site behind your own proxy never joins it', async () => {
        const result = await h.run(
            'install',
            '--domain',
            'example.com',
            '--no-caddy',
            '--no-start',
        );
        assert.equal(result.code, 0, result.stderr);
        assert.equal(settings().COMPOSE_PROFILES, 'no-caddy');
        assert.equal(settings().INGRESS_HOST, undefined);
    });
});

describe('a server without one', () => {
    test('a production site gets a Caddy of its own on 80 and 443, as before', async () => {
        shared.exists = false;
        h.daemon.containers = [];
        const result = await h.run('install', '--domain', 'example.com', '--no-start');
        assert.equal(result.code, 0, result.stderr);
        assert.equal(settings().COMPOSE_PROFILES, 'production');
        assert.equal(settings().INGRESS_HOST, undefined);
        assert.equal(settings().HTTP_PORT, '80');
        const routes = readFileSync(join(h.dir, 'caddy', 'sites', 'site.caddy'), 'utf8');
        assert.match(routes, /^example\.com \{$/m);
        assert.ok(!existsSync(join(h.dir, 'caddy', 'global', 'shared-caddy.caddy')));
    });
});

/** A .env behind the shared Caddy, as install writes it. */
const sharedCaddyEnv = (project = 'ghost-example-com') =>
    writeFileSync(
        join(h.dir, '.env'),
        env.serializeAll([
            ['COMPOSE_PROFILES', 'shared-caddy'],
            ['SITE_MODE', 'production'],
            ['COMPOSE_PROJECT_NAME', project],
            ['PROJECT_DIR', h.dir],
            ['URL', 'https://example.com'],
            ['GHOST_VERSION', '6-next-alpine'],
            ['DATABASE_PASSWORD', 'a'],
            ['DATABASE_ROOT_PASSWORD', 'b'],
            ['INGRESS_HOST', 'example.com'],
        ]),
        { mode: 0o600 },
    );

describe('verification', () => {
    const answer = {
        status: 200,
        body: JSON.stringify({ site: { url: 'https://example.com/' } }),
        location: null,
        certificate: {
            issuer: "Let's Encrypt",
            covers: true,
            validTo: '2027-01-07T12:00:00.000Z',
            expired: false,
            untrusted: null,
        },
    };
    const running = (...services: string[]) =>
        services
            .map((Service) =>
                JSON.stringify({ ID: Service, Service, State: 'running', Health: 'healthy' }),
            )
            .join('\n');

    test('a site behind it is asked for through the shared Caddy, and its own Caddy is checked', async () => {
        sharedCaddyEnv();
        ps = () => running('ghost', 'caddy-internal');
        h.daemon.https = ({ host, servername }) => {
            assert.equal(host, 'caddy-ghost-example-com');
            assert.equal(servername, 'example.com');
            return answer;
        };
        const checks = await verifyIngress(h.io(), siteFacts(h.dir, readSettings(h.dir)!));
        const by = Object.fromEntries(checks.map((check) => [check.label, check]));
        assert.equal(by.caddy?.status, 'ok', by.caddy?.detail ?? '');
        assert.equal(by['shared caddy']?.status, 'ok');
        assert.equal(by.https?.status, 'ok', by.https?.detail ?? '');
        assert.match(
            by['published ports']!.detail,
            /the shared Caddy on 0\.0\.0\.0:80, 0\.0\.0\.0:443/,
        );
    });

    test('its own Caddy stopped, or a shared Caddy that is gone, are errors', async () => {
        sharedCaddyEnv();
        ps = () => running('ghost');
        h.daemon.https = () => answer;
        let checks = await verifyIngress(h.io(), siteFacts(h.dir, readSettings(h.dir)!));
        assert.equal(checks.find((check) => check.label === 'caddy')!.status, 'error');
        shared.exists = false;
        checks = await verifyIngress(h.io(), siteFacts(h.dir, readSettings(h.dir)!));
        const missing = checks.find((check) => check.label === 'shared caddy')!;
        assert.equal(missing.status, 'error');
        assert.match(missing.detail, /this server has none/);
    });

    test('a domain another site also answers to is an error, whenever it is found', async () => {
        sharedCaddyEnv();
        ps = () => running('ghost', 'caddy-internal');
        h.daemon.https = () => answer;
        h.daemon.containers = [CADDY, siteCaddy('ghost-other-com', ['example.com'])];
        const checks = await verifyIngress(h.io(), siteFacts(h.dir, readSettings(h.dir)!));
        const ingress = checks.find((check) => check.label === 'ingress')!;
        assert.equal(ingress.status, 'error');
        assert.match(
            ingress.detail,
            /example\.com is already served behind the shared Caddy, by the site ghost-other-com/,
        );
        // The site's own Caddy is not another's.
        h.daemon.containers = [
            CADDY,
            siteCaddy('ghost-example-com', ['example.com'], 'running', h.dir),
        ];
        const own = await verifyIngress(h.io(), siteFacts(h.dir, readSettings(h.dir)!));
        assert.equal(
            own.find((check) => check.label === 'ingress'),
            undefined,
        );
        // One of the same project made in another directory is: two
        // installations for one domain choose one project name.
        h.daemon.containers = [CADDY, siteCaddy('ghost-example-com', ['example.com'])];
        const twin = await verifyIngress(h.io(), siteFacts(h.dir, readSettings(h.dir)!));
        assert.equal(twin.find((check) => check.label === 'ingress')?.status, 'error');
    });
    test('a handshake still waiting for the certificate is pending, not a failure', async () => {
        sharedCaddyEnv();
        ps = () => running('ghost', 'caddy-internal');
        const timedOut = (reached: 'connect' | 'tls' | 'http') =>
            new ServiceUnreachable('timeout', 'no answer within 10 s', { reached });
        const https = async (reached: 'connect' | 'tls' | 'http') => {
            h.daemon.https = () => timedOut(reached);
            const checks = await verifyIngress(h.io(), siteFacts(h.dir, readSettings(h.dir)!));
            return { checks, https: checks.find((check) => check.label === 'https')! };
        };
        // The shared Caddy obtains the certificate during the handshake.
        const waiting = await https('tls');
        assert.equal(waiting.https.status, 'note');
        assert.match(
            waiting.https.detail,
            /^pending: the shared Caddy is still obtaining a certificate for example\.com/,
        );
        assert.equal(failedChecks(waiting.checks), false);
        // Nothing listening, or a session and then silence, is not that.
        assert.equal((await https('connect')).https.status, 'error');
        assert.equal((await https('http')).https.status, 'error');
    });

    test('a name its override adds is asked about too, as Docker has it', async () => {
        sharedCaddyEnv();
        ps = () =>
            ['ghost', 'caddy-internal']
                .map((Service) =>
                    JSON.stringify({
                        ID: Service === 'ghost' ? 'ghost' : 'caddy-of-ghost-example-com',
                        Service,
                        State: 'running',
                        Health: 'healthy',
                    }),
                )
                .join('\n');
        h.daemon.https = () => answer;
        h.daemon.containers = [
            CADDY,
            siteCaddy('ghost-example-com', ['example.com', 'www.example.com'], 'running', h.dir),
            siteCaddy('ghost-other-com', ['www.example.com']),
        ];
        const checks = await verifyIngress(h.io(), siteFacts(h.dir, readSettings(h.dir)!));
        const ingress = checks.find((check) => check.label === 'ingress')!;
        assert.equal(ingress?.status, 'error');
        assert.match(ingress.detail, /www\.example\.com is already served/);
    });
});

describe('list', () => {
    test('shows the shared Caddy and the sites behind it', async () => {
        h.daemon.containers = [
            CADDY,
            {
                Id: 'm',
                Names: ['/ghost-example-com-ghost-1'],
                Labels: {
                    'org.ghost.docker.managed': 'true',
                    'org.ghost.docker.mode': 'production',
                    'com.docker.compose.project': 'ghost-example-com',
                },
                Ports: [],
            },
            siteCaddy('ghost-example-com', ['example.com']),
            {
                Id: 's',
                Names: ['/ghost-solo-com-ghost-1'],
                Labels: {
                    'org.ghost.docker.managed': 'true',
                    'org.ghost.docker.mode': 'production',
                    'com.docker.compose.project': 'ghost-solo-com',
                },
                Ports: [],
            },
        ];
        h.daemon.composeRun = (args) =>
            args[0] === 'ls'
                ? ok(
                      JSON.stringify(
                          ['ghost-infra', 'ghost-example-com', 'ghost-solo-com'].map((name) => ({
                              Name: name,
                              Status: 'running(1)',
                              ConfigFiles: `/srv/${name}/compose.yml`,
                          })),
                      ),
                  )
                : undefined;
        const result = await h.run('list');
        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stdout, /^ghost-example-com +shared-caddy /m);
        assert.match(result.stdout, /^ghost-infra +infra /m);
        assert.match(result.stdout, /^ghost-solo-com +production /m);
        assert.match(result.stdout, /shared-caddy is a production site behind the shared Caddy/);
    });
});

describe('config validate', () => {
    test("the shared Caddy's .env needs no Ghost", async () => {
        writeFileSync(
            join(h.dir, '.env'),
            env.serializeAll([
                ['COMPOSE_PROFILES', 'infra'],
                ['SITE_MODE', 'infra'],
                ['COMPOSE_PROJECT_NAME', 'ghost-infra'],
                ['PROJECT_DIR', h.dir],
            ]),
            { mode: 0o600 },
        );
        const valid = await h.run('config', 'validate');
        assert.equal(valid.code, 0, valid.stdout + valid.stderr);
        assert.match(valid.stdout, /valid for the shared Caddy/);

        writeFileSync(
            join(h.dir, '.env'),
            env.serializeAll([
                ['COMPOSE_PROFILES', 'infra,activitypub'],
                ['SITE_MODE', 'infra'],
                ['COMPOSE_PROJECT_NAME', 'ghost-infra'],
            ]),
            { mode: 0o600 },
        );
        const invalid = await h.run('config', 'validate');
        assert.equal(invalid.code, 1);
        assert.match(invalid.stdout + invalid.stderr, /runs Caddy alone: remove activitypub/);
        assert.match(
            invalid.stdout + invalid.stderr,
            /PROJECT_DIR is required for the shared Caddy/,
        );
    });

    test('a site behind it is a production site, named on the shared network by its URLs', async () => {
        sharedCaddyEnv();
        const valid = await h.run('config', 'validate');
        assert.equal(valid.code, 0, valid.stdout + valid.stderr);
        assert.match(valid.stdout, /valid for a production site/);

        const values = settings();
        const write = (changed: Record<string, string>) =>
            writeFileSync(join(h.dir, '.env'), env.serializeAll(Object.entries(changed)), {
                mode: 0o600,
            });
        // The URL moved, and the name did not.
        write({ ...values, URL: 'https://moved.example.com' });
        const moved = await h.run('config', 'validate');
        assert.equal(moved.code, 1);
        assert.match(
            moved.stdout + moved.stderr,
            /INGRESS_HOST must be moved\.example\.com, the host of URL[\s\S]*got example\.com/,
        );
        // An admin domain needs its name too.
        write({ ...values, ADMIN_URL: 'https://admin.example.com' });
        const admin = await h.run('config', 'validate');
        assert.equal(admin.code, 1);
        assert.match(
            admin.stdout + admin.stderr,
            /INGRESS_ADMIN_HOST must be admin\.example\.com, the host of ADMIN_URL/,
        );
        write({
            ...values,
            ADMIN_URL: 'https://admin.example.com',
            INGRESS_ADMIN_HOST: 'admin.example.com',
        });
        const both = await h.run('config', 'validate');
        assert.equal(both.code, 0, both.stdout + both.stderr);
    });
});

describe('the pieces', () => {
    test('shared-caddy selects production; infra selects no site mode', () => {
        assert.equal(siteMode('shared-caddy,activitypub'), 'production');
        assert.equal(siteMode('shared-caddy,production'), null);
        assert.equal(siteMode('infra'), null);
        assert.equal(layoutOf('shared-caddy,analytics'), 'shared-caddy');
        assert.equal(layoutOf('infra'), 'infra');
        assert.equal(layoutOf('production'), 'production');
        assert.equal(layoutOf('local,mailpit'), 'local');
    });

    test("each layout's stack files", () => {
        const stack = h.env.GD_STACK_DIR!;
        const tops = (layout: Parameters<typeof payloadFiles>[1]) => [
            ...new Set(payloadFiles(stack, layout).map((file) => file.split('/')[0])),
        ];
        // A site's own Caddy stays, behind the shared one; the shared Caddy's
        // stack is its own, and no part of a site's.
        assert.deepEqual(tops('shared-caddy'), tops('production'));
        assert.ok(tops('production').includes('caddy'));
        assert.ok(!tops('production').includes('infra'));
        assert.deepEqual(
            [
                ...new Set(
                    payloadFiles(infraStackDir(h.env), 'infra').map((file) => file.split('/')[0]),
                ),
            ],
            ['caddy', 'compose.yml'],
        );
    });
});
