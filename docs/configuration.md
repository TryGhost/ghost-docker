# Configuration

## Two files, two audiences

| File | Contents | Read by |
| --- | --- | --- |
| `.env` | Compose and operator settings: project identity, site mode, ports, data locations, restart policy, and infrastructure credentials such as `DATABASE_ROOT_PASSWORD`. | Docker Compose, for `${...}` interpolation |
| `ghost.env` | Ghost application settings only, in Ghost's `section__subsection__key` form. | The `ghost` container, as its only `env_file` |

`.env` is **never** passed into the Ghost container. It holds the MySQL root
password and other infrastructure controls that Ghost has no reason to see.

Keys the container owns — `url`, `admin__url`, `NODE_ENV`, `server__*`,
`paths__*` and `database__*` — are set as explicit Compose `environment`
entries. Compose `environment` overrides `env_file`, so setting them in
`ghost.env` has no effect; `./ghost-docker config validate` rejects them rather
than letting them look effective.

That check is **derived, not listed**. Validation asks Compose what the
container actually receives (`docker compose config`, which is pure parsing and
needs no daemon) and reports any `ghost.env` key whose effective value differs.
An entry added to `compose.yml` is therefore caught the moment it is added,
with nothing to keep in sync. The same applies to operator settings in the
wrong file: the set of keys that belong in `.env` is derived from the variables
Compose reports it interpolates (`docker compose config --variables`, which
includes `compose.override.yml`), the settings `.env.example` documents
(commented out or not), `COMPOSE_*`, and whatever `.env` already defines.

A site's domain is not a setting of its own: it is the host of `URL`, and an
admin domain the host of `ADMIN_URL`. A production `URL` must be `https://`.
Caddy serves the addresses in `caddy/sites/site.caddy`; `check` asks it for
each host, so a change to one that is not made to the other is reported.

Both files hold credentials, so no one but their owner (and, at `0640`, the
owner's group) may read them. The manager writes them atomically, mode `0600`,
and keeps an existing file's mode only while it is private (`0600`, `0640` or
`0400`): any write by `install`, `config set`, `update`, `self-update` or
`restore` makes a file others can read `0600`, and `self-update` and `restore`
do so even when they write nothing to it. `config validate` warns about one
that is not private.

### Database passwords reach containers as files

