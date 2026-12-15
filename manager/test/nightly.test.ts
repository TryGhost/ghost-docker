// Ghost's nightly channel (docs/configuration.md#ghost-channel), against a
// scripted daemon and Compose: a site installed on one nightly build, then
// moved to a newer one. Nightly builds are tagged by their major (`6`,
// `6-YYYYMMDD`), and main's also by date and `latest`. Two can report the same
// version, so they are ordered by when they were built.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import * as env from '../src/env.ts';
import { discover } from '../src/supervisor/discovery.ts';
import type { Discovery } from '../src/supervisor/store.ts';
import { harness, ok, type Harness, type ProgramResult } from './helpers.ts';
import {
    imageApi,
    imageStack,
    INDEX,
    scriptSite,
    writeSiteData,
    type ScriptedSite,
} from './site.ts';

const TODAY = `sha256:${'5'.repeat(64)}`;
const YESTERDAY_BUILT = '2026-10-14T03:16:44Z';
const TODAY_BUILT = '2026-10-15T03:16:10Z';
/** When a discovery at TODAY_BUILT records a check as succeeded. */
const TODAY_BUILT_ISO = new Date(TODAY_BUILT).toISOString();

let h: Harness;
let site: ScriptedSite;
let ghost: Record<string, string>;
let digests: Record<string, string>;
let created: Record<string, string>;
let config: () => ProgramResult;

const readSite = (file: string) => readFileSync(join(h.dir, file), 'utf8');
const metadata = () => JSON.parse(readSite('.ghost-docker.json'));
const setting = (key: string) => env.get(readSite('.env'), key);
const update = (...args: string[]) => h.run('update', ...args);

beforeEach(async () => {
    h = harness();
    imageStack(h);
    h.env.GD_VERSION_FILE = join(h.dir, '..', 'gd-version.json');
    writeFileSync(h.env.GD_VERSION_FILE, JSON.stringify({ version: 'v0.1.0-beta.1', commit: '' }));
    h.env.GD_CHANNEL = 'beta';

    // Yesterday's build of main, Ghost 6, is `latest` when the site is installed.
    ghost = {};
    digests = {};
    created = {};
    for (const tag of ['latest', '20261014', '6', '6-20261014']) {
        ghost[tag] = '6.70.1-rc.0+d507bc2';
        created[tag] = YESTERDAY_BUILT;
    }
    h.daemon.api = imageApi({ ghost, digests, created, repository: 'ghost/nightly' });
    config = () => ok(JSON.stringify({ services: { ghost: { environment: {} } } }));
    site = scriptSite(h, () => config());

    const installed = await h.run('install', '--local', '--ghost-channel', 'nightly', '--no-start');
    assert.equal(installed.code, 0, installed.stderr);
    writeSiteData(h.dir);
    site.running.add('ghost').add('db');
    site.compose.length = 0;
});
afterEach(() => h.cleanup());

/**
 * Today's build is published, by default of main: the same version as
 * yesterday's, another commit and digest, tagged by its major and, for main's,
 * by date and `latest`.
 */
function publishToday(
    version = '6.70.1-rc.0+53d6a80',
    built = TODAY_BUILT,
    { main = true, digest = TODAY } = {},
) {
    const major = version.split('.')[0]!;
    const tags = [major, `${major}-20261015`, ...(main ? ['latest', '20261015'] : [])];
    for (const tag of tags) {
        ghost[tag] = version;
        digests[tag] = digest;
        created[tag] = built;
    }
}

const SEVEN = `sha256:${'7'.repeat(64)}`;
const SEVEN_TODAY = `sha256:${'8'.repeat(64)}`;

/** Ghost 7's builds, from its own branch while main is still Ghost 6: `7` and `7-YYYYMMDD`, never `latest`. */
function publishSeven() {
    for (const tag of ['7', '7-20261014']) {
        ghost[tag] = '7.0.0-alpha.0+1a2b3c4';
        digests[tag] = SEVEN;
        created[tag] = YESTERDAY_BUILT;
    }
}

