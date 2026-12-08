// Health checks establish readiness; an HTTPS request through Caddy must also
// identify this Ghost site by its canonical URL. Behind the operator's own
// proxy there is no Caddy to ask, and the host's proxy cannot be reached from
// here, so only Ghost's health is verified. Probe the site network, since
// manager loopback is not host loopback. See docs/architecture.md#verification-and-service-access.
import { ServiceUnreachable, type HttpsAnswer } from './clients.ts';
import { composePs, type ServiceState } from './compose.ts';
import { inspectContainer } from './docker/client.ts';
import type { Io } from './io.ts';
import { NetworkUnavailable, type SiteNetwork } from './network.ts';
import { CliError } from './errors.ts';
import { failed, heading, printChecks, type Check } from './report.ts';
import {
    describeHolder,
    findSharedCaddy,
    healthOf,
    heldByAnother,
    ingressDomains,
    INGRESS_NETWORK,
} from './shared.ts';
import {
    hasProfile,
    caddyServiceOf,
    NO_CADDY_PROFILE,
    SHARED_CADDY_PROFILE,
    readSettings,
    siteFacts,
    type SiteFacts,
    INTERNAL_CADDY,
} from './site.ts';

const describeState = (state: ServiceState | undefined): string =>
    state ? [state.State, state.Health].filter(Boolean).join(', ') : 'no container';

/** A service by its own health check; `what` says what that check proves. */
const healthy = (label: string, state: ServiceState | undefined, what: string): Check =>
    state?.Health === 'healthy'
        ? ok(label, `healthy: ${what}`)
        : error(label, `not healthy (${describeState(state)})`);

/** Ghost's Admin API site endpoint, which answers without signing in. */
const SITE_PATH = '/ghost/api/admin/site/';

/**
 * A site URL as Ghost reports it: its origin and path, the path ending in a
 * slash. Null when it is not a URL.
 */
function canonical(url: string): string | null {
    try {
        const parsed = new URL(url);
        const path = parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`;
        return `${parsed.origin}${path}`;
    } catch {
        return null;
    }
}

/** What answered SITE_PATH. */
type Answered =
    /** This site's Ghost, by the URL it reports. */
    | { kind: 'site'; url: string }
    /** Ghost sending its Admin API to the site's admin domain. */
    | { kind: 'redirect' }
    /** A Ghost that reports another site's URL: a route to the wrong upstream. */
    | { kind: 'other'; url: string }
    | { kind: 'not ghost' };

/**
 * Who answered SITE_PATH: Ghost answers it with its site, whose URL is the
 * canonical one, by whichever name it was reached. A site with an admin
 * domain of its own serves its Admin API only there, and Ghost answers the
 * path on the site's domain with a redirect to it, which no route of Caddy's
 * would make; the admin domain's own answer is then the one that names the site.
 */
function ghostAnswered(
    answer: HttpsAnswer,
    expected: string,
    adminElsewhere: string | null,
): Answered {
    if (adminElsewhere !== null && answer.status >= 300 && answer.status < 400) {
        return (answer.location ?? '').startsWith(`https://${adminElsewhere}${SITE_PATH}`)
            ? { kind: 'redirect' }
            : { kind: 'not ghost' };
    }
    if (answer.status !== 200) {
        return { kind: 'not ghost' };
    }
    let url: unknown;
    try {
        url = (JSON.parse(answer.body) as { site?: { url?: unknown } } | null)?.site?.url;
    } catch {
        return { kind: 'not ghost' };
    }
    if (typeof url !== 'string') {
        return { kind: 'not ghost' };
    }
    return canonical(url) === expected ? { kind: 'site', url } : { kind: 'other', url };
}

/** What answered instead of Ghost, in a few words. */
const instead = (answer: HttpsAnswer): string => {
    const start = answer.body.replace(/\s+/g, ' ').trim().slice(0, 80);
    return `HTTP ${answer.status}${start ? `: ${start}` : ''}`;
};

/**
 * One name through Caddy: Ghost's answer, over TLS with that name as SNI and
 * Host, and the certificate Caddy presented for it. Caddy obtains a
 * certificate in the background once the name's DNS reaches this host; until
 * then the handshake fails, and the route to Ghost cannot be tried.
 */
