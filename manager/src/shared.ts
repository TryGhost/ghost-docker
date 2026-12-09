// The shared Caddy: one Caddy for several production sites on a server, as
// Ghost-CLI ran several sites behind one nginx. Only one process can hold 80
// and 443, so it holds them, and the certificates; everything else, MySQL
// included, stays per site. It is a Compose project of its own
// (`install --infra`, infra/compose.yml), on a network the manager creates
// and no project owns. The network's labels say where its directory is.
//
// It names no site. Each site behind it keeps a Caddy of its own, with its
// routes in its own directory, serving plain HTTP on that network under the
// site's domains as aliases (`example.com.ghost.internal`), and the shared
// Caddy passes each request to the alias of the name asked for. So adding,
// changing or removing a site writes nothing in the shared Caddy's directory
// and reloads nothing. See docs/caddy.md.
import { CliError } from './errors.ts';
import {
    inspectContainer,
    inspectNetwork,
    listContainers,
    type ContainerFacts,
} from './docker/client.ts';
import type { Io } from './io.ts';
import { PROJECT_LABEL, WORKING_DIR_LABEL } from './project.ts';
import { INTERNAL_CADDY } from './site.ts';

/** The shared Caddy's network. One per daemon, as 80 and 443 are. */
export const INGRESS_NETWORK = 'ghost-ingress';
/**
 * What follows a site's domain in its Caddy's alias on that network. Nothing
 * under `.internal` resolves anywhere else, so the shared Caddy can only ever
 * pass a request to a site's Caddy.
 */
export const INGRESS_SUFFIX = '.ghost.internal';
/** The network's labels: the shared Caddy's directory and project. */
export const INFRA_DIR_LABEL = 'org.ghost.docker.infra.dir';
export const INFRA_PROJECT_LABEL = 'org.ghost.docker.infra.project';
/** The label Compose gives each container its service's name. */
export const SERVICE_LABEL = 'com.docker.compose.service';
/** The default project name of the shared Caddy. */
export const INFRA_PROJECT = 'ghost-infra';

export interface SharedCaddy {
    readonly network: string;
    /** The shared Caddy's directory on the host. */
    readonly dir: string;
    readonly project: string;
    /** Its Caddy container, running or not; null when it has none. */
    readonly container: ContainerFacts | null;
}

/** The shared Caddy on this daemon, or null when there is none. */
export async function findSharedCaddy(io: Io): Promise<SharedCaddy | null> {
    const network = await inspectNetwork(io.docker, INGRESS_NETWORK);
    if (network === null) {
        return null;
    }
    const project = network.labels[INFRA_PROJECT_LABEL] ?? '';
    const [container] =
        project === ''
            ? []
            : await listContainers(io.docker, {
                  all: true,
                  labels: [`${PROJECT_LABEL}=${project}`, `${SERVICE_LABEL}=caddy`],
              });
    return {
        network: network.name,
        dir: container?.labels[WORKING_DIR_LABEL] ?? network.labels[INFRA_DIR_LABEL] ?? '',
        project,
        container: container ?? null,
    };
}

/** How to name the shared Caddy to a person. */
export const describeShared = (shared: SharedCaddy): string =>
    `the shared Caddy${shared.dir ? ` in ${shared.dir}` : ''}`;

/** The health Docker reports in a container's status: `Up 2 minutes (healthy)`. */
export const healthOf = (status: string): string =>
    /\(healthy\)/.test(status)
        ? 'healthy'
        : /\(unhealthy\)/.test(status)
          ? 'unhealthy'
          : /\(health: starting\)/.test(status)
            ? 'starting'
            : '';

/**
 * A site can go behind the shared Caddy only while it serves: a network left
 * with no Caddy on it, or one that is stopped or not healthy, would serve
 * nothing, and the site's verification would fail after it had been written
 * or, in a restore, after its data had been replaced. Refused before anything
 * changes, wherever a site is about to join it.
 */
export function refuseNotServing(shared: SharedCaddy): void {
    const { container } = shared;
    if (container === null) {
        throw new CliError(
            `${describeShared(shared)} has no Caddy container: only its network, ${shared.network}, is left.\n` +
                '  Start it first, in its directory (docker compose up -d), or, if it is gone for good,\n' +
                `  remove the network: docker network rm ${shared.network}. Nothing has been changed.`,
        );
    }
    const health = healthOf(container.status);
    if (container.state !== 'running' || health !== 'healthy') {
        throw new CliError(
            `${describeShared(shared)} is not serving: its container ${container.name} is ${[container.state, health].filter(Boolean).join(', ')}.\n` +
                '  Start it first, in its directory (docker compose up -d), and see what it says with\n' +
                '  docker compose logs caddy. Nothing has been changed.',
        );
    }
}

/** Another site's Caddy answering to some of a site's domains on the shared network. */
export interface Holder {
    readonly domains: readonly string[];
    readonly project: string;
    /** Its directory on the host, when its container says. */
    readonly dir: string | undefined;
}

/**
 * The other site, if any, whose Caddy answers on the shared network to one of
 * `domains`. Docker attaches both and answers the name with either, so a
 * domain is one site's. Every site's Caddy counts, running or not; one taken
 * down with `docker compose down` holds no name until it is up.
 *
 * Asked before a site is written (refuseTaken) and again whenever it is
 * verified (verify.ts): a site brought back up may find its domain taken
 * while it was down. A site's own Caddy is told from others' by its project
 * name, so two installs started at once for one domain, which choose one
 * name, are not told apart (docs/caddy.md).
 */
export async function heldByAnother(
    io: Io,
    network: string,
    project: string,
    domains: readonly string[],
): Promise<Holder | null> {
    const wanted = new Map(
        domains
            .map((domain) => domain.toLowerCase())
            .map((domain) => [`${domain}${INGRESS_SUFFIX}`, domain]),
    );
    const others = (
        await listContainers(io.docker, {
            all: true,
            labels: [`${SERVICE_LABEL}=${INTERNAL_CADDY}`],
        })
    ).filter((container) => container.labels[PROJECT_LABEL] !== project);
    for (const container of others) {
        const detail = await inspectContainer(io.docker, container.id);
        const names =
            detail?.endpoints.find((endpoint) => endpoint.network === network)?.names ?? [];
        const taken = names
            .map((alias) => wanted.get(alias.toLowerCase()))
            .filter((domain) => domain !== undefined);
        if (taken.length > 0) {
            return {
                domains: [...new Set(taken)],
                project: container.labels[PROJECT_LABEL] ?? container.name,
                dir: container.labels[WORKING_DIR_LABEL],
            };
        }
    }
    return null;
}

/** How to say whose a domain is. */
export const describeHolder = ({ domains, project, dir }: Holder): string =>
    `${domains.join(' and ')} ${domains.length > 1 ? 'are' : 'is'} already served behind the shared Caddy, by the site ${project}` +
    `${dir ? `\n  in ${dir}` : ''}`;

/** Refuses a site whose domains another site holds, before anything is written. */
export async function refuseTaken(
    io: Io,
    shared: SharedCaddy,
    project: string,
    domains: readonly string[],
): Promise<void> {
    const holder = await heldByAnother(io, shared.network, project, domains);
    if (holder !== null) {
        throw new CliError(
            `${describeHolder(holder)}. Two sites cannot share a domain. Nothing has been changed.`,
        );
    }
}