`DATABASE_PASSWORD` and `DATABASE_ROOT_PASSWORD` stay in `.env`, and Compose
passes them to Ghost and MySQL as
[secrets](https://docs.docker.com/compose/how-tos/use-secrets/): files in
`/run/secrets`, not environment variables, so `docker inspect`, `docker
compose config` and other processes in those containers do not show them.

| Service | Reads | As |
| --- | --- | --- |
| `ghost` | `database_password` | `database__connection__password_FILE`, Ghost's own `_FILE` support (Ghost 6.58.0 and later; this layout runs 6.61.0 or later) |
| `db` | both | `MYSQL_PASSWORD_FILE` and `MYSQL_ROOT_PASSWORD_FILE`; the health check, `mysql-init` and the manager's dumps and loads read the files too |
| `redis`, and `ghost` with it | `redis_password`, from `REDIS_PASSWORD` | Redis's configuration file, written from it at start, and its health check; Ghost's `adapters__cache__Redis__password_FILE` ([Redis](#redis)) |

ActivityPub and its migration job read no password files yet, so they still
receive `DATABASE_PASSWORD` in their environment (`MYSQL_PASSWORD` and
`MYSQL_DB`); never the root password.

Each file exists only inside its container, mode `0444`, so the service can
read it whichever user its entrypoint drops to: Compose gives the file to the
user an image declares, ignoring a `uid` set for it, and `ghost/nightly`
declares root. Ghost never receives the root password.

Compose writes a secret's file when it creates the container, so **a changed
password takes effect only when the container is recreated**
(`docker compose up -d --force-recreate`), and changing it in `.env` does not
change MySQL's user, which keeps the password it was initialised with. Both
must be set: `config validate` reports an empty or missing one, which Compose
itself cannot require of a secret.

`ghost.env` can use the same mechanism for Ghost's other settings: any nested
key with `_FILE` appended reads its value from a file, which an override mounts
(`mail__options__auth__pass_FILE=/run/secrets/smtp_password`). Setting a key
the container already reads from a file is an error.

## Value encoding

Migration bundle v1 config values are raw strings, with no dotenv encoding. The
importer applies the rules below exactly once when writing `ghost.env`; public
and admin URLs are separate manifest fields mapped to `.env`. See
[bundle-v1.md](bundle-v1.md) for the schema and source guarantees.

Compose interpolates dotenv values, **including inside double quotes**, and
`env_file` values are no exception. A literal dollar sign must be written `$$`.
There is no quoting a person naturally reaches for that avoids this, and the
only symptom is a wrong value at runtime:

```dotenv
mail__options__auth__pass=s3cr$t!     # Ghost receives: s3cr!
mail__options__auth__pass=Pa$$w0rd!   # Ghost receives: Pa$w0rd!
```

Let the helper encode it instead of guessing:

```bash
./ghost-docker config set ghost.env mail__options__auth__pass 'Pa$$w0rd!'
./ghost-docker config get ghost.env mail__options__auth__pass
```

The file may be left out: a key `.env` is meant to hold (as derived above)
goes there, and any other in `ghost.env`, so `config set GHOST_PORT 2369`
writes `.env`. A value that starts with a dash follows `--`. `set` replaces the
key's assignment in place, keeping the comments around it, writes the file
atomically, and keeps its mode; a new file is `0600`. It holds
`.ghost-docker.lock` while it reads and writes, so a second `set`, or a
`backup`, `restore` or `self-update`, running at the same time is refused
rather than one of the two changes being lost. Only the key name is printed,
never a value.

`./ghost-docker config validate` reports values Compose would interpolate by
accident. It cannot catch every case: a hand-written `$$` is indistinguishable
from a correctly escaped single `$`, so writing values through `config set`
is the only way to be sure.

`ghost.env` keeps Ghost's image-provided defaults. Replacing its JSON config
would require maintaining a copy of those defaults; use `config set` for
values needing escaping.

### The rules

These are what Docker Compose (compose-go/dotenv) actually implements. The
manager reads them the same way, and `manager/test/integration/compose.test.ts`
checks every hand-written case in `manager/test/dotenv.ts` against the Compose
in the image:

| form | interpolated | escapes |
| --- | --- | --- |
| `KEY="value"` | yes — write `$$` (or `\$`) for a literal `$` | `\\` → `\`, `\"` → `"`, `\$` → `$`, `\n` → LF, `\r` → CR, `\t` → TAB, `\a` `\b` `\f` `\v`, `\0` and three octal digits; any other backslash is kept as it is, `\'` included |
| `KEY='value'` | no | `\'` → `'`; any other backslash is kept as it is |
| `KEY=value` | yes — `$$` for a literal `$` | none: `some\tvalue` is a backslash and a `t`; trailing whitespace trimmed, a space then `#` starts a comment (a tab then `#` does not) |

Double quotes are therefore the only form that can represent every value, and
are what the tooling writes.

One limitation: a value whose quotes span several lines is valid dotenv but is
not editable through `./ghost-docker config`. Such a key is skipped when listing
keys and when linting, and reading or writing it fails with a message telling you
to edit it by hand. Nothing the tooling writes ever produces one — newlines are
encoded as `\n`.

Values are read back by the manager, which parses the file as data and never
sources or evaluates it. It logs key names only, never
values — there is no list of "sensitive" keys to keep in sync, because any
value in either file may be a credential.

## Site modes and profiles

Site mode is selected through `COMPOSE_PROFILES`, and exactly one of `local`,
`production`, `no-caddy` or `shared-caddy` must be present:

| Profile | Services | Ingress | `SITE_MODE` |
| --- | --- | --- | --- |
| `local` | `ghost`, `db` | Ghost on `127.0.0.1:${GHOST_PORT}` | `local` |
| `production` | `ghost`, `db`, `caddy` | Caddy on `${HTTP_PORT}` / `${HTTPS_PORT}` | `production` |
| `no-caddy` | `ghost`, `db` | [Your own proxy](#your-own-proxy), to Ghost on `127.0.0.1:${GHOST_PORT}` | `production` |
| `shared-caddy` | `ghost`, `db`, `caddy-internal` | [The shared Caddy](caddy.md#the-shared-caddy), through the site's own Caddy, which publishes no port | `production` |

A `no-caddy` or `shared-caddy` site is a production site in every other way:
backup, restore, update, `self-update` and the upgrade supervisor treat it as
one, and production's rules below apply to it. Behind the shared Caddy,
`INGRESS_HOST` and `INGRESS_ADMIN_HOST` must be the hosts of `URL` and
`ADMIN_URL`: they name the site's Caddy on the shared Caddy's network, and
`config validate` reports a mismatch. The shared Caddy's own directory has a
`compose.yml` of its own and selects `infra`, and nothing else: Caddy alone,
with no site, and no Ghost or database settings.

Optional per-site profiles are added to the same list and are purely additive.
Adding one never changes the site mode:

| Profile | Services | Cost |
| --- | --- | --- |
| `analytics` | `traffic-analytics` plus the Tinybird one-shot jobs | one long-running Node service (~100-200 MB RSS) and a Tinybird workspace |
| `activitypub` | `activitypub`, `activitypub-migrate` | one long-running Node service (~150-250 MB RSS), one migration job per start, one extra MySQL database |
| `mailpit` | `mailpit`, its inbox on `127.0.0.1:${MAILPIT_PORT}` | one long-running Go service (~20-30 MB RSS); its messages in `${MAILPIT_DATA_LOCATION}` |
| `redis` | `redis`, Ghost's cache | one long-running service (~10 MB idle), plus at most `REDIS_MAXMEMORY` (64 MB) of cache. See [Redis](#redis) |
| `supervisor` | `supervisor`, the manager image as a service | one long-running Node process; it holds the Docker socket. See [upgrade-supervisor.md](upgrade-supervisor.md) |

`supervisor` reads `SUPERVISOR_UID`, `SUPERVISOR_GID`, `MANAGER_IMAGE_REF`
and `DOCKER_SOCKET` from `.env`, which `install --with
supervisor` writes and `self-update` keeps on the release it installs. Every
site's Ghost mounts the `upgrade` volume read-only, where the supervisor's
socket is; it stays empty without the supervisor.

`mailpit` is for local sites only: validation rejects it beside `production`
or `no-caddy`, where it would catch the site's real mail. `analytics` and
`activitypub` need Caddy's routes: validation rejects them beside `local`,
which has no Caddy, and beside `no-caddy`, whose proxy the manager does not
configure. Selecting the profile only runs
Mailpit; Ghost sends to it because `ghost.env` says so (`install --with
mailpit` writes those settings; see [install.md](install.md#optional-services)).

`supervisor` runs the upgrade supervisor; see
[upgrade-supervisor.md](upgrade-supervisor.md). Any other profile name is
rejected by validation.

ActivityPub and analytics are **per-site**: each site owns its ActivityPub
database, storage and serving URL, and its own Tinybird credentials, workspace
selection and schema deployment.

Ghost is always published on the loopback interface only, in every mode, so
it is never exposed publicly except through Caddy or your own proxy.

### Redis

`install --with redis` keeps Ghost's cache in a Redis of the site's own, as
Ghost's [built-in Redis cache adapter](https://docs.ghost.org/config#cache-adapters)
does. Ghost's in-memory cache stays the default; nothing else in the stack uses
Redis.

- **What it holds.** The image sizes, theme checks (`gscan`), and public posts
  and tags caches, each under its own key prefix. The public posts and tags
  caches are off without Redis; `ghost.env` turns them on
  (`hostSettings__*Cache__enabled`), and Ghost empties them whenever the
  site's content changes. The settings cache stays in Ghost's memory: Ghost
  reads it synchronously.
- **A change made while Ghost cannot reach Redis may not show.** Ghost
  empties the public caches by writing to Redis, and only logs a write that
  fails. If Redis kept its entries through the interruption, pages and the
  Content API can serve the old posts and tags until the next content change,
  or until `docker compose restart redis` empties it. A Redis that was
  restarted is already empty.
- **Private to the site.** Redis is only on the site's own network, as
  `redis-<project>`, with no published port, never on the shared Caddy's
  network. It requires `REDIS_PASSWORD` from `.env`, which Redis and Ghost
  read as the `redis_password` secret, like the
  [database passwords](#database-passwords-reach-containers-as-files): Ghost
  through `adapters__cache__Redis__password_FILE` in `ghost.env`, so no
  container's environment holds it. `config validate` reports the profile
  without it. A site without Redis mounts the site's public `URL` in its
  place, which nothing reads, because Compose refuses a secret whose variable
  is unset.
- **Disposable.** Nothing is persisted, and backups leave it out. Redis is
  recreated, empty, whenever the site's Ghost image changes (an update, a
  rollback or a restore), so no entry outlives the Ghost that wrote it.
- **Bounded.** `REDIS_MAXMEMORY` (default `64mb`) caps it, evicting the least
  recently used entries.
- **An outage slows the site, never stops it.** While Redis is unreachable,
  each cache read is a miss within half a second, Ghost logs the failed
  reconnects, and it uses Redis again once it is back.

To add Redis to an existing site, generate a password, then select the profile
and point Ghost at it, with `PROJECT` the site's `COMPOSE_PROJECT_NAME`:

```bash
./ghost-docker config set .env REDIS_PASSWORD "$(openssl rand -hex 24)"
./ghost-docker config set .env COMPOSE_PROFILES "$(./ghost-docker config get .env COMPOSE_PROFILES),redis"
```

Then add to `ghost.env` what `install --with redis` writes:
`adapters__cache__Redis__host=redis-PROJECT`, `__port=6379`,
`__password_FILE=/run/secrets/redis_password`, `__reuseConnection=true`,
`__storeConfig__enableOfflineQueue=false` and `__getTimeoutMilliseconds=500`
(each under `adapters__cache__Redis`); for each of `imageSizes`, `gscan`,
`postsPublic` and `tagsPublic`, `adapters__cache__<cache>__adapter=Redis` and
`adapters__cache__<cache>__keyPrefix=<cache>:`; and
`hostSettings__postsPublicCache__enabled=true` and
`hostSettings__tagsPublicCache__enabled=true`. Run `docker compose up -d`.

To remove it, take Ghost off Redis before stopping Redis:

1. Delete those lines from `ghost.env`, and `REDIS_PASSWORD` from `.env`.
2. Set `COMPOSE_PROFILES` without `redis`, as in
   `./ghost-docker config set .env COMPOSE_PROFILES local`.
3. Run `docker compose up -d`, which recreates Ghost with its in-memory
   cache. Redis keeps running until the next step.
4. Run `docker compose rm -sf redis` to stop and remove it.

### Your own proxy

If the host already runs nginx or Apache, `install --domain example.com
--no-caddy` installs a production site without Caddy, as Ghost-CLI's
`ghost install --no-setup-nginx --no-setup-ssl` did. `COMPOSE_PROFILES` is
`no-caddy`; no `caddy/` is written, and ports 80 and 443 stay your proxy's.
Your proxy terminates HTTPS, with a certificate it obtains, and passes
requests to Ghost on `127.0.0.1:${GHOST_PORT}` (`./ghost-docker info` shows
the port).

The manager does not configure your proxy, and cannot check it: it runs in a
container, which cannot reach the host's loopback port or ask the host's
proxy. Installation and `check` verify Ghost's own health check, and report
the ingress as yours. Opening the site's URL is the check.

The proxy must send three headers:

| Header | Value | Why |
| --- | --- | --- |
| `Host` | the requested host | Ghost serves the site, and Ghost Admin on an admin domain, by name |
| `X-Forwarded-For` | the client's address | Ghost's logs, rate limits and member sign-in see the visitor, not `127.0.0.1` |
| `X-Forwarded-Proto` | `https` | Ghost's `URL` is `https://`, and Ghost redirects a request it believes is plain HTTP to HTTPS |

**A missing or wrong `X-Forwarded-Proto` breaks the site.** Ghost takes
every request for plain HTTP and redirects it to HTTPS, which the proxy
passes back as plain HTTP again: a redirect loop. Where a request does get
through, Ghost treats the connection as insecure, which breaks its secure
session and member cookies: sign-in to Ghost Admin and member sign-in fail.

For nginx, in place of Ghost-CLI's server block (with a certificate from
certbot or any other ACME client):

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name example.com;

    ssl_certificate     /etc/letsencrypt/live/example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/example.com/privkey.pem;

    # Ghost accepts image, media and theme uploads larger than nginx's 1 MB default.
    client_max_body_size 50m;

    location / {
        proxy_pass http://127.0.0.1:2368;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Real-IP $remote_addr;
    }
}
```

Replace `2368` with the site's `GHOST_PORT`. With `--admin-domain`, add the
same `server` blocks for the admin domain. For Apache, with `mod_proxy`,
`mod_proxy_http` and `mod_headers`, inside the HTTPS `VirtualHost`:

```apache
ProxyPreserveHost On
RequestHeader set X-Forwarded-Proto "https"
ProxyPass / http://127.0.0.1:2368/
ProxyPassReverse / http://127.0.0.1:2368/
```

`mod_proxy` adds `X-Forwarded-For` itself.

ActivityPub and analytics are refused on a `no-caddy` site: they are served by
routes Caddy writes (`/.ghost/activitypub/`, `/.well-known/`,
`/.ghost/analytics/`), which your proxy would have to reproduce. To use them,
install with Caddy instead.

On Linux, use Docker Engine 28 or later: older engines let other machines on
the local network reach ports published on `127.0.0.1`, and so reach Ghost
around your proxy ([Ports](install.md#ports-and-your-existing-proxy)).

## Lifecycle

Long-running services (`ghost`, `db`, `caddy`, `traffic-analytics`,
`activitypub`, `mailpit`) use `restart: ${RESTART_POLICY:-unless-stopped}`.

One-shot jobs (`activitypub-migrate`, `tinybird-login`, `tinybird-sync`,
`tinybird-deploy`) keep `restart: "no"`. A completed or failed job stays
stopped; the restart policy is not migration orchestration and is not
readiness.

`ghost`, `db`, `caddy` and `mailpit` have real health checks: Ghost's probe
requires the Admin API to answer, MySQL's probe requires a real client
connection to the application database, Caddy's requires its admin API to
answer with its configuration loaded, and Mailpit's asks its own readiness
endpoint. A running container or a redirect is not readiness. `check` and
installation report these health checks; they do not repeat them. Caddy's
admin API stays on, on `127.0.0.1:2019` inside its container, because the
health check and `caddy reload` both use it.

Container logs are capped (`LOG_MAX_SIZE`, `LOG_MAX_FILE`) so a long-running
site cannot fill the disk.

## Service names on the network

Each service has a unique alias suffixed with the project name:

- `ghost-${COMPOSE_PROJECT_NAME}:2368`
- `db-${COMPOSE_PROJECT_NAME}:3306`
- `traffic-analytics-${COMPOSE_PROJECT_NAME}:3000`
- `activitypub-${COMPOSE_PROJECT_NAME}:8080`
- `mailpit-${COMPOSE_PROJECT_NAME}:1025` (SMTP)

Generated proxy routes and helper clients use these, never the bare service
name. Behind [the shared Caddy](caddy.md#the-shared-caddy), the site's own
Caddy is also on the shared Caddy's network, `ghost-ingress`, as
`<domain>.ghost.internal`; nothing else of the site is. `COMPOSE_PROJECT_NAME` is the site's stable identity and is kept
independent of the directory name. `install` chooses it once: the domain's in
production, and locally the directory's name and a random pair
(`ghost-local-blog-secondary-roadrunner`) that no project on the daemon has,
so two local sites in directories of the same name never share one.
`install --name acme-theme` uses the given name instead, in either mode.

Compose finds a project's containers by its name alone, so two directories
with one name would each act on the other's containers. Before `install`,
`self-update`, `backup` and `restore` change anything, and before `check`
reads the services, the manager asks the daemon which directory the
project's containers were made in (Compose's
`com.docker.compose.project.working_dir` label), and refuses a project whose
containers another directory made. A site moved to a new directory is one of
these until its old containers are removed: `docker compose down` in the new
directory, then start it again.

The manager uses them too. `check`, `install`, `self-update`, `backup`, `restore`
and an import join the site's network while they ask its services
something, and leave it afterwards. They find the network from the site's
running containers, so one an override renames or makes external works the
same way. A service whose alias an override removes is reached by its
address on the network instead.

## Database connection

`DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_NAME` and `DATABASE_USER` are
parameterized even though the single-site defaults (`db`, `3306`, `ghost`,
`ghost`) do not change. Backup, restore and import all use the same connection
contract.

## Installation metadata

`.ghost-docker.json` is private and machine-owned; do not hand-edit it. Use
`./ghost-docker info` to inspect it. Its meaning and schema ownership are
specified in [architecture.md](architecture.md#installation-metadata).
[Compatibility](architecture.md#compatibility) begins with the first stable
release; earlier development formats may be refused.

For locks, interrupted updates and set-aside restores, follow the
[operator recovery instructions](install.md#backup-and-restore).

## The Compose invocation contract

Every manager command uses one contract:

```bash
docker compose --project-directory "$DIR" -f "$DIR/compose.yml" ...
```

`--project-directory`, never `-C`. The `-f` list is the site's own selection,
from `.env`: the files `COMPOSE_FILE` names, split on `COMPOSE_PATH_SEPARATOR`
(`:` unless set) and relative to the site, or, without it, `compose.yml` and
the site's `compose.override.yml` when it exists. That is what plain
`docker compose` in the site directory reads too, so every manager command,
the upgrade supervisor, backups and `docker compose` run the same files (see
[Your own Compose overrides](#your-own-compose-overrides)). `COMPOSE_FILE`
must start with `compose.yml`; the manager refuses a list that does not.

Opt into any other override file by recording it in `COMPOSE_FILE`, in merge
order:

```bash
./ghost-docker config set .env COMPOSE_FILE compose.yml:compose.override.yml:compose.ipv6.yml
```

`config set` never runs Compose, so it can fix a `COMPOSE_FILE` the manager
refuses.

Only the root `compose.override.yml` is implicit, and only without
`COMPOSE_FILE`: `overrides/compose.override.yml` is an additional override
like any other, and `config validate` warns when `COMPOSE_FILE` leaves out a
root `compose.override.yml` that exists. Backup requires additional overrides
to be inside the site, records their order and copies them; restore runs the
backup's selection.

The manager passes only Docker connection/tool-path variables from its own
environment, so its image's settings cannot override the site's `.env`.
Explicit profile selections apply only to that invocation.

## Your own Compose overrides

For local changes the stack does not offer, such as an extra mount or a
different published address, put a `compose.override.yml` in the site
directory. It is yours: installation never writes one and updates never
touch it, and a clone's `.gitignore` leaves it out.

Plain `docker compose` in the site directory merges `compose.override.yml`
into `compose.yml` on its own, and every `./ghost-docker` command adds it the
same way, so both run the site with your changes and nothing has to be set.
That includes installation: a `compose.override.yml` already in a new site
directory is used from the first start.

Further files, or another order, go in `.env`'s `COMPOSE_FILE`, which then
names every file, `compose.yml` first and `compose.override.yml` too if you
keep one. The upgrade supervisor and plain `docker compose` read it from
`.env` as the manager does (see [the Compose invocation
contract](#the-compose-invocation-contract)).

An override is a manual customization: when a stack update changes a service
your file also changes, read both. To develop a theme against a local site,
mount its folder over the copy in the content directory. Read-only keeps the
container's user from writing into your folder:

```yaml
# compose.override.yml
services:
  ghost:
    volumes:
      - /Users/me/code/my-theme:/home/ghost/content/themes/my-theme:ro
```

The path inside the container is `GHOST_CONTENT_PATH` (`/home/ghost/content`
for the default image) followed by `themes/<name>`; activate the theme in
Ghost Admin as usual, and `docker compose restart ghost` when a change does
not show.

## Ghost image layout

Install and import require the `next` image layout. The manager reads the
image's `GHOST_CONTENT` and `GHOST_INSTALL` declarations to set
`GHOST_CONTENT_PATH` and `GHOST_TINYBIRD_PATH`; it refuses the older
Ghost-CLI-installed layout. `config validate` checks the content path against
the pulled image's own declaration, and skips that check before it is pulled.
The [bundle contract](bundle-v1.md#minimum-source-version) defines the migration
minimum and exact source-version requirement.

## Ghost channel

A site runs Ghost's stable releases (`ghost`) unless it was installed with
`--ghost-channel nightly`, which selects `ghost/nightly`: a build of Ghost each
day, for testing, never for production. The channel is the site's
`GHOST_IMAGE`; there is no other setting for it.

Nightly builds are tagged by the Ghost major they build, never by version:

| Tag | Build |
| --- | --- |
| `latest` | The newest build of Ghost's `main` branch. |
| `YYYYMMDD`, such as `20261015` | `main`'s build of that day. |
| `<major>`, such as `7` | The newest build of that major. |
| `<major>-YYYYMMDD`, such as `7-20261015` | That major's build of that day. |

While the next major is built from its own branch, its tag (`7`) moves ahead
of `latest`, which stays on `main`'s major; once that major reaches `main`, its
tag continues from `main`'s builds. `install --ghost-channel nightly --version 7`
puts a site on the 7 builds; without `--version`, a site starts from `latest`.

Each build reports a prerelease version naming its commit, such as
`6.70.1-rc.0+53d6a80`. Two builds can report the same version, so a nightly
site's builds are ordered by when they were built, as the images say. A
nightly site follows the tag of the major it runs, read from its Ghost
version, whichever tag it was installed from: `update` and the upgrade
supervisor move it only to a newer build of that major (`ghost/nightly:7` for
a site on Ghost 7), pinned by digest like any other. `update` also takes any
tag above, such as `update 7-20261015`, never a version, and refuses a build
of another major. A newer major on `latest` is offered by the supervisor only
as a manual step. Only nightly sites see nightly builds.

Moving a site between channels is not supported yet. A nightly's database may
be ahead of the next stable release, and switching the image does not undo its
migrations. Hub keeps a limited history of nightly builds, so the build a backup
ran may no longer be pullable when it is restored.

## Existing installations

Do not use `git pull` to move a released `main` installation to this layout.
The served launcher's `self-update` migrates it, splitting its `.env` into
`.env` and `ghost.env` as this page describes; [install.md](install.md#moving-from-the-released-main-layout)
lists what each setting becomes. Moving a Ghost-CLI site is a separate, supported import described in
[install.md](install.md#importing-a-ghost-cli-site).

## Installed image pins

The installer writes `GHOST_IMAGE_REF=ghost@sha256:...`. This is the authoritative
reference for Ghost and Tinybird sync, so a later pull cannot move the site to a
new image. `GHOST_IMAGE` and `GHOST_VERSION` record the requested repository/tag;
without `GHOST_IMAGE_REF`, they remain the fallback for manually configured sites.

A site may follow Ghost's tag instead, by leaving `GHOST_IMAGE_REF` empty: then
`./ghost-docker backup`, `docker compose pull ghost` and `docker compose up -d`
move it to the newest Ghost of its major. Its metadata keeps the version it was
installed with, and `update` refuses it. Restoring a backup of it pins
`GHOST_IMAGE_REF` to the exact Ghost the backup ran, so its data never starts
on a newer Ghost than wrote it.
Image-changing operations must update the pin and recorded metadata together;
`update` writes both before it starts the new Ghost.