async function https(
    io: Io,
    network: SiteNetwork,
    label: string,
    name: string,
    expected: string,
    adminElsewhere: string | null,
    onDemand: boolean,
): Promise<Check> {
    const address = network.address('caddy');
    const pending = (reason: string): Check => ({
        status: 'note',
        label,
        detail:
            `pending: ${reason}, so Ghost could not be asked through it yet. Caddy obtains a certificate for ${name} once its DNS reaches this host;\n` +
            '`./ghost-docker check` reports the change, and `docker compose logs caddy` shows each attempt.',
    });
    if (address === null) {
        return error(label, `no running caddy container on the site network ${network.name}`);
    }
    let answer: HttpsAnswer;
    try {
        answer = await io.clients.https({
            host: address.host,
            port: 443,
            servername: name,
            path: SITE_PATH,
        });
    } catch (failure) {
        // Something answered and would not set up a session: Caddy has no
        // certificate to offer for the name.
        if (failure instanceof ServiceUnreachable && failure.stage === 'tls') {
            return pending(`Caddy has no certificate for ${name} yet (the TLS handshake fails)`);
        }
        // The shared Caddy obtains a certificate during the first handshake
        // for a name, which waits for it: longer than this asks for, when
        // the CA is slow or the name's DNS is not here yet. A timeout
        // anywhere else is something not answering.
        if (
            onDemand &&
            failure instanceof ServiceUnreachable &&
            failure.stage === 'timeout' &&
            failure.reached === 'tls'
        ) {
            return pending(
                `the shared Caddy is still obtaining a certificate for ${name} (the TLS handshake did not finish in time)`,
            );
        }
        return error(
            label,
            `Caddy did not answer for ${name} on ${address.name}:443 on the site network: ${message(failure)}`,
        );
    }
    const { certificate } = answer;
    if (!certificate.covers) {
        return pending(
            `Caddy presents a certificate from ${certificate.issuer} that does not name ${name}`,
        );
    }
    if (certificate.expired) {
        return error(
            label,
            `Caddy presents a certificate for ${name} from ${certificate.issuer} that is out of date (valid until ${certificate.validTo}); docker compose logs caddy says why it was not renewed`,
        );
    }
    const answered = ghostAnswered(answer, expected, adminElsewhere);
    if (answered.kind === 'not ghost') {
        return error(
            label,
            `Caddy serves ${name}, but Ghost did not answer through it: ${SITE_PATH} gave ${instead(answer)}. Check the routes in caddy/sites/`,
        );
    }
    if (answered.kind === 'other') {
        return error(
            label,
            `Caddy serves ${name}, but another site's Ghost answered through it: it reports ${answered.url}, and this site is ${expected}.\n` +
                `Check that the routes in caddy/sites/ send ${name} to this site's Ghost`,
        );
    }
    const serving =
        (answered.kind === 'site'
            ? `serving: Ghost for ${expected} answers through Caddy at https://${name}`
            : `serving: Ghost answers through Caddy at https://${name} (sending its Admin API to ${adminElsewhere})`) +
        `, with a certificate from ${certificate.issuer} valid until ${certificate.validTo.slice(0, 10)}`;
    return certificate.untrusted === null
        ? ok(label, serving)
        : {
              status: 'warn',
              label,
              detail: `${serving}. Its issuer is not a CA browsers trust (${certificate.untrusted}), as a staging or internal CA is not`,
          };
}

/** Ports Docker says a service publishes. */
const publishedPorts = (services: readonly ServiceState[] | null, service: string): string =>
    [
        ...new Set(
            (services ?? [])
                .filter((entry) => entry.Service === service)
                .flatMap((entry) => entry.Publishers ?? [])
                .filter((publisher) => publisher.PublishedPort > 0)
                .map((publisher) => `${publisher.URL || '0.0.0.0'}:${publisher.PublishedPort}`),
        ),
    ].join(', ') || 'nothing';

const ok = (label: string, detail: string): Check => ({ status: 'ok', label, detail });
const error = (label: string, detail: string): Check => ({ status: 'error', label, detail });
const message = (failure: unknown): string =>
    failure instanceof Error ? failure.message : String(failure);