/** A harness with the nightly images of this test, ready for its own install. */
function other(): Harness {
    const fresh = harness();
    imageStack(fresh);
    fresh.daemon.api = imageApi({ ghost, digests, created, repository: 'ghost/nightly' });
    scriptSite(fresh, () => config());
    return fresh;
}

const installNightly = (on: Harness, ...args: string[]) =>
    on.run('install', '--local', '--ghost-channel', 'nightly', ...args, '--no-start');

describe('installing on the nightly channel', () => {
    test("pins ghost/nightly's latest build by digest, and says it is for testing", async () => {
        assert.equal(setting('GHOST_IMAGE'), 'ghost/nightly');
        assert.equal(setting('GHOST_VERSION'), 'latest');
        assert.equal(setting('GHOST_IMAGE_REF'), `ghost/nightly@${INDEX}`);
        assert.deepEqual(metadata().ghost, {
            image: 'ghost/nightly',
            tag: 'latest',
            version: '6.70.1-rc.0+d507bc2',
            digest: INDEX,
        });
    });

    test('takes a build by its date, and refuses a version', async () => {
        const dated = other();
        try {
            const refused = await installNightly(dated, '--version', '6.70.1');
            assert.notEqual(refused.code, 0);
            assert.match(refused.stderr, /a major, such as 7, a build date/);
            const result = await installNightly(dated, '--version', '20261014');
            assert.equal(result.code, 0, result.stderr);
            assert.equal(
                env.get(readFileSync(join(dated.dir, '.env'), 'utf8'), 'GHOST_VERSION'),
                '20261014',
            );
        } finally {
            dated.cleanup();
        }
    });

    test("--version 7 puts the site on Ghost 7's builds, pinned by digest", async () => {
        publishSeven();
        const seven = other();
        try {
            const result = await installNightly(seven, '--version', '7');
            assert.equal(result.code, 0, result.stderr);
            assert.match(result.stdout, /Channel +nightly: builds of Ghost 7/);
            const settings = readFileSync(join(seven.dir, '.env'), 'utf8');
            assert.equal(env.get(settings, 'GHOST_VERSION'), '7');
            assert.equal(env.get(settings, 'GHOST_IMAGE_REF'), `ghost/nightly@${SEVEN}`);
        } finally {
            seven.cleanup();
        }
    });

    test("--version 7-YYYYMMDD takes one of Ghost 7's builds; a malformed tag is refused", async () => {
        publishSeven();
        const seven = other();
        try {
            for (const tag of ['7-2026121', '7-next-alpine', 'v7', '07']) {
                const refused = await installNightly(seven, '--version', tag);
                assert.notEqual(refused.code, 0, tag);
                assert.match(refused.stderr, /a nightly build is chosen by a major/, tag);
            }
            const result = await installNightly(seven, '--version', '7-20261014');
            assert.equal(result.code, 0, result.stderr);
            assert.equal(
                env.get(readFileSync(join(seven.dir, '.env'), 'utf8'), 'GHOST_IMAGE_REF'),
                `ghost/nightly@${SEVEN}`,
            );
        } finally {
            seven.cleanup();
        }
    });

    test('cannot be combined with an import', async () => {
        const other = harness();
        try {
            const result = await other.run(
                'install',
                '--local',
                '--ghost-channel',
                'nightly',
                '--import',
                '/nonexistent.tgz',
            );
            assert.equal(result.code, 2);
            assert.match(result.stderr, /--ghost-channel nightly cannot be combined with --import/);
        } finally {
            other.cleanup();
        }
    });
});

