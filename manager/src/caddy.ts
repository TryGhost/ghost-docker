// A production site's Caddy routes, written once by `install` into
// caddy/sites/site.caddy and never rewritten, as Ghost-CLI never rewrote the
// nginx file it generated. The layout of caddy/ is docs/caddy.md.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from './fs.ts';
import { INTERNAL_CADDY } from './site.ts';

export const SITE_FILE = join('caddy', 'sites', 'site.caddy');
const HOSTED_ACTIVITYPUB = 'https://ap.ghost.org';

/** A hostname, as Caddy's site address and our own rules accept it. */
const HOSTNAME =
    /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
export const isHostname = (value: string): boolean => HOSTNAME.test(value);

/** Rendered into a Caddyfile, so it is held to what an address can contain. */
export const ACME_EMAIL = /^[^\s@{}"#;]+@[^\s@{}"#;]+\.[^\s@{}"#;]+$/;

export interface RouteOptions {
    readonly project: string;
    readonly domain: string;
    readonly adminDomain: string;
    /** The ACME account, rendered as `tls <email>`; empty for none. */
    readonly email: string;
    readonly activitypub: boolean;
    /**
     * Behind the shared Caddy (shared.ts), which holds the certificates: the
     * site's own Caddy serves these routes over plain HTTP.
     */
    readonly shared?: boolean;
}

/** The routes' template, with `{{name}}` placeholders. */
const TEMPLATE = new URL('../templates/site.caddy', import.meta.url);

/** Fill `{{name}}` placeholders; an unknown one is a bug, not an empty string. */
export function fill(template: string, values: Readonly<Record<string, string>>): string {
    return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
        const value = values[name];
        if (value === undefined) {
            throw new Error(`template placeholder {{${name}}} has no value`);
        }
        return value;
    });
}

/**
 * The routes for a production site, one block serving the site's domain and
 * its admin domain. Every snippet is imported with every argument it takes:
 * an omitted one only produces a Caddy warning, and ships a site that
 * misbehaves at runtime. Upstreams are the site's unique network aliases,
 * never bare service names. Without an email the `tls` line is left
 * commented out, as the place to add one.
 */
export function renderRoutes(site: RouteOptions): string {
    return fill(readFileSync(TEMPLATE, 'utf8'), {
        project: site.project,
        service: site.shared ? INTERNAL_CADDY : 'caddy',
        addresses: [site.domain, site.adminDomain]
            .filter(Boolean)
            .map((name) => (site.shared ? `http://${name}` : name))
            .join(', '),
        tls: site.shared
            ? "# Not here: the shared Caddy obtains this site's certificates."
            : site.email
              ? `tls ${site.email}`
              : '# tls you@example.com',
        activitypub: site.activitypub ? `activitypub-${site.project}:8080` : HOSTED_ACTIVITYPUB,
        adminDomain: site.adminDomain,
        // Ghost serves Admin on the admin domain, and no front page: "Cannot serve /".
        adminRoot: site.adminDomain
            ? `\n\t# The admin domain has Ghost Admin at /ghost/ and no front page: that goes\n` +
              `\t# to the site.\n` +
              `\t@adminRoot {\n\t\thost ${site.adminDomain}\n\t\tpath /\n\t}\n` +
              `\tredir @adminRoot https://${site.domain}/\n`
            : '',
    });
}

/**
 * Behind the shared Caddy, the site's own Caddy is told to trust it, so the
 * `X-Forwarded-Proto: https` it sends reaches Ghost, which otherwise redirects
 * to HTTPS for ever. Written once by `install`, beside the routes.
 */
export const SHARED_GLOBAL_FILE = join('caddy', 'global', 'shared-caddy.caddy');
export const SHARED_GLOBAL =
    '# Written by ./ghost-docker install for a site behind the shared Caddy, whose\n' +
    '# forwarded headers (X-Forwarded-Proto: https, the visitor\u2019s address) this\n' +
    '# site\u2019s Caddy passes on to Ghost. Without it Ghost redirects to HTTPS for ever.\n' +
    'servers {\n\ttrusted_proxies static private_ranges\n}\n';

/** Write the routes into the site. Returns the path written. */
export function writeRoutes(dir: string, site: RouteOptions): string {
    const path = join(dir, SITE_FILE);
    atomicWrite(path, renderRoutes(site), 0o644);
    if (site.shared) {
        atomicWrite(join(dir, SHARED_GLOBAL_FILE), SHARED_GLOBAL, 0o644);
    }
    return path;
}
