// A shared Caddy as the daemon shows it, for tests of the sites behind it:
// its network, its container, and the Caddy of a site already behind it.
import assert from 'node:assert/strict';
import type { DockerRequest, DockerResponse } from '../src/docker/transport.ts';
import { json } from './helpers.ts';

export const INFRA_DIR = '/srv/caddy';

/** The shared Caddy's network as the daemon would show it. */
export interface FakeShared {
    exists: boolean;
    /** The labels the network was created with, when the manager created it. */
    created: Record<string, string> | null;
    /** Another installation creates the network first. */
    raced: boolean;
}

export const fakeShared = (): FakeShared => ({ exists: true, created: null, raced: false });

export const CADDY = {
    Id: 'shared-caddy',
    Names: ['/ghost-infra-caddy-1'],
    State: 'running',
    Status: 'Up 2 minutes (healthy)',
    Labels: {
        'org.ghost.docker.managed': 'true',
        'org.ghost.docker.mode': 'infra',
        'com.docker.compose.project': 'ghost-infra',
        'com.docker.compose.project.working_dir': INFRA_DIR,
        'com.docker.compose.service': 'caddy',
    },
    Ports: [
        { PrivatePort: 80, PublicPort: 80, Type: 'tcp' },
        { PrivatePort: 443, PublicPort: 443, Type: 'tcp' },
    ],
};

/** The Caddy of a site behind the shared one, answering to `domains` on its network. */
export const siteCaddy = (
    project: string,
    domains: readonly string[],
    state = 'running',
    dir = `/srv/${project}`,
) => ({
    Id: `caddy-of-${project}`,
    Names: [`/${project}-caddy-internal-1`],
    State: state,
    Status: state === 'running' ? 'Up 2 minutes (healthy)' : 'Exited (0) 2 minutes ago',
    Labels: {
        'org.ghost.docker.managed': 'true',
        'org.ghost.docker.mode': 'production',
        'com.docker.compose.project': project,
        'com.docker.compose.project.working_dir': dir,
        'com.docker.compose.service': 'caddy-internal',
    },
    Ports: [],
    NetworkSettings: {
        Networks: {
            [`${project}_ghost_network`]: { Aliases: ['caddy-internal'] },
            'ghost-ingress': {
                Aliases: ['caddy-internal', ...domains.map((domain) => `${domain}.ghost.internal`)],
            },
        },
    },
});

/**
 * The daemon's answers about the shared Caddy's network, and `docker inspect`
 * of a site's Caddy on it, which is where its names are.
 */
export function sharedApi(shared: FakeShared, containers: () => readonly unknown[] = () => []) {
    return (request: DockerRequest): DockerResponse | undefined => {
        const { method, path } = request;
        const inspected = /^\/containers\/(caddy-of-[^/]+)\/json$/.exec(path);
        if (inspected && method === 'GET') {
            const found = containers().find(
                (each) => (each as { Id?: string }).Id === inspected[1],
            ) as ReturnType<typeof siteCaddy> | undefined;
            return found === undefined
                ? json(404, { message: 'No such container' })
                : json(200, {
                      Id: found.Id,
                      Name: found.Names[0],
                      Config: { Labels: found.Labels },
                      NetworkSettings: found.NetworkSettings,
                  });
        }
        if (path === '/networks/ghost-ingress' && method === 'GET') {
            return shared.exists
                ? json(200, {
                      Id: 'ingress-id',
                      Name: 'ghost-ingress',
                      Labels: shared.created ?? {
                          'org.ghost.docker.infra.dir': INFRA_DIR,
                          'org.ghost.docker.infra.project': 'ghost-infra',
                      },
                  })
                : json(404, { message: 'network ghost-ingress not found' });
        }
        if (path === '/networks/create' && method === 'POST') {
            const body = request.body as { Name: string; Labels: Record<string, string> };
            assert.equal(body.Name, 'ghost-ingress');
            if (shared.raced) {
                shared.exists = true;
                return json(409, { message: 'network with name ghost-ingress already exists' });
            }
            shared.created = body.Labels;
            shared.exists = true;
            return json(201, { Id: 'ingress-id' });
        }
        if (path === '/networks/ghost-ingress' && method === 'DELETE') {
            shared.exists = false;
            shared.created = null;
            return { status: 204, body: Buffer.alloc(0) };
        }
        return undefined;
    };
}
