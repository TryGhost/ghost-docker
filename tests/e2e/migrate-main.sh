#!/usr/bin/env bash
# Migration 0001-compose-profiles, against real containers: an installation
# of the released main layout moved onto this one by the served launcher.
#
#   tests/e2e/migrate-main.sh
#
# The installation is made as main's README made one: a git clone of the
# repository at GD_RELEASED_MAIN (origin/main until next-docker is merged
# into it; then main's last commit before that merge, S12 in
# docs/ghost-cli-replacement.md), `.env` and `caddy/Caddyfile` copied from the examples and
# edited, ActivityPub enabled, a custom route, a global options block, and a
# compose.override.yml. It runs the official `ghost:6-alpine` image, whose
# layout this release does not run. Then:
#
#   - an edited stack file, and a release image that cannot be pulled, stop
#     the migration before anything changes;
#   - Ghost never becoming healthy on the new layout stops the site, puts
#     main's files back, and the site starts again on them with its data;
#   - the migration through the served launcher, piped as from curl, keeps
#     the project, its volumes, credentials, data, Ghost's version, the
#     routes and the override, and the site answers through Caddy;
#   - running it again is an ordinary self-update with nothing to do.
#
# It pulls images, starts containers and publishes Caddy on two loopback
# ports. Caddy's own CA stands in for a real one (`local_certs`), so nothing
# asks an ACME server. Exits non-zero at the first check that fails.
set -euo pipefail

ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd -P)
REGISTRY=ghcr.io/tryghost/ghost-docker
# A version no real release has, so a published image is never mistaken for it.
RELEASE=v0.0.2-beta.1
IMAGE=$REGISTRY:$RELEASE
DOMAIN=ghost-e2e.test
HTTP_PORT=18080
HTTPS_PORT=18443
MAIN_REPOSITORY=${GD_MAIN_REPOSITORY:-https://github.com/TryGhost/ghost-docker.git}
RELEASED_MAIN=${GD_RELEASED_MAIN:-origin/main}

# shellcheck source=/dev/null
source "$ROOT/tests/e2e/lib.sh"
require_docker
for tool in git curl; do
    command -v "$tool" >/dev/null || {
        printf 'migrate-main.sh needs %s\n' "$tool" >&2
        exit 1
    }
done

work_dir migrate
S=$WORK/sites/main-site

teardown() {
    [[ -f $S/compose.yml ]] && docker compose --project-directory "$S" -f "$S/compose.yml" \
        --profile '*' down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1
    docker run --rm --user 0 --entrypoint rm -v "$WORK:/work" "$IMAGE" -rf /work/sites >/dev/null 2>&1
    docker rmi "$IMAGE" >/dev/null 2>&1
}

# served ARGS... -- the launcher as docker.ghost.org serves it, piped into bash
# in the site directory: no file beside it, so no checkout and no pin.
served() {
    run bash -c 'cd "$1" && GD_IMAGE="$2" bash -s -- "${@:4}" <"$3"' _ "$S" "$IMAGE" "$ROOT/ghost-docker" "$@"
}
ghost_id() { compose_in "$S" ps -q ghost; }
# Ghost has booted: main's compose.yml gives it no health check to wait for.
wait_for_ghost() {
    local waited=0
    until compose_in "$S" logs ghost 2>/dev/null | grep -q 'Ghost booted'; do
        ((waited < 300)) || fail "Ghost did not boot" "$(compose_in "$S" logs --tail 40 ghost 2>&1)"
        sleep 5
        waited=$((waited + 5))
    done
}
# Main's layout has no launcher to read the password through, so this is the
# site's own root_sql, with the password its .env was given.
root_sql() {
    compose_in "$S" exec -T -e MYSQL_PWD=e2e-root-password db mysql -uroot -N -B ghost -e "$1"
}
# https PATH -- through Caddy on the host's port, as a browser would ask.
https() {
    curl --silent --insecure --noproxy '*' --max-time 20 --header "Host: $DOMAIN" \
        --resolve "$DOMAIN:$HTTPS_PORT:127.0.0.1" "https://$DOMAIN:$HTTPS_PORT$1" || true
}

# --- The release, and main's installation -----------------------------------------

step "Build the release"
run docker build --quiet --file "$ROOT/manager/Dockerfile" --build-arg "GD_VERSION=$RELEASE" \
    --build-arg "GD_COMMIT=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || printf '')" --tag "$IMAGE" "$ROOT"
expect_status 0
ok "$IMAGE"

step "An installation of the released main layout, as its README made one"
mkdir -p "$WORK/sites"
run git clone --quiet "$MAIN_REPOSITORY" "$S"
expect_status 0
run git -C "$S" checkout --quiet --detach "$RELEASED_MAIN"
expect_status 0
cp "$S/.env.example" "$S/.env"
sed -i.bak \
    -e "s/^# COMPOSE_PROFILES=.*/COMPOSE_PROFILES=activitypub/" \
    -e "s/^DOMAIN=.*/DOMAIN=$DOMAIN/" \
    -e "s/^HTTP_PORT=.*/HTTP_PORT=$HTTP_PORT/" \
    -e "s/^HTTPS_PORT=.*/HTTPS_PORT=$HTTPS_PORT/" \
    -e "s/^DATABASE_ROOT_PASSWORD=.*/DATABASE_ROOT_PASSWORD=e2e-root-password/" \
    -e "s/^DATABASE_PASSWORD=.*/DATABASE_PASSWORD=e2e-app-pa\$\$word/" \
    -e "s/^# ACTIVITYPUB_TARGET=.*/ACTIVITYPUB_TARGET=activitypub:8080/" \
    -e "s/^mail__options__auth__pass=.*/mail__options__auth__pass=e2e-smtp-secret/" \
    "$S/.env"
rm "$S/.env.bak"
printf 'labs__publicAPI=true\n' >>"$S/.env"
# The example, with Caddy's own CA, and a route of the operator's own.
{
    printf '{\n\tlocal_certs\n}\n\n'
    sed 's|^\t# Default proxy everything else to Ghost|\thandle /e2e-custom {\n\t\trespond "custom route kept"\n\t}\n\n\t# Default proxy everything else to Ghost|' \
        "$S/caddy/Caddyfile.example"
} >"$S/caddy/Caddyfile"
cat >"$S/compose.override.yml" <<'EOF'
services:
  ghost:
    environment:
      e2e__override: kept
EOF
run compose_in "$S" up -d
expect_status 0
wait_for_ghost
project=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$(ghost_id)")
version=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$(ghost_id)" | sed -n 's/^GHOST_VERSION=//p')
root_sql 'CREATE TABLE e2e_marker (note varchar(64)); INSERT INTO e2e_marker VALUES ("kept")'
compose_in "$S" exec -T ghost sh -c 'printf kept >/var/lib/ghost/content/images/e2e-marker.txt'
[[ $(https /e2e-custom) == 'custom route kept' ]] || fail "main's custom route does not answer" "$(https /e2e-custom)"
docker volume inspect "${project}_caddy_data" >/dev/null || fail "no ${project}_caddy_data volume"
ok "$(git -C "$S" rev-parse --short HEAD) of main: project $project, Ghost $version on ghost:6-alpine, with ActivityPub, a custom route and an override"

# --- Refused before anything changes ------------------------------------------------

step "An edited stack file stops it before anything changes"
printf '# mine\n' >>"$S/compose.yml"
before=$(fingerprint "$S")
ghost_before=$(ghost_id)
served self-update
expect_status 1
expect_output 'these files of the stack were changed here'
expect_output 'compose\.yml'
expect_output 'Nothing has been changed'
[[ $(fingerprint "$S") == "$before" && $(ghost_id) == "$ghost_before" ]] || fail "a refused migration changed the site"
git -C "$S" checkout --quiet -- compose.yml
ok "refused, naming compose.yml"

step "An image the release cannot pull stops it before anything changes"
cp "$S/compose.override.yml" "$WORK/override.yml"
cat >>"$S/compose.override.yml" <<'EOF'
  e2e-unpullable:
    image: ghcr.io/tryghost/ghost-docker-e2e-does-not-exist:1
    profiles: [production]
EOF
before=$(fingerprint "$S")
served self-update
expect_status 1
expect_output "images could not be pulled"
expect_output 'Nothing has been changed'
[[ $(fingerprint "$S") == "$before" && $(ghost_id) == "$ghost_before" ]] || fail "a refused migration changed the site"
cp "$WORK/override.yml" "$S/compose.override.yml"
ok "refused while the site kept running"

step "--check says what it would do and changes nothing"
before=$(fingerprint "$S")
served self-update --check
expect_status 0
expect_output "would move this site onto $RELEASE"
expect_output "Ghost +$version"
[[ $(fingerprint "$S") == "$before" && $(ghost_id) == "$ghost_before" ]] || fail "--check changed the site"
ok "nothing changed"

# --- Failing after startup ---------------------------------------------------------

step "Ghost never healthy on the new layout: stopped, main's files back, data kept"
cat >>"$S/compose.override.yml" <<'EOF'
    healthcheck:
      test: [CMD, "false"]
      interval: 2s
      start_period: 0s
      start_interval: 2s
      retries: 1
EOF
before=$(fingerprint "$S")
served self-update
expect_status 1
expect_output 'The site needs you'
expect_output 'Nothing was loaded over them'
expect_output 'docker compose up -d'
# The new layout's MySQL 8.4 upgraded the database's files, which main's 8.0
# cannot open: main's layout starts again only on 8.4.
db_84=$(sed -n '/^  db:$/,/^    image:/s/^    image: //p' "$ROOT/compose.yml")
expect_output "cannot open them: first, in compose\\.override\\.yml, set the db service's image to ${db_84//./\\.}"
[[ $(fingerprint "$S") == "$before" ]] || fail "main's files were not put back" "$(diff <(printf '%s\n' "$before") <(fingerprint "$S") || true)"
[[ -z $(compose_in "$S" ps -q) ]] || fail "the migrated site was left running" "$(compose_in "$S" ps)"
ok "stopped, with main's files back"

# The operator's part: the snapshot and the backup are no longer needed, and
# main's layout runs the MySQL that upgraded its data, as the advice says.
rm -rf "$S/.ghost-docker-update" "$S/backups"
cp "$WORK/override.yml" "$S/compose.override.yml"
printf '  db:\n    image: %s\n' "$db_84" >>"$S/compose.override.yml"
run bash -c 'cd "$1" && docker compose up -d' _ "$S"
expect_status 0
wait_for_ghost
[[ $(docker inspect -f '{{.Config.Image}}' "$(compose_in "$S" ps -q db)") == "$db_84" ]] || fail "main's MySQL is not $db_84"
[[ $(root_sql 'SELECT note FROM e2e_marker') == kept ]] || fail "the marker row is gone"
[[ $(https /e2e-custom) == 'custom route kept' ]] || fail "main's site does not answer again"
ok "main's layout starts again on its data, on $db_84"

# --- The migration --------------------------------------------------------------------

step "The served launcher migrates it"
served self-update
expect_status 0
expect_output "Moved from the released main layout to $RELEASE"
expect_output 'with a certificate from Caddy Local Authority'
[[ $(setting "$S" COMPOSE_PROFILES) == production,activitypub ]] || fail "COMPOSE_PROFILES is $(setting "$S" COMPOSE_PROFILES)"
[[ $(setting "$S" COMPOSE_PROJECT_NAME) == "$project" ]] || fail "the project is $(setting "$S" COMPOSE_PROJECT_NAME)"
# shellcheck disable=SC2016 # a literal $, as Compose read it from main's .env
[[ $(setting "$S" DATABASE_PASSWORD) == 'e2e-app-pa$word' ]] || fail "the database password changed"
[[ $(setting "$S" URL) == "https://$DOMAIN" ]] || fail "URL is $(setting "$S" URL)"
[[ $(setting "$S" ghost.env mail__options__auth__pass) == e2e-smtp-secret ]] ||
    fail "the SMTP password did not move to ghost.env"
grep -q '^DOMAIN=' "$S/.env" && fail ".env still has DOMAIN"
grep -q 'local_certs' "$S/caddy/global/legacy.caddy" || fail "the global options were not carried"
grep -q 'import /etc/caddy/sites/legacy-snippets/ActivityPub' "$S/caddy/sites/site.caddy" ||
    fail "the routes do not import main's snippets" "$(cat "$S/caddy/sites/site.caddy")"
grep -q 'reverse_proxy activitypub:8080' "$S/caddy/sites/legacy-snippets/ActivityPub" ||
    fail "ActivityPub is not where main sent it" "$(cat "$S/caddy/sites/legacy-snippets/ActivityPub")"
cmp -s "$S/caddy/Caddyfile" "$ROOT/caddy/Caddyfile" || fail "caddy/Caddyfile is not the release's"
[[ -f $S/caddy/Caddyfile.local ]] || fail "the old Caddyfile was not kept"
running=$(docker inspect -f '{{.Config.Image}}' "$(ghost_id)")
[[ $running == "$(setting "$S" GHOST_IMAGE_REF)" && $running == ghost@sha256:* ]] || fail "Ghost runs $running"
now=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$(ghost_id)")
grep -qx "GHOST_VERSION=$version" <<<"$now" || fail "Ghost's version changed" "$now"
grep -qx 'e2e__override=kept' <<<"$now" || fail "the override does not reach Ghost" "$now"
grep -q 'DATABASE_ROOT_PASSWORD' <<<"$now" && fail "Ghost receives .env's root password"
[[ $(root_sql 'SELECT note FROM e2e_marker') == kept ]] || fail "the marker row is gone"
[[ $(compose_in "$S" exec -T ghost cat /home/ghost/content/images/e2e-marker.txt) == kept ]] || fail "the content is gone"
[[ $(https /e2e-custom) == 'custom route kept' ]] || fail "the custom route does not answer" "$(https /e2e-custom)"
[[ $(https /ghost/api/admin/site/) == *"\"url\":\"https://$DOMAIN/\""* ]] || fail "Ghost does not answer through Caddy"
docker volume inspect "${project}_caddy_data" >/dev/null || fail "Caddy's volume is not the site's"
[[ $(find "$S/backups" -mindepth 1 -maxdepth 1 -type d | wc -l) -eq 1 ]] || fail "there is not one backup"
[[ ! -e $S/.ghost-docker-update && ! -e $S/.ghost-docker.lock ]] || fail "the migration left its snapshot or lock"
[[ $(docker inspect -f '{{.Config.Image}}' "$(compose_in "$S" ps -q db)") == "$db_84" ]] || fail "MySQL is not $db_84"
[[ $(root_sql 'SELECT DISTINCT plugin FROM mysql.user') == caching_sha2_password ]] ||
    fail "accounts use other plugins than caching_sha2_password" "$(root_sql 'SELECT user, plugin FROM mysql.user')"
ok "Ghost $version on its next image, MySQL $db_84, project, volumes, data, routes and override kept"

# The advice's last part: the release's compose.yml names that MySQL itself.
cp "$WORK/override.yml" "$S/compose.override.yml"
run "$S/ghost-docker" --dir "$S" check
expect_status 0
ok "check passes"

step "Running it again is an ordinary self-update, with nothing to do"
before=$(fingerprint "$S")
served self-update
expect_status 0
expect_output "already runs $RELEASE"
[[ $(fingerprint "$S") == "$before" ]] || fail "a second run changed files"
ok "nothing to do"

passed "migrate-main.sh: all checks passed."