describe('updating a nightly site', () => {
    test('moves to a newer build of the same version, ordered by when it was built', async () => {
        publishToday();
        const result = await update();
        assert.equal(result.code, 0, result.stderr);
        assert.equal(setting('GHOST_IMAGE_REF'), `ghost/nightly@${TODAY}`);
        assert.equal(metadata().ghost.version, '6.70.1-rc.0+53d6a80');
        assert.equal(metadata().ghost.digest, TODAY);
    });

    test("orders against the site's build as the host holds it, once the registry has dropped it", async () => {
        publishToday();
        const pulls: string[] = [];
        const api = h.daemon.api;
        h.daemon.api = (request) => {
            if (request.method === 'POST' && request.path === '/images/create') {
                pulls.push(request.query?.tag ?? '');
                if (request.query?.tag === INDEX) {
                    return {
                        status: 404,
                        body: Buffer.from(JSON.stringify({ message: 'manifest unknown' })),
                    };
                }
            }
            return api?.(request);
        };
        const result = await update();
        assert.equal(result.code, 0, result.stderr);
        assert.equal(metadata().ghost.digest, TODAY);
        assert.ok(!pulls.includes(INDEX), `pulled ${pulls.join(', ')}`);
    });

    test('--check names the newer build and changes nothing', async () => {
        publishToday();
        const before = readSite('.env');
        const result = await update('--check');
        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stdout, /An update is available: Ghost 6\.70\.1-rc\.0\+53d6a80/);
        assert.equal(readSite('.env'), before);
    });

    test('refuses a build older than the one the site runs', async () => {
        publishToday('6.70.1-rc.0+0000000', '2026-10-13T03:00:00Z');
        const before = readSite('.env');
        const result = await update();
        assert.equal(result.code, 1);
        assert.match(result.stderr, /before the nightly build this site runs/);
        assert.equal(readSite('.env'), before);
    });

    test("follows the site's major: once latest is Ghost 7, it moves to Ghost 6's newest build", async () => {
        publishToday('6.70.2-rc.0+53d6a80', TODAY_BUILT, { main: false });
        publishToday('7.0.0-rc.0+abcdef0', TODAY_BUILT, { digest: SEVEN_TODAY });
        const result = await update();
        assert.equal(result.code, 0, result.stderr);
        assert.equal(metadata().ghost.digest, TODAY);
        assert.equal(metadata().ghost.tag, '6');
        assert.equal(metadata().ghost.version, '6.70.2-rc.0+53d6a80');
    });

    test('refuses another major, asked for by name', async () => {
        publishToday('7.0.0-rc.0+abcdef0');
        const result = await update('latest');
        assert.equal(result.code, 1);
        assert.match(result.stderr, /another major/);
        publishSeven();
        const seven = await update('7');
        assert.equal(seven.code, 1);
        assert.match(seven.stderr, /another major/);
    });

    test('takes a major, a build date or latest, never a version', async () => {
        publishToday();
        const refused = await update('6.70.1');
        assert.equal(refused.code, 2);
        assert.match(refused.stderr, /chosen by a major, such as 7, a build date/);
        const dated = await update('6-20261015');
        assert.equal(dated.code, 0, dated.stderr);
        assert.equal(metadata().ghost.digest, TODAY);
        assert.equal(metadata().ghost.tag, '6-20261015');
    });

    test("cannot update when the site's major is not published", async () => {
        for (const tag of ['6', '6-20261014']) {
            delete ghost[tag];
        }
        const before = readSite('.env');
        const result = await update();
        assert.equal(result.code, 1);
        assert.match(result.stderr, /ghost\/nightly:6 could not be pulled/);
        assert.equal(readSite('.env'), before);
    });

    test('with nothing newer, there is nothing to update', async () => {
        const result = await update();
        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stdout, /already runs Ghost 6\.70\.1-rc\.0\+d507bc2/);
    });
});

