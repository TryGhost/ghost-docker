// The shared Caddy, against the real daemon and a real Caddy: a site's own
// Caddy reached through it by the site's domain, which is its name on the
// shared network; the shared Caddy's forwarded headers passed on to Ghost; a
// certificate only for a name a site has; a taken domain refused; and a site
// taken down, which changes nothing in the shared Caddy.
//
// The shared Caddy here is its own stack (infra/), on a network of this run's
// rather than the real one. The site's Ghost is a stand-in that answers as a
// Ghost of its URL would: the real one is tests/e2e/shared-caddy.sh's.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { SHARED_GLOBAL, SHARED_GLOBAL_FILE, renderRoutes } from '../../src/caddy.ts';
import type { HttpsAnswer } from '../../src/clients.ts';
import { listContainers } from '../../src/docker/client.ts';
import { CliError } from '../../src/errors.ts';
import { PROJECT_LABEL } from '../../src/project.ts';
import { refuseTaken, SERVICE_LABEL, type SharedCaddy } from '../../src/shared.ts';
import { makeSite, named, realIo, type TestSite } from './site.ts';

const io = realIo();
const INGRESS = named('ingress');
const CADDY_IMAGE = /image: (caddy:\S+)/.exec(
    readFileSync(join(import.meta.dirname, '..', '..', '..', 'compose.yml'), 'utf8'),
)![1]!;

let infra: TestSite;
let delta: TestSite;
let shared: SharedCaddy;

/**
 * Delta's Ghost: Caddy answering every request as Ghost's site endpoint does,
 * and saying in Location which protocol it was told the visitor used.
 */
const STAND_IN = `services:
  ghost:
    image: ${CADDY_IMAGE}
    command: ["caddy", "respond", "--listen", ":2368", "--header", "Location: /{http.request.header.X-Forwarded-Proto}", "--body", '{"site":{"url":"https://delta.test/"}}']
    healthcheck:
      test: [CMD, wget, -q, -O, /dev/null, "http://127.0.0.1:2368/"]
      interval: 1s
      start_period: 0s
    ports: !reset []
`;

before(
    async () => {
        const created = await io.docker({
            method: 'POST',
            path: '/networks/create',
            body: { Name: INGRESS },
        });
        assert.equal(created.status, 201, created.body.toString());
        infra = makeSite(io, 'shared-caddy', {
            profiles: 'infra',
            infra: true,
            env: [['INGRESS_NETWORK', INGRESS]],
            override: 'services:\n  caddy:\n    ports: !reset []\n',
        });
        // Certificates from Caddy's own CA at once, rather than ACME's.
        writeFileSync(join(infra.dir, 'caddy', 'global', 'test.caddy'), 'local_certs\n');
        delta = makeSite(io, 'behind-delta', {
            profiles: 'shared-caddy',
            url: 'https://delta.test',
            env: [
                ['INGRESS_NETWORK', INGRESS],
                ['INGRESS_HOST', 'delta.test'],
            ],
            override: STAND_IN,
            // As install writes them for a site behind the shared Caddy.
            caddy: renderRoutes({
                project: named('behind-delta'),
                domain: 'delta.test',
                adminDomain: '',
                email: '',
                activitypub: false,
                shared: true,
            }),
        });
        writeFileSync(join(delta.dir, SHARED_GLOBAL_FILE), SHARED_GLOBAL);
        await Promise.all([infra.up('caddy'), delta.up('ghost', 'caddy-internal')]);
        const [container] = await listContainers(io.docker, {
            labels: [`${PROJECT_LABEL}=${infra.project}`, `${SERVICE_LABEL}=caddy`],
        });
        shared = {
            network: INGRESS,
            dir: infra.dir,
            project: infra.project,
            container: container!,
        };
    },
    { timeout: 1_200_000 },
);

after(async () => {
    for (const site of [delta, infra]) {
        await site?.down();
    }
    await io.docker({ method: 'DELETE', path: `/networks/${INGRESS}` }).catch(() => undefined);
});

/** `name` asked of the shared Caddy over TLS, from its network. */
const ask = (name: string, attempts = 30): Promise<HttpsAnswer> =>
    io.siteNetwork(
        [
            {
                ID: shared.container!.id,
                Service: 'caddy',
                State: 'running',
                Health: 'healthy',
                ExitCode: 0,
                Publishers: [],
            },
        ],
        ['caddy'],
        async (network) => {
            assert.equal(network.name, INGRESS);
            // Caddy obtains the certificate when the name is first asked for.
            for (let attempt = 1; ; attempt += 1) {
                try {
                    return await io.clients.https({
                        host: network.address('caddy')!.host,
                        port: 443,
                        servername: name,
                        path: '/ghost/api/admin/site/',
                    });
                } catch (error) {
                    if (attempt >= attempts) {
                        throw error;
                    }
                    await new Promise((resolve) => setTimeout(resolve, 1000));
                }
            }
        },
    );

test("the site's Ghost answers through the shared Caddy and its own, told the visitor used HTTPS", async () => {
    const answer = await ask('delta.test');
    assert.equal(answer.status, 200);
    assert.match(answer.body, /"url":"https:\/\/delta\.test\/"/);
    // The shared Caddy's X-Forwarded-Proto, passed on by the site's Caddy.
    assert.equal(answer.location, '/https');
});

test('a name no site has gets no certificate, and no error in the log', async () => {
    await assert.rejects(ask('nobody.test', 2));
    const logs = await io.docker({
        method: 'GET',
        path: `/containers/${shared.container!.id}/logs?stdout=1&stderr=1`,
    });
    assert.doesNotMatch(
        logs.body.toString(),
        /"level":"error"[^\n]*"logger":"http\.log\.error"[^\n]*nobody\.test/,
    );
});

test('a domain another site answers to is refused; a free one, or its own, is not', async () => {
    await assert.rejects(
        refuseTaken(io, shared, named('echo'), ['other.test', 'DELTA.test']),
        (error: unknown) =>
            error instanceof CliError &&
            /delta\.test is already served behind the shared Caddy/.test(error.message),
    );
    await refuseTaken(io, shared, named('echo'), ['echo.test']);
    await refuseTaken(io, shared, delta.project, ['delta.test']);
});

test('a site taken down frees its domain, with nothing done to the shared Caddy', async () => {
    assert.ok((await delta.down()).ok);
    await refuseTaken(io, shared, named('echo'), ['delta.test']);
    // Its certificate is still held; there is no site to pass the request to.
    const answer = await ask('delta.test', 1);
    assert.equal(answer.status, 502);
    assert.match(answer.body, /This site is not running/);
    // The same container, never restarted.
    const [container] = await listContainers(io.docker, {
        labels: [`${PROJECT_LABEL}=${infra.project}`, `${SERVICE_LABEL}=caddy`],
    });
    assert.equal(container!.id, shared.container!.id);
    assert.equal(container!.state, 'running');
});

test('a restarted shared Caddy still answers for a site that is down, by the certificate it holds', async () => {
    const restarted = await io.docker({
        method: 'POST',
        path: `/containers/${shared.container!.id}/restart`,
    });
    assert.equal(restarted.status, 204, restarted.body.toString());
    // No certificate is in memory now: the one in its storage is allowed.
    const answer = await ask('delta.test');
    assert.equal(answer.status, 502);
    assert.match(answer.body, /This site is not running/);
    await assert.rejects(ask('nobody.test', 2));
});
