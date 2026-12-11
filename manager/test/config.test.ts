// config validate, and config get|set.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { composeEnvironment } from '../src/compose.ts';
import { acquireLock } from '../src/lock.ts';
import { harness, type Harness } from './helpers.ts';
import { LOCAL, makeSite, PRODUCTION } from './site.ts';

let h: Harness;
beforeEach(() => {
    h = harness();
});
afterEach(() => h.cleanup());

const validate = async () => {
    const result = await h.run('config', 'validate');
    return { ...result, errors: result.stderr };
};

describe('.env', () => {
    test('a complete production site validates', async () => {
        makeSite(h, PRODUCTION);
        const result = await validate();
        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stdout, /valid for a production site/);
    });

    test('a local site may use http', async () => {
        makeSite(h, LOCAL);
        assert.equal((await validate()).code, 0);
    });

    test('exactly one site mode is required', async () => {
        for (const profiles of ['analytics', 'local,production', '']) {
            makeSite(h, { ...LOCAL, COMPOSE_PROFILES: profiles });
            const result = await validate();
            assert.equal(result.code, 1, profiles);
            assert.match(result.errors, /exactly one site mode/);
        }
    });

    test('unknown profiles are reported; the reserved one is not', async () => {
        makeSite(h, { ...LOCAL, COMPOSE_PROFILES: 'local,frobnicate,supervisor' });
        const result = await validate();
        assert.match(result.errors, /unknown profile\(s\) in COMPOSE_PROFILES: frobnicate \(/);
        assert.doesNotMatch(result.errors, /: supervisor/);
    });

    test('Mailpit is for local sites only', async () => {
        makeSite(h, { ...LOCAL, COMPOSE_PROFILES: 'local,mailpit' });
        assert.equal((await validate()).code, 0);
        makeSite(h, { ...PRODUCTION, COMPOSE_PROFILES: 'production,mailpit' });
        const result = await validate();
        assert.equal(result.code, 1);
        assert.match(result.errors, /selects mailpit, which is for local sites only/);
    });

    test('analytics and ActivityPub are for production sites only', async () => {
        makeSite(h, { ...PRODUCTION, COMPOSE_PROFILES: 'production,analytics,activitypub' });
        assert.doesNotMatch((await validate()).errors, /for production sites only/);
        makeSite(h, { ...LOCAL, COMPOSE_PROFILES: 'local,analytics,activitypub' });
        const result = await validate();
        assert.equal(result.code, 1);
        assert.match(result.errors, /selects analytics, which is for production sites only/);
        assert.match(result.errors, /selects activitypub, which is for production sites only/);
    });

    test('a site behind your own proxy is a production one, without what needs Caddy', async () => {
        makeSite(h, { ...PRODUCTION, COMPOSE_PROFILES: 'no-caddy,supervisor' });
        const result = await validate();
        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stdout, /valid for a production site/);
        makeSite(h, { ...PRODUCTION, COMPOSE_PROFILES: 'no-caddy,production' });
        assert.match(
            (await validate()).errors,
            /exactly one site mode \(local, production, no-caddy, shared-caddy\)/,
        );
        makeSite(h, { ...PRODUCTION, URL: 'http://example.com', COMPOSE_PROFILES: 'no-caddy' });
        assert.match((await validate()).errors, /URL must be https:\/\//);
        makeSite(h, { ...PRODUCTION, COMPOSE_PROFILES: 'no-caddy,analytics,activitypub,mailpit' });
        const refused = await validate();
        assert.equal(refused.code, 1);
        assert.match(refused.errors, /selects analytics, which needs Caddy's routes/);
        assert.match(refused.errors, /selects activitypub, which needs Caddy's routes/);
        assert.match(refused.errors, /selects mailpit, which is for local sites only/);
    });

    test('SITE_MODE must match COMPOSE_PROFILES', async () => {
        makeSite(h, { ...LOCAL, SITE_MODE: 'production' });
        assert.match((await validate()).errors, /SITE_MODE=production does not match .* \(local\)/);
    });

    test('required keys are by mode, and an empty one is reported as empty', async () => {
        makeSite(h, { ...PRODUCTION, URL: undefined });
        assert.match((await validate()).errors, /URL is required for mode production/);
        makeSite(h, { ...LOCAL, GHOST_VERSION: '' });
        assert.match((await validate()).errors, /GHOST_VERSION is empty/);
        // compose.yml passes it as a secret, which Compose cannot require.
        makeSite(h, { ...LOCAL, DATABASE_ROOT_PASSWORD: '' });
        assert.match((await validate()).errors, /DATABASE_ROOT_PASSWORD is empty/);
        makeSite(h, { ...LOCAL, COMPOSE_PROFILES: 'local,redis' });
        assert.match(
            (await validate()).errors,
            /REDIS_PASSWORD is required with the redis profile/,
        );
        makeSite(h, { ...LOCAL, COMPOSE_PROFILES: 'local,redis', REDIS_PASSWORD: 'x' });
        assert.equal((await validate()).code, 0);
    });

    test('a production URL is https, and its host is the domain', async () => {
        makeSite(h, { ...PRODUCTION, URL: 'http://example.com' });
        assert.match((await validate()).errors, /URL must be https:\/\/, with a domain/);
        makeSite(h, { ...PRODUCTION, ADMIN_URL: 'admin.example.com' });
        assert.match((await validate()).errors, /ADMIN_URL must be https:\/\/, with a domain/);
        makeSite(h, { ...PRODUCTION, URL: 'https://example.com/blog' });
        assert.equal((await validate()).code, 0);
    });

    test('an ActivityPub database that is never created is rejected', async () => {
        makeSite(h, { ...LOCAL, ACTIVITYPUB_DATABASE_NAME: 'fediverse' });
        assert.match(
            (await validate()).errors,
            /fediverse is not listed in DATABASE_EXTRA_DATABASES/,
        );
        // mysql-init splits on spaces as well as commas.
        makeSite(h, {
            ...LOCAL,
            ACTIVITYPUB_DATABASE_NAME: 'fediverse',
            DATABASE_EXTRA_DATABASES: 'activitypub, fediverse',
        });
        assert.equal((await validate()).code, 0);
    });

    test('a value Compose would interpolate is an error naming the key', async () => {
        makeSite(h, LOCAL);
        writeFileSync(
            join(h.dir, '.env'),
            `${readFileSync(join(h.dir, '.env'), 'utf8')}TINYBIRD_ADMIN_TOKEN="s3cr$t"\n`,
        );
        assert.match(
            (await validate()).errors,
            /TINYBIRD_ADMIN_TOKEN: the value is interpolated by Compose/,
        );
    });

    test('a file anyone can read is a warning, not an error', async () => {
        makeSite(h, LOCAL);
        chmodSync(join(h.dir, '.env'), 0o644);
        const result = await validate();
        assert.equal(result.code, 0);
        assert.match(result.errors, /warning .*mode is 0644; it holds credentials/);
    });

    test('Compose guards URL itself, so validation does not list it twice', async () => {
        makeSite(h, { ...LOCAL, URL: undefined });
        const result = await validate();
        assert.doesNotMatch(result.errors, /\.env +URL is required/);
    });
});

describe('ghost.env', () => {
    test('application settings are accepted', async () => {
        makeSite(h, LOCAL, { mail__transport: 'SMTP', mail__options__auth__pass: 'Pa$$w0rd!' });
        assert.equal((await validate()).code, 0);
    });

    for (const key of ['url', 'server__port', 'paths__contentPath', 'NODE_ENV']) {
        test(`the container-owned key ${key} is rejected, without either value`, async () => {
            makeSite(h, LOCAL, { [key]: 'mine' });
            const result = await validate();
            assert.equal(result.code, 1);
            assert.match(
                result.errors,
                new RegExp(
                    `${key} is set by the container, which takes precedence, so it is ignored in ghost.env`,
                ),
            );
            // The container's value is a secret for some keys; the operator's may be too.
            assert.doesNotMatch(result.errors, new RegExp(LOCAL.DATABASE_PASSWORD!));
            assert.doesNotMatch(result.errors, /mine/);
        });
    }

    test('a key the container reads from a file is rejected, in any case of its suffix', async () => {
        makeSite(h, LOCAL, { database__connection__password: 'mine' });
        const result = await validate();
        assert.equal(result.code, 1);
        assert.match(
            result.errors,
            /database__connection__password is set by the container, from a file \(database__connection__password_FILE\)/,
        );
        assert.doesNotMatch(result.errors, /mine/);
    });

    for (const key of [
        'COMPOSE_PROJECT_NAME',
        'DATABASE_ROOT_PASSWORD',
        'GHOST_PORT',
        'ADMIN_URL',
    ]) {
        test(`the operator setting ${key} is rejected`, async () => {
            makeSite(h, LOCAL, { [key]: 'x' });
            assert.match(
                (await validate()).errors,
                new RegExp(`${key} is an operator setting and belongs in .env`),
            );
        });
    }

    test('a key added to compose.yml is caught with no list to update', async () => {
        makeSite(h, LOCAL, { NEW_SETTING: 'x' });
        const compose = join(h.dir, 'compose.yml');
        writeFileSync(
            compose,
            readFileSync(compose, 'utf8').replace(
                '  ghost:\n',
                '  ghost:\n    x-new: ${NEW_SETTING:-}\n',
            ),
        );
        assert.match((await validate()).errors, /NEW_SETTING is an operator setting/);
    });

    test('when Compose cannot resolve the project, the check is skipped with a warning', async () => {
        makeSite(h, { ...LOCAL, DATABASE_PASSWORD: undefined }, { url: 'mine' });
        assert.match(
            (await validate()).errors,
            /could not be resolved, so container-owned keys were not checked/,
        );
    });

    test('ghost.env is optional', async () => {
        makeSite(h, LOCAL);
        assert.equal((await validate()).code, 0);
    });
});

describe('get, set and unset', () => {
    beforeEach(() => makeSite(h, LOCAL, { mail__from: 'old' }));

    test('set encodes the value, logs only the key, and get reads it back', async () => {
        const set = await h.run(
            'config',
            'set',
            'ghost.env',
            'mail__options__auth__pass',
            'Pa$$w0rd!',
        );
        assert.equal(set.code, 0, set.stderr);
        assert.match(set.stderr, /updated mail__options__auth__pass in ghost.env/);
        assert.doesNotMatch(set.stderr + set.stdout, /w0rd/);
        assert.match(
            readFileSync(join(h.dir, 'ghost.env'), 'utf8'),
            /mail__options__auth__pass="Pa\$\$\$\$w0rd!"/,
        );
        assert.equal(
            (await h.run('config', 'get', 'ghost.env', 'mail__options__auth__pass')).stdout,
            'Pa$$w0rd!\n',
        );
    });

    test('without a file, the key says which file it belongs in', async () => {
        await h.run('config', 'set', 'ADMIN_URL', 'https://admin.example.com');
        await h.run('config', 'set', 'mail__transport', 'SMTP');
        assert.match(
            readFileSync(join(h.dir, '.env'), 'utf8'),
            /ADMIN_URL="https:\/\/admin.example.com"/,
        );
        assert.match(readFileSync(join(h.dir, 'ghost.env'), 'utf8'), /mail__transport="SMTP"/);
        assert.equal((await h.run('config', 'get', 'GHOST_PORT')).stdout, '2368\n');
    });

    test('an existing file keeps a private mode; one others can read is made private', async () => {
        chmodSync(join(h.dir, 'ghost.env'), 0o640);
        await h.run('config', 'set', 'ghost.env', 'a', 'b');
        assert.equal(statSync(join(h.dir, 'ghost.env')).mode & 0o777, 0o640);
        chmodSync(join(h.dir, '.env'), 0o644);
        await h.run('config', 'set', '.env', 'GHOST_PORT', '2369');
        assert.equal(statSync(join(h.dir, '.env')).mode & 0o777, 0o600);
    });

    test('a value starting with a dash goes after --', async () => {
        const result = await h.run(
            'config',
            'set',
            'ghost.env',
            'key',
            '--',
            '-----BEGIN KEY-----\nabc',
        );
        assert.equal(result.code, 0, result.stderr);
        assert.equal(
            (await h.run('config', 'get', 'ghost.env', 'key')).stdout,
            '-----BEGIN KEY-----\nabc\n',
        );
    });

    test('a set while another operation holds the lock is refused, and changes nothing', async () => {
        const before = readFileSync(join(h.dir, 'ghost.env'), 'utf8');
        const lock = acquireLock(h.dir, 'backup', new Date('2026-10-09T10:00:00Z'));
        try {
            const result = await h.run('config', 'set', 'ghost.env', 'mail__transport', 'SMTP');
            assert.equal(result.code, 1);
            assert.match(result.stderr, /held by backup, started 2026-10-09T10:00:00Z/);
            assert.match(result.stderr, /Nothing has been changed/);
        } finally {
            lock.release();
        }
        assert.equal(readFileSync(join(h.dir, 'ghost.env'), 'utf8'), before);
    });

    test('the lock is released after a set, and after one that fails', async () => {
        assert.equal((await h.run('config', 'set', 'ghost.env', 'a', 'one')).code, 0);
        writeFileSync(join(h.dir, 'ghost.env'), 'PEM="-----BEGIN\n-----END"\n');
        const failed = await h.run('config', 'set', 'ghost.env', 'PEM', 'x');
        assert.equal(failed.code, 1);
        assert.match(failed.stderr, /spans several lines/);
        assert.equal((await h.run('config', 'set', 'ghost.env', 'b', 'two')).code, 0);
        assert.ok(!existsSync(join(h.dir, '.ghost-docker.lock')));
    });

    test('sets at the same time each keep their change, or are refused', async () => {
        const keys = ['mail__a', 'mail__b', 'mail__c', 'mail__d'];
        // Without a file, each first asks Compose where its key belongs, so
        // their reads and writes interleave.
        const results = await Promise.all(keys.map((key) => h.run('config', 'set', key, key)));
        const text = readFileSync(join(h.dir, 'ghost.env'), 'utf8');
        keys.forEach((key, index) => {
            const { code, stderr } = results[index]!;
            if (code === 0) {
                assert.match(text, new RegExp(`^${key}="${key}"$`, 'm'), `${key} was lost`);
            } else {
                assert.match(stderr, /another operation may be changing this site/);
            }
        });
    });

    test('only .env and ghost.env, and only valid keys', async () => {
        assert.equal((await h.run('config', 'set', 'compose.yml', 'A', 'b')).code, 2);
        assert.equal((await h.run('config', 'set', 'ghost.env', 'not-a-key', 'b')).code, 2);
        assert.equal((await h.run('config', 'get')).code, 2);
    });

    test('a moved site can read and set PROJECT_DIR, which other commands refuse to run without', async () => {
        writeFileSync(join(h.dir, '.env'), 'COMPOSE_PROFILES="local"\nPROJECT_DIR="/srv/old"\n');
        const refused = await h.run('config', 'validate');
        assert.equal(refused.code, 1);
        assert.match(refused.stderr, /\.env says PROJECT_DIR is \/srv\/old, but the site is at /);
        assert.equal((await h.run('config', 'get', 'PROJECT_DIR')).stdout, '/srv/old\n');
        const set = await h.run('config', 'set', '.env', 'PROJECT_DIR', h.dir);
        assert.equal(set.code, 0, set.stderr);
        assert.equal((await h.run('config', 'get', 'PROJECT_DIR')).stdout, `${h.dir}\n`);
        assert.doesNotMatch((await h.run('config', 'validate')).stderr, /PROJECT_DIR/);
    });

    test('outside a site, it says there is none', async () => {
        const result = await harness().run('config', 'get', 'A');
        assert.equal(result.code, 1);
        assert.match(result.stderr, /does not hold a site/);
    });
});

describe('the Compose files', () => {
    /** The -f files of the `docker compose config` that validation runs. */
    const validatedWith = async () => {
        const result = await h.run('config', 'validate');
        const call = h.calls.find((args) => args.includes('config') && args.includes('json'));
        return {
            result,
            files: call?.flatMap((arg, index) => (call[index - 1] === '-f' ? [arg] : [])),
        };
    };
    test(".env's COMPOSE_FILE is the -f list, relative to the site", async () => {
        // ghost.env is what makes validation ask Compose.
        makeSite(
            h,
            { ...LOCAL, COMPOSE_FILE: 'compose.yml:compose.ipv6.yml:/abs/extra.yml' },
            { mail__transport: 'SMTP' },
        );
        assert.deepEqual((await validatedWith()).files, [
            join(h.dir, 'compose.yml'),
            join(h.dir, 'compose.ipv6.yml'),
            '/abs/extra.yml',
        ]);
    });

    test("split on .env's COMPOSE_PATH_SEPARATOR when it sets one", async () => {
        makeSite(
            h,
            { ...LOCAL, COMPOSE_PATH_SEPARATOR: ',', COMPOSE_FILE: 'compose.yml,compose.ipv6.yml' },
            { mail__transport: 'SMTP' },
        );
        assert.deepEqual((await validatedWith()).files, [
            join(h.dir, 'compose.yml'),
            join(h.dir, 'compose.ipv6.yml'),
        ]);
    });

    test('without COMPOSE_FILE, compose.yml and the site’s compose.override.yml when it exists', async () => {
        makeSite(h, LOCAL, { mail__transport: 'SMTP' });
        writeFileSync(join(h.dir, 'compose.override.yml'), 'services: {}\n');
        assert.deepEqual((await validatedWith()).files, [
            join(h.dir, 'compose.yml'),
            join(h.dir, 'compose.override.yml'),
        ]);
    });

    test('a COMPOSE_FILE that does not start with compose.yml is refused', async () => {
        makeSite(
            h,
            { ...LOCAL, COMPOSE_FILE: 'compose.ipv6.yml:compose.yml' },
            {
                mail__transport: 'SMTP',
            },
        );
        const { result, files } = await validatedWith();
        assert.equal(result.code, 1);
        assert.equal(files, undefined);
        assert.match(
            result.stderr,
            /\.env's COMPOSE_FILE is compose\.ipv6\.yml:compose\.yml: it must start with compose\.yml/,
        );
    });

    test('a COMPOSE_FILE that leaves out the site’s compose.override.yml is warned about', async () => {
        makeSite(h, { ...LOCAL, COMPOSE_FILE: 'compose.yml:compose.ipv6.yml' });
        writeFileSync(join(h.dir, 'compose.override.yml'), 'services: {}\n');
        const result = await validate();
        assert.equal(result.code, 0, result.stderr);
        assert.match(
            result.stderr,
            /COMPOSE_FILE does not name compose\.override\.yml, so the site does not run it/,
        );
        writeFileSync(
            join(h.dir, '.env'),
            readFileSync(join(h.dir, '.env'), 'utf8').replace(
                'compose.yml:compose.ipv6.yml',
                'compose.yml:compose.override.yml:compose.ipv6.yml',
            ),
        );
        assert.doesNotMatch((await validate()).stderr, /does not name compose\.override\.yml/);
    });
});

test('Compose gets only what it needs of the manager’s environment, so .env is what it interpolates', () => {
    const environment = composeEnvironment(
        {
            env: {
                PATH: '/usr/bin',
                HOME: '/home/node',
                NODE_ENV: 'production',
                COMPOSE_FILE: 'other.yml',
                URL: 'http://elsewhere',
                GD_SITE_DIR: '/site',
            },
        },
        { COMPOSE_PROFILES: 'local' },
    );
    assert.deepEqual(environment, {
        PATH: '/usr/bin',
        HOME: '/home/node',
        COMPOSE_PROFILES: 'local',
    });
});