/** Everything that can be known about a site whose services are up. */
export async function verifyIngress(
    io: Io,
    site: SiteFacts,
    known?: readonly ServiceState[] | null,
): Promise<Check[]> {
    // Served by a Caddy: its own, or the shared one.
    const production = site.layout === 'production' || site.layout === SHARED_CADDY_PROFILE;
    const withMailpit = hasProfile(site.settings.get('COMPOSE_PROFILES') ?? '', 'mailpit');
    // `check` has the service states already.
    const services = known ?? (await composePs(io, site.dir));
    const state = (service: string) => services?.find((entry) => entry.Service === service);
    const checks: Check[] = [
        healthy('ghost', state('ghost'), 'its Admin API answers inside the container'),
    ];
    // Behind the shared Caddy, the site's own Caddy serves it, and the shared
    // one, in another project, is what the site is asked through.
    const shared =
        site.layout === SHARED_CADDY_PROFILE
            ? await sharedCaddyOf(io, site, state(INTERNAL_CADDY), checks)
            : null;
    const caddy = shared === null ? state('caddy') : shared.state;
    if (production) {
        checks.push(
            healthy(
                'caddy',
                state(caddyServiceOf(site.layout) ?? 'caddy'),
                'its admin API answers, with its configuration loaded',
            ),
        );
        if (shared !== null && caddy !== undefined) {
            checks.push(
                healthy(
                    'shared caddy',
                    caddy,
                    'its admin API answers, with its configuration loaded',
                ),
            );
        }
        // The domain, and the admin domain when it has one of its own.
        const adminElsewhere =
            site.adminDomain !== '' && site.adminDomain !== site.domain ? site.adminDomain : null;
        const names: [string, string, string | null][] = [['https', site.domain, adminElsewhere]];
        if (adminElsewhere !== null) {
            names.push(['admin https', adminElsewhere, null]);
        }
        // Whichever name Ghost is reached by, it reports the site's own URL.
        const url = site.settings.get('URL') ?? '';
        const expected = canonical(url);
        if (expected === null) {
            for (const [label] of names) {
                checks.push(
                    error(
                        label,
                        `URL in .env (${url || 'unset'}) is not a URL, so no answer can be told to be this site's`,
                    ),
                );
            }
        } else {
            try {
                checks.push(
                    ...(await io.siteNetwork(
                        caddy === undefined ? [] : [caddy],
                        ['caddy'],
                        async (network) => {
                            const answers: Check[] = [];
                            for (const [label, name, elsewhere] of names) {
                                answers.push(
                                    await https(
                                        io,
                                        network,
                                        label,
                                        name,
                                        expected,
                                        elsewhere,
                                        shared !== null,
                                    ),
                                );
                            }
                            return answers;
                        },
                    )),
                );
            } catch (failure) {
                if (!(failure instanceof NetworkUnavailable)) {
                    throw failure;
                }
                for (const [label] of names) {
                    checks.push(
                        error(label, `could not be asked on the site network: ${failure.message}`),
                    );
                }
            }
        }
    }
    if (site.layout === NO_CADDY_PROFILE) {
        checks.push({
            status: 'note',
            label: 'ingress',
            detail:
                `your own proxy, which the manager does not configure or check. It must serve\n` +
                `${site.settings.get('URL') || 'URL'} over HTTPS and pass it to 127.0.0.1:${site.settings.get('GHOST_PORT') || '2368'} with\n` +
                'X-Forwarded-Proto: https (docs/configuration.md#your-own-proxy)',
        });
    }
    if (withMailpit) {
        const alias = `mailpit-${site.settings.get('COMPOSE_PROJECT_NAME') || 'ghost'}`;
        checks.push(healthy('mailpit', state('mailpit'), `Ghost sends mail to ${alias}:1025`));
    }
    checks.push({
        status: 'note',
        label: 'published ports',
        detail:
            `Docker publishes Ghost on ${publishedPorts(services, 'ghost')}` +
            (production
                ? ` and ${shared === null ? 'Caddy' : 'the shared Caddy'} on ${publishedPorts(shared === null ? services : [shared.state].filter((each) => each !== undefined), 'caddy')}`
                : '') +
            (withMailpit ? `, and Mailpit's inbox on ${publishedPorts(services, 'mailpit')}` : '') +
            '; a container cannot reach the host, so open the URL to see them from there',
    });
    return checks;
}

/**
 * The shared Caddy a site is behind: its container as `ps` would report it.
 * A server with no shared Caddy is reported in `checks`.
 */
async function sharedCaddyOf(
    io: Io,
    site: SiteFacts,
    caddy: ServiceState | undefined,
    checks: Check[],
): Promise<{ state: ServiceState | undefined } | null> {
    const shared = await findSharedCaddy(io);
    if (shared === null) {
        checks.push(
            error(
                'shared caddy',
                `this site is behind the shared Caddy (${SHARED_CADDY_PROFILE} in COMPOSE_PROFILES), and this server has none: its network ${INGRESS_NETWORK} does not exist`,
            ),
        );
        return { state: undefined };
    }
    // Checked again now that this site's Caddy has joined: a site started at
    // the same time, or while this one was down, may hold the same names.
    // Its Caddy's names as Docker has them, which an override may add to.
    const own = caddy === undefined ? null : await inspectContainer(io.docker, caddy.ID);
    const held = own?.endpoints.find((endpoint) => endpoint.network === shared.network)?.names;
    const holder = await heldByAnother(
        io,
        shared.network,
        { project: site.settings.get('COMPOSE_PROJECT_NAME') ?? '', dir: site.dir },
        [...new Set([site.domain, site.adminDomain, ...ingressDomains(held ?? [])])].filter(
            Boolean,
        ),
    );
    if (holder !== null) {
        checks.push(
            error(
                'ingress',
                `${describeHolder(holder)}: requests for a shared domain reach either site. Take one of the two down`,
            ),
        );
    }
    const { container } = shared;
    if (container === null) {
        checks.push(
            error(
                'shared caddy',
                `it has no container: start it in ${shared.dir || 'its directory'}`,
            ),
        );
        return { state: undefined };
    }
    return {
        state: {
            ID: container.id,
            Service: 'caddy',
            State: container.state,
            Health: healthOf(container.status),
            ExitCode: 0,
            Publishers: container.publishedPorts.map((port) => ({
                URL: '',
                TargetPort: 0,
                PublishedPort: port,
                Protocol: 'tcp',
            })),
        },
    };
}

/** A site just started, verified and reported; a failure is a CliError. */
export async function verifySite(io: Io, dir: string): Promise<void> {
    heading(io, 'Verifying the site');
    const verified = await io.busy('Verifying the site', () =>
        verifyIngress(io, siteFacts(dir, readSettings(dir)!)),
    );
    printChecks(io, verified);
    if (failed(verified)) {
        throw new CliError('the site started, but it is not reachable through its own ingress');
    }
}
