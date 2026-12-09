# Caddy routing

`./ghost-docker install --domain` writes this site's routes into
`caddy/sites/site.caddy`, once. From then on the file is yours, as the nginx
file Ghost-CLI generated was: the manager never rewrites it. That is so on a
server with [the shared Caddy](#the-shared-caddy) too: each site behind it
keeps its routes in its own directory.

## Layout

| Path | Tracked | Owner |
| --- | --- | --- |
| `caddy/Caddyfile` | yes | generic entry point, do not edit |
| `caddy/snippets/*` | yes | reusable route fragments, imported with arguments |
| `caddy/sites/site.caddy` | no | this site's routes: written by `install`, then yours |
| `caddy/custom/*.caddy` | no | yours: other sites on the same server |
| `caddy/global/*.caddy` | no | yours: global options |

The tracked `Caddyfile` imports the three directories:

```caddyfile
{
	import /etc/caddy/global/*.caddy
}

import /etc/caddy/sites/*.caddy
import /etc/caddy/custom/*.caddy
```

## Routes moved from the released main layout

A site moved from `main` keeps its own Caddyfile as `caddy/sites/site.caddy`
([install.md](install.md#moving-from-the-released-main-layout)). It imports
main's snippets, which take no arguments, from `caddy/sites/legacy-snippets/`,
and proxies to bare service names (`ghost:2368`), which resolve on the site's
own network. Both keep working. Moving to this layout's snippets and aliases,
as `install` writes them, is optional, and is needed before the site could
join a shared Caddy.

## Changing routes

Edit the file, then reload Caddy explicitly:

```bash
docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile
./ghost-docker check     # Caddy serves each domain, and HTTPS
```

A reload loads the new configuration whole or not at all: if it does not
load, Caddy says why and keeps serving the previous one. Production uses an
explicit reload; Caddy documents `--watch` as a local development feature.
An update (`self-update`, `update`) reloads Caddy once the services are up,
so it loads what the files say then, edits not yet reloaded included; a
configuration Caddy refuses fails the update.

The changes people make most often, inside the site's block:

| To | Change |
| --- | --- |
| Set or change the ACME account email | `tls ops@example.com` (`install --email` writes this line; without it, the line is there commented out) |
| Serve Ghost Admin on its own domain | add it to the block's addresses (`example.com, admin.example.com {`) and give `SecurityHeaders` the admin domain: `import /etc/caddy/snippets/SecurityHeaders "admin.example.com"`. Set `ADMIN_URL` in `.env` too, then `docker compose up -d` |
| Route analytics, after adding the `analytics` profile | `import /etc/caddy/snippets/TrafficAnalytics traffic-analytics-<project>:3000` (see [TINYBIRD.md](../TINYBIRD.md)) |
| Use this site's own ActivityPub, after adding the `activitypub` profile | change the ActivityPub import to `activitypub-<project>:8080` |
| Redirect `www.` | a block of its own: `www.example.com { redir https://example.com{uri} }` |

`<project>` is `COMPOSE_PROJECT_NAME` from `.env`. Upstreams are always the
site's unique network aliases (`ghost-<project>:2368` and so on), never the
bare service names.

Global options such as a DNS provider, or Caddy's internal CA for a staging
host, go in `caddy/global/*.caddy`:

```caddyfile
acme_dns cloudflare {env.CLOUDFLARE_API_TOKEN}
```

## Import arguments

Snippets take their upstreams and domains as import arguments:

```caddyfile
import /etc/caddy/snippets/TrafficAnalytics traffic-analytics-my-site:3000
import /etc/caddy/snippets/ActivityPub activitypub-my-site:8080
import /etc/caddy/snippets/SecurityHeaders "admin.example.com"
```

Every argument is required. A missing one is only a *warning* when Caddy
loads the file, and the site then misbehaves at runtime, so check Caddy's
output when you reload.

## Optional services

ActivityPub routes are always present. With the `activitypub` profile they
point at this site's own service; otherwise at the hosted service,
`https://ap.ghost.org`. ActivityPub, its migration job, database grants,
storage and serving URL all belong to the site.

## The shared Caddy

Only one program can hold ports 80 and 443, so several production sites on
one server share one Caddy, as Ghost-CLI's sites shared one nginx. Everything
else stays each site's own: Ghost, MySQL, ActivityPub, analytics, its routes,
backups, updates and restores work exactly as they do for a site on its own.
A local site never uses the shared Caddy, and a server without one runs each
production site with its own Caddy on 80 and 443, as before.

Set it up once, in a directory of its own, before the sites:

```bash
mkdir ~/caddy && cd ~/caddy
curl -fsSL https://docker.ghost.org/install.sh | bash -s -- install --infra --email you@example.com
```

Then install each site as usual, each in its own directory. On a server with
the shared Caddy, `install --domain` joins it. A site installed `--no-caddy`
does not. A domain another site behind it already answers to is refused
before anything is written. An existing site cannot be moved behind the
shared Caddy yet; it keeps its own Caddy, which needs 80 and 443, so set the
shared Caddy up on a server before its first production site.

### How it is connected

The shared Caddy names no site. It holds 80 and 443, obtains every site's
certificate, and passes each request, whole, to that site's own Caddy.

- The shared Caddy is its own Compose project (`ghost-infra` unless `--name`
  says otherwise), with a `compose.yml` and `caddy/Caddyfile` of its own.
  `install --infra` creates the network `ghost-ingress`, which belongs to no
  Compose project, so taking the shared Caddy down never takes it away from
  the sites.
- Each site behind it selects the `shared-caddy` profile. It keeps a Caddy of
  its own, the service `caddy-internal`, with the same `caddy/` directory as a
  site on its own: its routes are `caddy/sites/site.caddy` in the site's
  directory, yours to edit, and in the site's backups. That Caddy publishes
  no port and serves plain HTTP (the routes' addresses are `http://`).
- The site's Caddy joins `ghost-ingress` under the site's domains, as
  `<domain>.ghost.internal` (`INGRESS_HOST` and `INGRESS_ADMIN_HOST` in the
  site's `.env`). The shared Caddy passes a request for `example.com` to
  `example.com.ghost.internal`. Nothing else of the site is on that network:
  not Ghost, not MySQL.
- A name no site has is never passed anywhere: `.ghost.internal` resolves on
  that network only. The shared Caddy obtains no certificate for such a name,
  so a request for it fails at TLS. A name whose site is down, with its
  certificate already obtained, is answered `502`.

So installing, changing or removing a site writes nothing in the shared
Caddy's directory and never reloads or restarts it. After editing a site's
routes, reload that site's Caddy, in the site's directory:

```bash
docker compose exec caddy-internal caddy reload --config /etc/caddy/Caddyfile
```

`docker compose down`, in a site's directory, takes that site away; no other
site is touched. `./ghost-docker check` in a site's directory reports the
site's own Caddy, the shared Caddy's health, and HTTPS through both.
`./ghost-docker list` shows the shared Caddy as `infra`, and each site behind
it as `shared-caddy`.

`install` writes `caddy/global/shared-caddy.caddy` into a site behind the
shared Caddy. It tells the site's Caddy to trust the shared one, so Ghost
learns the visitor used HTTPS; without it Ghost redirects to HTTPS for ever.

Ghost is still published on the site's loopback port, so a site behind the
shared Caddy can be reached without it.

Because each site carries its own Caddy, snippets and routes, sites on
different releases can route differently; a release that changes a snippet
changes it for the sites updated to it, and no others.

### Certificates

The shared Caddy obtains a site's certificate when its domain is first asked
for, not when the site is installed: the first request waits a few seconds
for it. It obtains one only for a name a site's Caddy answers to on
`ghost-ingress`, so a stranger pointing a domain at the server gets none.
An install or a restore asks for the domain itself when it verifies the
site. A certificate that takes longer than that request waits, as one does
whose DNS does not reach the server yet, is reported as **pending**, and the
site is left installed; `check` reports the change.

The ACME account is the shared Caddy's, for every site: `install --infra
--email` writes it to `caddy/global/acme.caddy` in its directory, and other
global options (a DNS provider, an internal CA) go beside it. A site's own
`install --email` is refused on a server with the shared Caddy, and its
routes, served over plain HTTP, take no `tls` directive.

### More hostnames for a site

A site's Caddy is reached only by the names it has on `ghost-ingress`. To
serve a site under another hostname, add it to the site's routes and give
the site's Caddy the name, in the site's `compose.override.yml`:

```yaml
services:
  caddy-internal:
    networks:
      ingress:
        aliases:
          - www.example.com.ghost.internal
```

Then `docker compose up -d` in the site's directory.

Sites of your own that are not Ghost sites go in the shared Caddy's
`caddy/custom/`, as for a single site; a name with a block there is served by
that block and never passed on.

### What it trusts

The shared network is not isolation between sites' Caddies: every container
on it can reach every site's Caddy, and so every site as a visitor would.
Ghost, MySQL, ActivityPub and analytics are never on it. Run sites behind one
Caddy only when you would trust them on one server anyway, as with Ghost-CLI.

The shared Caddy's `caddy_data` volume holds every site's certificates.

A site goes behind the shared Caddy only while it serves: `install` and
`restore` refuse, before they change anything, one that is stopped or not
healthy. Start it in its directory first.

Two sites cannot share a domain. `install` and `restore` refuse a domain
another site's Caddy has, running or stopped, before they change anything.
A site taken down with `docker compose down` holds no name until it is up
again, so another site can be installed on its domain meanwhile. Whenever a
site is verified (after an install, a restore or an update, and by `check`),
a domain another site also holds is an error named `ingress`, and an
install that finds one removes what it created. So two installs started at
once for one domain are never both left serving it: an install that
succeeded is still on the network when the other is verified. Which of the
two is removed is not decided by which started first, and both can be. Two
such installs choose the same project name, by which Compose takes
containers: each asks again whose the name is before it first starts
anything, an import's database included, and an install that fails removes
no container another directory made. An
install with `--no-start` starts and verifies nothing, so this holds for it
only from its first `check`. A name added in `compose.override.yml` is
checked like the site's own.

If an install ends with `the project's containers, left as they are: the
Compose project ... belongs to` another directory, that directory's install
holds the same project name. To recover:

1. Let both commands finish.
2. The error names the directory the containers were made in. That is the
   site to keep; run `./ghost-docker check` there.
3. If its services were stopped, run `docker compose up -d --wait` there,
   then `check` again.
4. Leave the failed directory alone until the kept site checks out. Do not
   run `docker compose down` in it: it would take the kept site's containers.
5. If the second install was meant to be a different site, run it again with
   its own domain, or with `--name` for a project name of its own.

The same line ending `whose they are could not be asked` is another case:
Docker stopped answering while the install was being removed, so its
containers were left without being looked at. Once Docker answers again,
list them with `docker ps -a --filter label=com.docker.compose.project=<project>`
and, if they are this install's, remove them with
`docker compose -p <project> down --volumes`.

### Restarting and updating it

Restarting the shared Caddy (`docker compose restart`, or `down` then
`up -d`, in its directory) interrupts every site behind it for those seconds,
and brings each back; certificates are kept in its `caddy_data` volume. A
site's own operations (`update`, `self-update`, `backup`, `restore`,
`docker compose down`) never restart it.

Its Caddy image is pinned in its `compose.yml`, by the release it runs.
`./ghost-docker self-update`, in its directory, moves it to a newer release as
for a site: untouched stack files are replaced, edited ones kept beside the
release's `.new`, and the launcher re-pinned; then Caddy is recreated, which
restarts it as above, reloads its configuration (so a changed Caddyfile is
loaded even when the container was not recreated), and must pass its health
check. There is no backup, because it holds no data. The release's images are
pulled before any file is written, so one that cannot be pulled changes
nothing. A failed update puts its files back, and starts the previous Caddy
again when it had been recreated. It never updates the sites behind it, and
their own `self-update` never touches it; each site's own Caddy is updated
with the site.

### What to keep a copy of

`./ghost-docker backup` is a site's command, and the shared Caddy's directory
has none: it holds no site's data, and `install --infra` sets it up again.
Two things in it are yours, and are not written again:

- `caddy/global/*.caddy`: the ACME account, and any other global options,
  such as a DNS provider, whose file may hold an API token.
- `caddy/custom/*.caddy`: sites of your own that are not Ghost sites.

Keep a copy of those if you have edited them, and of `compose.override.yml`
if you wrote one. The certificates, in the `caddy_data` volume, need no copy:
Caddy obtains each again when its domain is next asked for. On a server with
many sites, that is many certificates at once, which Let's Encrypt's limits
can slow down; Caddy retries until it has them.

### Capacity

Each site's own Caddy uses little memory (about 15 MB idle), and the shared
one little more. What limits a server is each site's own Ghost and MySQL, and
ActivityPub and analytics where selected, which cost what they would on a
server of their own ([configuration.md](configuration.md#site-modes-and-profiles)
lists the optional services' costs). Size the server for the sum of them.
Let's Encrypt limits how many certificates one account obtains per hour;
many new sites first visited at once can reach it, and Caddy retries later.
