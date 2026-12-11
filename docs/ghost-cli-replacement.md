# Roadmap: replacing Ghost-CLI for Docker installations

This document describes remaining work, not implemented interfaces. Add commands and
options only when their step ships. Current usage is in [install.md](install.md), and
current invariants and code ownership are in [architecture.md](architecture.md). When a
step lands, update those documents and remove its completed requirements here.
Scheduling and issue status belong in [the project in
Linear](https://linear.app/ghost/issue/PLA-412).

## Delivery dependencies

| Outcome | Remaining work | Dependencies |
| --- | --- | --- |
| Tagged single-site production | S12 qualification | Existing image self-update, local and production import, backup and restore |
| Later extensions | S11 ActivityPub secret files, S14 service references, S15 nightly transitions, S16 Redis | See each step |

Qualify production on Linux with rootful Docker Engine. Local qualification also covers
Docker Desktop, OrbStack and WSL2. Rootless Docker is best effort, not part of the
supported qualification matrix. Daily start, stop and logs stay with Compose. Stack
self-update remains image-only; checkout operators use Git and Compose and retain
backup/restore. Automatic major Ghost/MySQL upgrades and arbitrary downgrades are
outside the planned scope.

### S11 — ActivityPub's password as a secret file

Repo: ghost-docker, after ActivityPub's images read a password file. Ghost and MySQL
already read the database passwords from Compose secrets
([configuration.md](configuration.md#database-passwords-reach-containers-as-files));
`activitypub` and `activitypub-migrate` still receive `DATABASE_PASSWORD` in their
environment, because neither image reads a file. Once released images do (a
`MYSQL_PASSWORD_FILE`, and a file variant for the migration image's `up`), give both
the `database_password` secret and drop the password from their environment, with no
entrypoint overrides.

Acceptance: no container of a site with ActivityPub shows a database password in
`docker inspect`, and an ActivityPub site updated by `self-update` keeps working.

### S12 — Single-site release qualification and documentation

Repo: ghost-docker, with cross-repo fixtures. Deps: existing install, local and production import,
backup/restore, self-update, released-main migration, and the upgrade supervisor with
Ghost Admin's updates, the shared Caddy, and the database passwords passed as
secret files ([configuration.md](configuration.md#database-passwords-reach-containers-as-files)),
including a site installed before them, updated by `self-update`.
Gates the first stable tag and merging `next-docker` into `main`. Include the launcher
on Linux, macOS and WSL2. Consolidate CI and qualify the actual minimum supported tools
and image versions. Run fresh local/production install, optional-service variants, CLI
migration, legacy stack update, Ghost upgrade/recovery, supervisor/Admin, and restore
scenarios, and several sites behind the shared Caddy. On a site with analytics, `update` must rerun Tinybird sync from the new
image and the deploy must succeed; it needs a Tinybird login, so it is run by hand. Before merging, pin the migration tests' `GD_RELEASED_MAIN`
(default `origin/main`, in `manager/test/site.ts`, `tests/e2e/migrate-main.sh` and
the manager CI job) to `main`'s last commit, and rerun them. Include Linux runtime tests and macOS-compatible shell/configuration checks.
Record the [compatibility baseline](architecture.md#compatibility): the exact metadata
schema, backup format, launcher contract and bundle versions the stable release
supports, and the obligations that hold for them from then on.

README/help include quick starts, prerequisites, version/compatibility policy,
backup/restore, migration losses and cutover, custom proxy configuration, diagnostics,
and uninstall. Document deletion of bind-mounted data separately from `down -v`, with
explicit recovery consequences. Explain command equivalences without claiming full CLI
parity for unsupported features.

### S14 — Service images as full references

Repo: ghost-docker. Deps: S12. Give every service a full,
registry-qualified reference behind an `.env` variable, pinned by the release with its
digest. `config set` selects a mirror or another registry. There is no registry selector
or separate registry state: the reference is the choice.

Publishing the Tinybird helpers as images belongs here, as references like the rest.

Acceptance: a site with ActivityPub and its migration image overridden to another
registry installs, updates its stack (keeping the overrides), backs up and restores with
the overridden references recorded exactly; an unreachable registry or a missing
architecture fails naming the reference, with no fallback; a reference without a digest
is recorded with the one it resolved to; and an override whose image declares another
version is reported by `check`. ActivityPub's app and migration references stay aligned,
or `check` says they are not.

The manager never rewrites a reference to another registry or falls back to one.
Unavailable registries and missing architectures fail clearly, naming the reference.

Extend metadata to record every pulled reference and resolved digest; the backup
manifest already records each service's resolved reference and running image identity. A
reference without a digest is resolved to one when it is pulled, and that digest is what
is recorded. A different registry is a different reference whose digest is checked,
never assumed equal to the first. Changing a service's reference is a configuration
change, not an upgrade: `check` reports the version the image declares, and an override
that moves a service to another version is the operator's choice, made visible, never
the manager's. Stack updates keep a site's overrides (`.env` is the operator's), and
backup, restore and the supervisor use whatever references the site resolves. Public
pulls must work without credentials; dual publishing upstream is welcome but is not a
ghost-docker requirement.

### S15 — Opt-in Ghost nightly channel

Repo: ghost-docker. `install --ghost-channel nightly` runs Ghost's nightly builds of
`main` from `ghost/nightly` on Docker Hub, and `update` and the upgrade supervisor move a
nightly site to newer builds, ordered by build time, as
[configuration.md](configuration.md#ghost-channel) describes.
`tests/e2e/ghost-nightly.sh` moves a site from an older build to the latest through the
supervisor in CI. Remaining:

Explicit, compatibility-checked channel transitions. Stable-to-nightly and
nightly-to-stable must refuse unsafe schema transitions rather than pretending that image
selection rolls back the database; returning to stable may mean waiting for a
compatible release or restoring a checkpoint.

Recovery images for nightly sites: Hub keeps a limited history, so retain the exact
build a backup ran, or say clearly at restore that it is gone. Show the channel and the
build's commit (`org.opencontainers.image.revision`) in `info`, `check` and the
supervisor's status.

### S16 — Opt-in per-site Redis caching

Repo: ghost-docker, verifying behavior against supported Ghost versions. Deps: S12 and
existing configuration, installer, backup, upgrade, and secret interfaces; independent
of S14 and S15. Follow the requirements below. Add `install --with redis` and the `redis`
profile for existing sites, with the service, version-aware Ghost cache wiring, private
network, healthchecks, credentials, resource policy, diagnostics, and enable/disable
steps. Keep Redis per-site even when shared infra exists. Default installs are
unchanged.

Measure before proposing a default: memory and start-up cost of the extra service, and
Ghost's response times with and without it, on a local install and a small production
site, on supported Ghost versions. Link the measurements from the proposal; a default
for production, and separately for local installs, is a later decision made from them.

Acceptance: `--with redis` installs, local and production, use Redis; default installs
start no Redis and behave as before; enabling and disabling it on an existing site keeps
operator overrides. Verify real cache reads/writes and invalidation, resource limits,
restart/outage/reconnect, upgrade/restore behavior, secret handling, and supported Ghost
version coverage. Verify two sites behind the shared Caddy do not share cache data or
expose Redis through its network, `ghost-ingress`. Specify cache rebuilding/persistence behavior
explicitly. Do not wire speculative traffic-analytics/ActivityPub consumers until their
released interfaces exist and their cache-versus-durable-state requirements are
established.

Ghost's in-memory cache remains the default. A default Redis would cost every site an
extra container; separate evidence is needed for production and local defaults, as
described above.

Use a pinned supported Redis image, private site networking with no published host port,
healthchecks, bounded memory, defined eviction/persistence settings, and credentials
handled through the established secret/config interfaces. Configure the actual cache
features and adapter schema supported by the selected Ghost image; review
`docs/codebase/internal-caching.md`, the built-in Redis adapter, and [Ghost's cache
documentation](https://docs.ghost.org/config#cache-adapters). Do not assume every older
supported image accepts the same cache configuration. Incompatible images must use a
documented supported configuration or fail preflight with the opt-out path, rather than
producing a broken default install.

For existing sites, document enabling it: add the profile, which the manager wires into
Ghost's cache configuration, preserving operator cache overrides and exact image pins.
Routine stack updates must not unexpectedly switch an existing cache backend. Disabling
Redis must also remove/revert generated cache configuration; do not stop it while
leaving Ghost pointed at it. Define/test startup ordering, runtime outage behavior,
reconnects, cache invalidation after upgrade/restore, and the effect of opting out. Do
not promise automatic runtime fallback unless the selected Ghost implementation actually
provides it.

Initial Redis use is rebuildable Ghost cache data. Explicitly document whether it is
persisted for warm restarts and whether backups exclude/rebuild it. Potential later
traffic-analytics/ActivityPub use is an extension point, not a claim of current Redis
support. Before wiring any such consumer, verify its released configuration contract and
distinguish disposable cache from durable queues/counters/salts/other state. Durable
state needs appropriate persistence, eviction, isolation, backup/restore, and upgrade
policy; separate instances when policies differ. Key prefixes or Redis logical DBs alone
do not isolate memory/eviction/durability policies. Redis remains per-site behind the
shared Caddy.