describe("the supervisor's discovery on a nightly site", () => {
    const found = (previous?: Discovery) =>
        discover({
            io: h.io(),
            metadata: metadata(),
            previous,
            now: new Date(TODAY_BUILT),
        });

    test('offers the newer build one-click, pinned to its digest', async () => {
        publishToday();
        const discovery = await found();
        assert.deepEqual(discovery.oneClick, [
            {
                component: 'ghost',
                fromVersion: '6.70.1-rc.0+d507bc2',
                toVersion: '6.70.1-rc.0+53d6a80',
                target: { image: 'ghost/nightly', tag: '6', digest: TODAY },
            },
        ]);
        assert.deepEqual(discovery.manual, []);
    });

    test("reports a failed check, keeping the last offer, when the site's build cannot be read", async () => {
        publishToday();
        const earlier = await found();
        assert.equal(earlier.oneClick.length, 1);
        // The site's build is neither on the host nor in the registry any more.
        const api = h.daemon.api;
        h.daemon.api = (request) =>
            request.path === `/images/ghost/nightly@${INDEX}/json` ||
            (request.path === '/images/create' && request.query?.tag === INDEX)
                ? { status: 404, body: Buffer.from(JSON.stringify({ message: 'no such image' })) }
                : api?.(request);
        const discovery = await found(earlier);
        assert.deepEqual(discovery.oneClick, earlier.oneClick);
        assert.equal(discovery.diagnostics[0]?.code, 'discovery-failed');
    });

    test('offers nothing when latest is the build the site runs, or older', async () => {
        assert.deepEqual((await found()).oneClick, []);
        publishToday('6.70.1-rc.0+0000000', '2026-10-13T03:00:00Z');
        assert.deepEqual((await found()).oneClick, []);
    });

    test('a site on Ghost 6 is offered a manual step when latest is Ghost 7, never one-click', async () => {
        publishToday('7.0.0-rc.0+abcdef0', TODAY_BUILT, { digest: SEVEN_TODAY });
        const discovery = await found();
        assert.deepEqual(discovery.oneClick, []);
        assert.equal(discovery.manual.length, 1);
        assert.equal(discovery.manual[0]?.toVersion, '7.0.0-rc.0+abcdef0');
        assert.match(discovery.manual[0]?.reason ?? '', /major upgrade/);
        assert.equal(discovery.succeededAt.ghost, TODAY_BUILT_ISO);
    });

    test('once latest is Ghost 7, a newer Ghost 6 build is still offered one-click, beside the manual step', async () => {
        publishToday('6.70.2-rc.0+53d6a80', TODAY_BUILT, { main: false });
        publishToday('7.0.0-rc.0+abcdef0', TODAY_BUILT, { digest: SEVEN_TODAY });
        const discovery = await found();
        assert.deepEqual(
            discovery.oneClick.map((offer) => offer.target),
            [{ image: 'ghost/nightly', tag: '6', digest: TODAY }],
        );
        assert.equal(discovery.manual[0]?.toVersion, '7.0.0-rc.0+abcdef0');
    });

    test('a site on Ghost 6 is offered nothing from Ghost 7 builds', async () => {
        publishSeven();
        const discovery = await found();
        assert.deepEqual(discovery.oneClick, []);
        assert.deepEqual(discovery.manual, []);
    });

    test("offers nothing, and no failure, when the site's major tag is not published", async () => {
        publishToday();
        for (const tag of ['6', '6-20261014', '6-20261015']) {
            delete ghost[tag];
        }
        const discovery = await found();
        assert.deepEqual(discovery.oneClick, []);
        assert.deepEqual(discovery.manual, []);
        assert.equal(discovery.succeededAt.ghost, TODAY_BUILT_ISO);
    });
});

describe("the supervisor's discovery on a Ghost 7 nightly site", () => {
    test('offers a newer build of Ghost 7 one-click, while latest is still Ghost 6', async () => {
        publishSeven();
        const seven = other();
        try {
            const installed = await installNightly(seven, '--version', '7');
            assert.equal(installed.code, 0, installed.stderr);
            const sevenMetadata = () =>
                JSON.parse(readFileSync(join(seven.dir, '.ghost-docker.json'), 'utf8'));
            const found = () =>
                discover({
                    io: seven.io(),
                    metadata: sevenMetadata(),
                    previous: undefined,
                    now: new Date(TODAY_BUILT),
                });

            assert.deepEqual((await found()).oneClick, []);
            publishToday('7.0.0-alpha.0+5d6e7f8', TODAY_BUILT, {
                main: false,
                digest: SEVEN_TODAY,
            });
            const discovery = await found();
            assert.deepEqual(discovery.oneClick, [
                {
                    component: 'ghost',
                    fromVersion: '7.0.0-alpha.0+1a2b3c4',
                    toVersion: '7.0.0-alpha.0+5d6e7f8',
                    target: { image: 'ghost/nightly', tag: '7', digest: SEVEN_TODAY },
                },
            ]);
            assert.deepEqual(discovery.manual, []);
        } finally {
            seven.cleanup();
        }
    });
});
