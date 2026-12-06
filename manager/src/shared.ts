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

/**
 * Refuses a site whose domains another site behind the shared Caddy already
 * answers to, before anything is written. Docker would attach both, and
 * answer the name with either. Every site's Caddy counts, running or not;
 * one taken down with `docker compose down` holds no name until it is up.
 */
export async function refuseTaken(
    io: Io,
    shared: SharedCaddy,
    project: string,
    domains: readonly string[],
): Promise<void> {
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
            detail?.endpoints.find((endpoint) => endpoint.network === shared.network)?.names ?? [];
        const taken = names
            .map((alias) => wanted.get(alias.toLowerCase()))
            .filter((domain) => domain !== undefined);
        if (taken.length > 0) {
            const where = container.labels[WORKING_DIR_LABEL];
            throw new CliError(
                `${taken.join(' and ')} ${taken.length > 1 ? 'are' : 'is'} already served behind the shared Caddy, by the site ${container.labels[PROJECT_LABEL] ?? container.name}` +
                    `${where ? `\n  in ${where}` : ''}. Two sites cannot share a domain. Nothing has been changed.`,
            );
        }
    }
}
