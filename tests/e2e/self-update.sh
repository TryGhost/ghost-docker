#!/usr/bin/env bash
# Real updates between releases, against real containers.
#
#   tests/e2e/self-update.sh
#
# Five releases of the manager image are built from this checkout, tagged as
# the launcher names releases but never pushed: the first, a second that
# changes two stack files, a third whose compose.yml does not resolve, a
# fourth that migrates the database and the content, then never becomes
# healthy, and a fifth that is healthy. The first three run MySQL 8.0, as
# released sites do; the fourth and fifth run this checkout's MySQL 8.4, so
# updating to them upgrades the database's data directory, which 8.0 cannot
# read again. A local site installed from the first is updated to the second
# with one file edited, then refused a downgrade. A failure before startup
# restores the files; a failure after startup stops for operator recovery.
# A concurrent writer proves accepted posts survive until the operator chooses
# to restore the named backup, which puts the site back on MySQL 8.0.
#
# A production site with ActivityPub, installed from the second on MySQL 8.0
# with posts, an image and ActivityPub records, fails on the fourth, is
# restored onto 8.0, then moves to 8.4 with the fifth, keeping everything.
# Ghost, ActivityPub and its migrations sign in to 8.4 as the users 8.0
# created, also after MySQL restarts.
#
# A checkout: a copy of this checkout, as a git repository, is refused
# self-update, which is git's and Compose's there. Its backup records the
# commit checked out when it was taken, and restores only at that commit.
#
# It pulls images, starts containers, binds loopback ports, and for the
# production site ports 80 and 443 (it fails when something else holds them,
# or skips that site with GD_E2E_ALLOW_SKIP=1). Exits non-zero at the first
# check that fails, naming it.
set -euo pipefail

ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd -P)
REGISTRY=ghcr.io/tryghost/ghost-docker
# Versions no real release has, so a published image is never mistaken for these.
R1=v0.0.1-beta.1
R2=v0.0.1-beta.2
R3=v0.0.1-beta.3
R4=v0.0.1-beta.4
R5=v0.0.1-beta.5
# The MySQL released sites run, and main still does: what the first three
# releases pin, for the fourth and fifth to upgrade from.
MYSQL_80=mysql:8.0.46@sha256:7dcddc01f13bab2f15cde676d44d01f61fc9f99fe7785e86196dfc07d358ae2b
DOMAIN=ghost-e2e.test
# ActivityPub records of its own tables, which its migrations never write.
AP_SEED=$(
    cat <<'SQL'
INSERT INTO activitypub.sites (host, webhook_secret, ghost_pro) VALUES ('e2e-seed.example', 'kept-through-mysql-8.4', 0);
INSERT INTO activitypub.key_value (`key`, value) VALUES ('e2e-seed', '{"kept": "through MySQL 8.4"}');
SQL
)
AP_RECORDS=$(
    cat <<'SQL'
SELECT CONCAT_WS('|', host, webhook_secret, ghost_pro) FROM activitypub.sites WHERE host LIKE 'e2e-%' ORDER BY host;
SELECT CONCAT('key_value|', value) FROM activitypub.key_value WHERE `key` = 'e2e-seed';
SQL
)

# What this host cannot run fails the run, unless GD_E2E_ALLOW_SKIP=1.
# shellcheck source=/dev/null
source "$ROOT/tests/e2e/lib.sh"
require_docker
port_free() { ! (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
for tool in jq curl; do
    command -v "$tool" >/dev/null || {
        printf 'self-update.sh needs %s\n' "$tool" >&2
        exit 1
    }
done

# shellcheck disable=SC2034 # read by site.sh
OWNER_EMAIL=owner@example.com
# shellcheck disable=SC2034 # read by site.sh
OWNER_PASSWORD='Kept-through-an-update-2026!'
SETTING_KEY=updateE2e__marker
SETTING='kept through the update'

work_dir update
SITES=()
SITE=""
WRITER=""

teardown() {
    local site
    [[ -z $WRITER ]] || kill "$WRITER" 2>/dev/null
    for site in ${SITES[@]+"${SITES[@]}"}; do
        [[ -f $site/.env ]] && docker compose --project-directory "$site" -f "$site/compose.yml" \
            down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1
    done
    docker run --rm --user 0 --entrypoint rm -v "$WORK:/work" "$REGISTRY:$R1" -rf /work/sites >/dev/null 2>&1
    docker rmi "$REGISTRY:$R1" "$REGISTRY:$R2" "$REGISTRY:$R3" "$REGISTRY:$R4" "$REGISTRY:$R5" >/dev/null 2>&1
}

# The production site is reached as a browser reaches it: by its name, through
# Caddy on this host's port 443, trusting the test CA as a browser told to
# would. Local sites, on their loopback port, as site.sh reaches them.
base_of() {
    if [[ $1 == "${P:-}" ]]; then
        printf 'https://%s' "$DOMAIN"
    else
        printf 'http://localhost:%s' "$(setting "$1" GHOST_PORT)"
    fi
}
site_curl() { curl --disable --silent --insecure --noproxy '*' --resolve "$DOMAIN:443:127.0.0.1" "$@"; }
# db_image SITE -- the image the site's MySQL container runs.
db_image() { docker inspect -f '{{.Config.Image}}' "$(compose_in "$1" ps -q db)"; }

pinned() { sed -n 's/^readonly GD_PINNED_IMAGE="\(.*\)"$/\1/p' "$1/ghost-docker"; }
# The pin the manager writes for a local image: its repository digest where
# the image store gives local builds one (containerd's does), else its ID.
image_id() {
    local digest
    digest=$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$1" | grep "^$REGISTRY@" | head -1 || true)
    printf '%s\n' "${digest:-$(docker image inspect --format '{{.Id}}' "$1")}"
}
ghost_container() { compose_in "$1" ps -q ghost; }
# write_posts SITE FILE -- a client posting until killed: each title Ghost
# accepted (201) is appended to FILE.
write_posts() {
    local site=$1 accepted=$2 n=0 title status
    while :; do
        n=$((n + 1))
        title="written during the update $n"
        status=$(api "$site" POST posts/ --output /dev/null --write-out '%{http_code}' --max-time 5 \
            --header 'Content-Type: application/json' \
            --data "$(jq -cn --arg t "$title" '{posts: [{title: $t}]}')" 2>/dev/null || true)
        [[ $status != 201 ]] || printf '%s\n' "$title" >>"$accepted"
        sleep 0.5
    done
}

# A copy of this checkout's files, to build a release from or to make a clone of.
copy_tree() {
    mkdir -p "$1"
    (cd "$ROOT" && tar --exclude ./.git --exclude ./data --exclude '*/node_modules' \
        --exclude ./.env --exclude ./ghost.env --exclude ./.ghost-docker.json -cf - .) |
        (cd "$1" && tar -xf -)
}

build_release() {
    local version=$1 tree=$2 commit
    commit=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || printf '')
    run docker build --quiet --file "$tree/manager/Dockerfile" --build-arg "GD_VERSION=$version" \
        --build-arg "GD_COMMIT=$commit" --tag "$REGISTRY:$version" "$tree"
    expect_status 0
}

# --- Five releases ----------------------------------------------------------

step "Build five releases of the manager image"
db_84=$(sed -n '/^  db:$/,/^    image:/s/^    image: //p' "$ROOT/compose.yml")
[[ $db_84 == mysql:8.4.* ]] || fail "compose.yml's db image is $db_84, not MySQL 8.4"
copy_tree "$WORK/r1"
sed -i.bak "s|^    image: $db_84\$|    image: $MYSQL_80|" "$WORK/r1/compose.yml"
rm -f "$WORK/r1/compose.yml.bak"
grep -q "^    image: $MYSQL_80\$" "$WORK/r1/compose.yml" || fail "$R1's compose.yml does not pin $MYSQL_80"
build_release "$R1" "$WORK/r1"
cp -R "$WORK/r1" "$WORK/r2"
printf '# changed in %s\n' "$R2" >>"$WORK/r2/compose.ipv6.yml"
printf '# changed in %s\n' "$R2" >>"$WORK/r2/.env.example"
build_release "$R2" "$WORK/r2"
cp -R "$WORK/r1" "$WORK/r3"
cp "$WORK/r2/.env.example" "$WORK/r3/.env.example"
cp "$WORK/r2/compose.ipv6.yml" "$WORK/r3/compose.ipv6.yml"
# shellcheck disable=SC2016 # for Compose to interpolate
printf 'x-requires: ${GD_E2E_NO_SITE_HAS_THIS:?this release needs a setting no site has}\n' >>"$WORK/r3/compose.yml"
build_release "$R3" "$WORK/r3"
copy_tree "$WORK/r4"
cp "$WORK/r2/.env.example" "$WORK/r4/.env.example"
cp "$WORK/r2/compose.ipv6.yml" "$WORK/r4/compose.ipv6.yml"
# Ghost's health check fails at once, and gives up after one try.
perl -0pi -e 's/process\.exit\(r\.statusCode < 400 \? 0 : 1\)/process.exit(1)/; s/interval: 30s\n      timeout: 10s\n      start_period: 180s\n      start_interval: 5s\n      retries: 5/interval: 2s\n      timeout: 10s\n      start_period: 0s\n      start_interval: 2s\n      retries: 1/' "$WORK/r4/compose.yml"
# Before Ghost starts, a one-shot job migrates the database and the content,
# as a release's own migrations would.
cat >"$WORK/r4-migrate.yml" <<EOF
  e2e-migrate:
    image: $db_84
    restart: "no"
    profiles: [local, production]
    labels:
      <<: *site-labels
      org.ghost.docker.role: e2e-migrate
      org.ghost.docker.lifecycle: one-shot
    environment:
      MYSQL_PWD: \${DATABASE_ROOT_PASSWORD:?DATABASE_ROOT_PASSWORD is required}
    volumes:
      - \${UPLOAD_LOCATION:-./data/ghost}:/content
    entrypoint: [sh, -c]
    command:
      - >-
        mysql -h db -uroot \${DATABASE_NAME:-ghost}
        -e "UPDATE posts SET title = 'migrated by $R4'; CREATE TABLE e2e_migrated_by_r4 (id int)" &&
        printf 'migrated by $R4' >/content/images/migrated-by-r4.txt
    depends_on:
      db:
        condition: service_healthy
    networks:
      - ghost_network

EOF
MIGRATE=$WORK/r4-migrate.yml perl -0pi -e '
    s/(    depends_on:\n      db:\n        condition: service_healthy\n)/$1      e2e-migrate:\n        condition: service_completed_successfully\n/;
    open my $f, "<", $ENV{MIGRATE} or die; my $job = do { local $/; <$f> };
    s/(\n  db:\n)/\n$job  db:\n/;
' "$WORK/r4/compose.yml"
grep -q '^  e2e-migrate:$' "$WORK/r4/compose.yml" || fail "the migration job was not added for $R4"
cmp -s "$ROOT/compose.yml" "$WORK/r4/compose.yml" && fail "compose.yml was not changed for $R4"
build_release "$R4" "$WORK/r4"
copy_tree "$WORK/r5"
cp "$WORK/r2/.env.example" "$WORK/r5/.env.example"
cp "$WORK/r2/compose.ipv6.yml" "$WORK/r5/compose.ipv6.yml"
build_release "$R5" "$WORK/r5"
ok "$R1, $R2 (two stack files changed), $R3 (compose.yml does not resolve) on MySQL 8.0; $R4 (migrates, then Ghost never healthy), $R5 on $db_84"

# --- Image mode ------------------------------------------------------------------

step "A local site, installed from the first"
new_site update-image
S=$SITE
cp "$ROOT/ghost-docker" "$WORK/launcher"
run env GD_IMAGE="$REGISTRY:$R1" "$WORK/launcher" --dir "$S" install --local --no-prompt
expect_status 0
[[ $(pinned "$S") == "$(image_id "$REGISTRY:$R1")" ]] || fail "the launcher is pinned to $(pinned "$S")"
ghost_pin=$(setting "$S" GHOST_IMAGE_REF)
port=$(setting "$S" GHOST_PORT)
ok "$R1, Ghost $ghost_pin on 127.0.0.1:$port"

step "--check says what would change, and changes nothing"
printf '# mine\n' >>"$S/.env.example"
before=$(fingerprint "$S")
run "$S/ghost-docker" --dir "$S" self-update --check --to "$R2"
expect_status 0
expect_output "This site runs $R1\\. This release is $R2\\."
expect_output 'compose\.ipv6\.yml: replaced'
expect_output '\.env\.example: edited, kept'
[[ $(fingerprint "$S") == "$before" ]] || fail "--check changed files"
ok "an update is available"

step "Updated to the second, keeping the edited file"
ghost_before=$(ghost_container "$S")
run "$S/ghost-docker" --dir "$S" self-update --to "$R2"
expect_status 0
expect_output "Updated from $R1 to $R2"
[[ $(setting "$S" GHOST_IMAGE_REF) == "$ghost_pin" ]] || fail "the Ghost pin changed"
running=$(docker inspect -f '{{.Config.Image}}' "$(ghost_container "$S")")
[[ $running == "$ghost_pin" ]] || fail "Ghost runs $running, not $ghost_pin"
[[ $(pinned "$S") == "$(image_id "$REGISTRY:$R2")" ]] || fail "the launcher was not re-pinned: $(pinned "$S")"
records "$S" version "$R2" || fail "the metadata does not record $R2" "$(cat "$S/.ghost-docker.json")"
cmp -s "$S/compose.ipv6.yml" "$WORK/r2/compose.ipv6.yml" || fail "the untouched compose.ipv6.yml was not replaced"
grep -qx '# mine' "$S/.env.example" || fail "the edited .env.example was replaced"
cmp -s "$S/.env.example.new" "$WORK/r2/.env.example" || fail ".env.example.new is not the release's"
[[ ! -e $S/.ghost-docker-update && ! -e $S/.ghost-docker.lock ]] || fail "the update left its snapshot or lock"
[[ $(http_status "$port") == 200 ]] || fail "the site does not answer on 127.0.0.1:$port"
[[ -n $ghost_before ]] || fail "Ghost was not running before"
ok "Ghost pin unchanged, launcher re-pinned, .env.example kept with .env.example.new beside it"

run "$S/ghost-docker" --dir "$S" check
expect_status 0
ok "check passes"

step "A downgrade is refused"
before=$(fingerprint "$S")
run "$S/ghost-docker" --dir "$S" self-update --to "$R1"
expect_status 1
expect_output "runs $R2, which is newer than $R1"
[[ $(fingerprint "$S") == "$before" ]] || fail "a refused downgrade changed files"
ok "and nothing changed"

step "A release whose configuration does not validate is put back before services change"
before=$(fingerprint "$S")
ghost_before=$(ghost_container "$S")
run "$S/ghost-docker" --dir "$S" self-update --to "$R3"
expect_status 1
expect_output 'Compose cannot resolve the project with this release'
expect_output "Restored: the site is back on $R2, with its files as they were\\. Its services were not changed; ghost, stopped for the update, is running again\\."
[[ $(fingerprint "$S") == "$before" ]] || fail "the files were not put back" "$(diff <(printf '%s\n' "$before") <(fingerprint "$S"))"
[[ $(ghost_container "$S") == "$ghost_before" ]] || fail "the Ghost container was replaced"
[[ $(pinned "$S") == "$(image_id "$REGISTRY:$R2")" ]] || fail "the launcher was re-pinned by a failed update"
[[ $(http_status "$port") == 200 ]] || fail "the site does not answer on 127.0.0.1:$port"
ok "the previous files are back, and the same Ghost container still answers"

step "Give the site an owner, a post, an image and a setting"
BASE=$(base_of "$S")
make_owner "$S" "Update Tester" "Update e2e"
run "$S/ghost-docker" --dir "$S" config set ghost.env "$SETTING_KEY" "$SETTING"
expect_status 0
# Signing in from a new session would otherwise ask for a code by email.
run "$S/ghost-docker" --dir "$S" config set ghost.env security__staffDeviceVerification false
expect_status 0
compose_in "$S" up --detach --wait ghost >/dev/null 2>&1 || fail "Ghost did not start again"
sign_in "$S"
body=$(api "$S" POST posts/ --header 'Content-Type: application/json' \
    --data '{"posts": [{"title": "Kept through the update", "status": "published"}]}')
jq -e '.posts[0].id' <<<"$body" >/dev/null 2>&1 || fail "creating a post failed" "$body"
# shellcheck disable=SC2016 # expanded by the container's shell
compose_in "$S" exec -T --user ghost ghost sh -c \
    'mkdir -p "$GHOST_CONTENT/images/2026/10" && printf "kept image" >"$GHOST_CONTENT/images/2026/10/marker.png"' ||
    fail "writing the image failed"
seeded=$(post_titles "$S")
grep -qx 'Kept through the update' <<<"$seeded" || fail "the post does not read back" "$seeded"
ok "an owner, $(wc -l <<<"$seeded" | tr -d ' ') posts, images/2026/10/marker.png and $SETTING_KEY"

step "A release that migrates, then never becomes healthy, is stopped for the operator, who restores the backup"
before=$(fingerprint "$S")
backups_before=$(find "$S/backups" -mindepth 1 -maxdepth 1 -type d -not -name '.*' | sort)
accepted=$WORK/accepted
: >"$accepted"
write_posts "$S" "$accepted" &
WRITER=$!
run "$S/ghost-docker" --dir "$S" self-update --to "$R4"
kill "$WRITER" 2>/dev/null
wait "$WRITER" 2>/dev/null || true
WRITER=""
expect_status 1
expect_output 'images +pulled, while the site kept running'
expect_output 'did not start and become healthy'
expect_output 'The site needs you\.'
expect_output 'Ghost may have accepted writes, since the backup'
expect_output "The files are $R2's again\\."
expect_output 'restore --yes backups/'
[[ $(pinned "$S") == "$(image_id "$REGISTRY:$R2")" ]] || fail "the launcher was re-pinned by a failed update"
records "$S" version "$R2" || fail "the metadata does not record $R2" "$(cat "$S/.ghost-docker.json")"
[[ -z $(compose_in "$S" ps -q ghost) ]] || fail "the release's Ghost is still running"
[[ -e $S/.ghost-docker-update/files/.env && ! -e $S/.ghost-docker.lock ]] || fail "the update did not keep its snapshot, or left its lock"
# MySQL 8.4 upgraded the data directory when it started, so $R2's MySQL 8.0
# cannot start on it: the "start the previous release" way is closed.
compose_in "$S" up --detach --wait --wait-timeout 60 db >/dev/null 2>&1 &&
    fail "MySQL 8.0 started on the data MySQL 8.4 upgraded"
said=$(compose_in "$S" logs db 2>&1)
grep -q 'Cannot downgrade from 804[0-9]* to 80' <<<"$said" || fail "MySQL 8.0 did not refuse the upgraded data" "$said"
# Nothing was loaded over the data: what the release migrated, and every
# post it accepted, is still there for the operator to keep or discard, as
# MySQL 8.4 reads it.
printf 'services:\n  db:\n    image: %s\n' "$db_84" >"$WORK/db-84.yml"
compose_in "$S" -f "$WORK/db-84.yml" up --detach --wait db >/dev/null 2>&1 || fail "MySQL 8.4 did not start for a look"
[[ -n $(root_sql "$S" "SHOW TABLES LIKE 'e2e_migrated_by_r4'") ]] || fail "the release's migration was undone without the operator"
left=$(root_sql "$S" "SELECT title FROM posts")
compose_in "$S" stop db >/dev/null 2>&1
ok "$R2's files and launcher again, the services stopped, the data as the release left it, which 8.0 refuses"

# The operator's choice: the backup the update named, discarding what the release did.
backup=$(sed -n 's/^ *\.\/ghost-docker restore --yes \(backups\/[^ ]*\)$/\1/p' <<<"$OUT" | head -1)
[[ -n $backup ]] || fail "the update did not name the backup to restore" "$OUT"
run "$S/ghost-docker" --dir "$S" restore --yes "$backup"
expect_status 0
rm -rf "$S/.ghost-docker-update"
[[ $(fingerprint "$S") == "$before" ]] || fail "the files are not as before the update" "$(diff <(printf '%s\n' "$before") <(fingerprint "$S"))"
[[ $(http_status "$port") == 200 ]] || fail "the site does not answer on 127.0.0.1:$port"
[[ $(db_image "$S") == "$MYSQL_80" ]] || fail "MySQL runs $(db_image "$S"), not $MYSQL_80"
ok "restored from $backup onto MySQL 8.0, and the site answers"

sign_in "$S"
titles=$(post_titles "$S")
grep -q 'migrated by' <<<"$titles" && fail "the migration's change to the posts was kept" "$titles"
[[ -z $(root_sql "$S" "SHOW TABLES LIKE 'e2e_migrated_by_r4'") ]] || fail "the migration's table was kept"
[[ ! -e $S/data/ghost/images/migrated-by-r4.txt ]] || fail "the migration's content was kept"
[[ $(curl --disable --silent --noproxy '*' --max-time 30 "$BASE/content/images/2026/10/marker.png") == 'kept image' ]] ||
    fail "the image is not served as it was"
ok "the migration's records, table and content are gone; the image is served"

# Each post Ghost accepted is in the backup the operator restored, or, accepted
# by the release after it started, was in the data the update left for them.
missing=$(comm -23 <(sort -u "$accepted") <(printf '%s\n%s\n' "$titles" "$left" | sort -u))
[[ -z $missing ]] || fail "posts Ghost accepted during the update were lost before the operator chose" "$missing"
grep -qx 'Kept through the update' <<<"$titles" || fail "the seeded post was lost" "$titles"
ok "each of the $(wc -l <"$accepted" | tr -d ' ') posts Ghost accepted during the update was kept until the operator chose"

step "The backup that update took restores the site, its records, configuration and images"
backup=$(comm -13 <(printf '%s\n' "$backups_before") \
    <(find "$S/backups" -mindepth 1 -maxdepth 1 -type d -not -name '.*' | sort) | tail -1)
[[ -n $backup ]] || fail "the update left no backup"
# Changed after the backup, for the restore to put back.
run "$S/ghost-docker" --dir "$S" config set ghost.env "$SETTING_KEY" 'changed after the backup'
expect_status 0
api "$S" POST posts/ --header 'Content-Type: application/json' \
    --data '{"posts": [{"title": "Written after the backup"}]}' >/dev/null
run "$S/ghost-docker" --dir "$S" restore --yes "$backup"
expect_status 0
[[ $(setting "$S" GHOST_IMAGE_REF) == "$ghost_pin" ]] || fail "the Ghost pin is not $ghost_pin"
running=$(docker inspect -f '{{.Config.Image}}' "$(ghost_container "$S")")
[[ $running == "$ghost_pin" ]] || fail "Ghost runs $running, not $ghost_pin"
[[ $(pinned "$S") == "$(image_id "$REGISTRY:$R2")" ]] || fail "the launcher is not pinned to $R2"
records "$S" version "$R2" || fail "the metadata does not record $R2" "$(cat "$S/.ghost-docker.json")"
[[ $("$S/ghost-docker" --dir "$S" config get ghost.env "$SETTING_KEY" 2>/dev/null) == "$SETTING" ]] ||
    fail "ghost.env does not hold $SETTING_KEY as backed up"
[[ $(compose_in "$S" exec -T ghost printenv "$SETTING_KEY") == "$SETTING" ]] ||
    fail "Ghost does not run with $SETTING_KEY as backed up"
sign_in "$S"
restored=$(post_titles "$S")
grep -qx 'Kept through the update' <<<"$restored" || fail "the seeded post was not restored" "$restored"
grep -q 'Written after the backup' <<<"$restored" && fail "a post written after the backup is there" "$restored"
grep -q 'migrated by' <<<"$restored" && fail "the migration's change is there" "$restored"
[[ $(curl --disable --silent --noproxy '*' --max-time 30 "$BASE/content/images/2026/10/marker.png") == 'kept image' ]] ||
    fail "the image is not served as backed up"
[[ $(http_status "$port") == 200 ]] || fail "the site does not answer on 127.0.0.1:$port"
ok "Ghost $ghost_pin, the launcher on $R2, $SETTING_KEY and the posts and image as backed up"

# --- A production site with ActivityPub, from MySQL 8.0 to 8.4 ---------------------

# expect_content SITE -- the post, the image and ActivityPub's records, as
# seeded, on a running site.
expect_content() {
    local site=$1 body
    sign_in "$site"
    body=$(post_titles "$site")
    grep -qx 'Kept through MySQL 8.4' <<<"$body" || fail "the post is not there" "$body"
    [[ $(site_curl --max-time 30 "$(base_of "$site")/content/images/2026/10/marker.png") == 'kept image' ]] ||
        fail "the image is not served through Caddy"
    body=$(root_sql "$site" "$AP_RECORDS")
    [[ $body == "$AP_EXPECTED" ]] ||
        fail "ActivityPub's records are not as seeded" "$(printf 'expected:\n%s\nfound:\n%s' "$AP_EXPECTED" "$body")"
    [[ $(root_sql "$site" "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'activitypub'") == "$AP_TABLES" ]] ||
        fail "the activitypub database does not have its $AP_TABLES tables"
    body=$(compose_in "$site" ps --all --format '{{.Service}} {{.State}} {{.ExitCode}}')
    grep -qx 'activitypub running 0' <<<"$body" || fail "ActivityPub is not running" "$body"
    grep -qx 'activitypub-migrate exited 0' <<<"$body" || fail "ActivityPub's migrations did not complete" "$body"
}

step "A production site with ActivityPub, installed from the second, on MySQL 8.0"
if port_free 80 && port_free 443; then
    new_site update-production
    P=$SITE
    # Caddy's own CA for the name: a test fixture standing in for a real domain's.
    mkdir -p "$P/caddy/global"
    printf 'local_certs\n' >"$P/caddy/global/test-ca.caddy"
    run env GD_IMAGE="$REGISTRY:$R2" "$WORK/launcher" --dir "$P" install --domain "$DOMAIN" --with activitypub --no-prompt
    expect_status 0
    [[ $(db_image "$P") == "$MYSQL_80" ]] || fail "MySQL runs $(db_image "$P"), not $MYSQL_80"
    make_owner "$P" "Update Tester" "Update e2e"
    run "$P/ghost-docker" --dir "$P" config set ghost.env security__staffDeviceVerification false
    expect_status 0
    compose_in "$P" up --detach --wait ghost >/dev/null 2>&1 || fail "Ghost did not start again"
    sign_in "$P"
    body=$(api "$P" POST posts/ --header 'Content-Type: application/json' \
        --data '{"posts": [{"title": "Kept through MySQL 8.4", "status": "published"}]}')
    jq -e '.posts[0].id' <<<"$body" >/dev/null 2>&1 || fail "creating a post failed" "$body"
    # shellcheck disable=SC2016 # expanded by the container's shell
    compose_in "$P" exec -T --user ghost ghost sh -c \
        'mkdir -p "$GHOST_CONTENT/images/2026/10" && printf "kept image" >"$GHOST_CONTENT/images/2026/10/marker.png"' ||
        fail "writing the image failed"
    AP_TABLES=$(root_sql "$P" "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'activitypub'")
    [[ $AP_TABLES -gt 0 ]] || fail "ActivityPub's migrations created no tables"
    root_sql "$P" "$AP_SEED" || fail "seeding ActivityPub's records failed"
    AP_EXPECTED=$(root_sql "$P" "$AP_RECORDS")
    grep -qx 'e2e-seed.example|kept-through-mysql-8.4|0' <<<"$AP_EXPECTED" ||
        fail "ActivityPub's records do not read back as seeded" "$AP_EXPECTED"
    # MySQL 8.4 turns mysql_native_password off: every account must use another.
    plugins=$(root_sql "$P" "SELECT DISTINCT plugin FROM mysql.user")
    [[ $plugins == caching_sha2_password ]] || fail "MySQL 8.0 created accounts with other plugins" "$plugins"
    expect_content "$P"
    ok "Ghost $(compose_in "$P" exec -T ghost printenv GHOST_VERSION) on $MYSQL_80, a post, an image, $AP_TABLES ActivityPub tables with records; every account on caching_sha2_password"

    step "Its update to MySQL 8.4 that never becomes healthy is restored onto 8.0"
    run "$P/ghost-docker" --dir "$P" self-update --to "$R4"
    expect_status 1
    expect_output 'did not start and become healthy'
    expect_output 'The site needs you\.'
    backup=$(sed -n 's/^ *\.\/ghost-docker restore --yes \(backups\/[^ ]*\)$/\1/p' <<<"$OUT" | head -1)
    [[ -n $backup ]] || fail "the update did not name the backup to restore" "$OUT"
    run "$P/ghost-docker" --dir "$P" restore --yes "$backup"
    expect_status 0
    rm -rf "$P/.ghost-docker-update"
    [[ $(db_image "$P") == "$MYSQL_80" ]] || fail "MySQL runs $(db_image "$P"), not $MYSQL_80"
    records "$P" version "$R2" || fail "the metadata does not record $R2" "$(cat "$P/.ghost-docker.json")"
    expect_content "$P"
    ok "back on $R2 and $MYSQL_80 from $backup, with the post, the image and ActivityPub's records"

    step "Updated to the fifth, moving MySQL to 8.4 with the posts and ActivityPub's records"
    run "$P/ghost-docker" --dir "$P" self-update --to "$R5"
    expect_status 0
    expect_output "Updated from $R2 to $R5"
    [[ $(db_image "$P") == "$db_84" ]] || fail "MySQL runs $(db_image "$P"), not $db_84"
    [[ $(root_sql "$P" "SELECT VERSION()") == 8.4.* ]] || fail "the server is $(root_sql "$P" "SELECT VERSION()")"
    expect_content "$P"
    run "$P/ghost-docker" --dir "$P" check
    expect_status 0
    ok "$db_84 runs the data 8.0 wrote; the post, the image and ActivityPub's records are there; check passes"

    step "After MySQL 8.4 restarts, Ghost, ActivityPub and its migrations sign in again"
    # A restart empties MySQL's cache of caching_sha2_password logins; the db
    # health check's login, over TLS, fills it again before the others connect,
    # as on every start of a real site.
    compose_in "$P" restart db >/dev/null 2>&1 || fail "MySQL did not restart"
    compose_in "$P" up --detach --wait db >/dev/null 2>&1 || fail "MySQL did not become healthy again"
    compose_in "$P" restart activitypub ghost >/dev/null 2>&1 || fail "Ghost and ActivityPub did not restart"
    compose_in "$P" up --detach --wait ghost >/dev/null 2>&1 || fail "Ghost did not become healthy again"
    run compose_in "$P" run --rm --no-deps activitypub-migrate
    expect_status 0
    expect_content "$P"
    run "$P/ghost-docker" --dir "$P" check
    expect_status 0
    ok "Ghost serves the post, ActivityPub runs, its migrations run again, and check passes"
    compose_in "$P" down --volumes --timeout 5 >/dev/null 2>&1
else
    skip "something on this host already holds 80 or 443"
fi

# --- A checkout ------------------------------------------------------------------

step "A checkout is refused self-update"
new_site update-clone
C=$SITE
copy_tree "$C"
# With none of this machine's git configuration: a person's commit signing
# would otherwise fail the fixture's commits.
git_c() {
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
        git -C "$C" -c user.name=e2e -c user.email=e2e@example.com "$@"
}
git_c init --quiet
git_c add --all
git_c commit --quiet --message installed
installed=$(git_c rev-parse HEAD)
run env -u GD_IMAGE "$C/ghost-docker" --dir "$C" install --local --no-prompt
expect_status 0
clone_port=$(setting "$C" GHOST_PORT)
grep -q '"commit"' "$C/.ghost-docker.json" && fail "the metadata records a commit" "$(cat "$C/.ghost-docker.json")"
before=$(fingerprint "$C")
run env -u GD_IMAGE "$C/ghost-docker" --dir "$C" self-update
expect_status 1
expect_output 'self-update updates only a site installed'
expect_output 'docker compose up -d --wait'
[[ $(fingerprint "$C") == "$before" ]] || fail "a refused update changed files"
[[ $(git_c rev-parse HEAD) == "$installed" ]] || fail "a refused update moved the checkout"
ok "with the git and Compose steps, before anything changed"

step "A checkout's backup records the commit it was taken at"
printf '\n' >>"$C/README.md"
git_c commit --quiet --all --message later
later=$(git_c rev-parse HEAD)
run env -u GD_IMAGE "$C/ghost-docker" --dir "$C" backup
expect_status 0
backup=$(find "$C/backups" -mindepth 1 -maxdepth 1 -type d -not -name '.*' | sort | tail -1)
grep -q "\"commit\": \"$later\"" "$backup/manifest.json" || fail "the manifest does not record $later" "$(cat "$backup/manifest.json")"
ok "at ${later:0:12}, not the ${installed:0:12} it was installed at"

step "A compose.yml whose MySQL bump is not applied is refused a backup"
sed -i.bak 's/image: mysql:8\.[0-9]*\.[0-9]*@sha256:[0-9a-f]*/image: mysql:8.4.0/' "$C/compose.yml"
rm -f "$C/compose.yml.bak"
grep -q 'image: mysql:8.4.0$' "$C/compose.yml" || fail "compose.yml's MySQL was not changed"
before=$(find "$C/backups" -mindepth 1 -maxdepth 1 | sort)
run env -u GD_IMAGE "$C/ghost-docker" --dir "$C" backup
expect_status 1
expect_output 'the site runs other images than its configuration names'
expect_output 'db runs mysql:8\.4\.[0-9]+@sha256:[0-9a-f]+, and the configuration names mysql:8\.4\.0'
[[ $(find "$C/backups" -mindepth 1 -maxdepth 1 | sort) == "$before" ]] || fail "a refused backup left something in backups/"
git_c checkout --quiet compose.yml
ok "before anything was captured, naming what runs and what is configured"

step "It restores over its site only at that commit"
git_c checkout --quiet --detach "$installed"
run env -u GD_IMAGE "$C/ghost-docker" --dir "$C" restore --yes "$backup"
expect_status 1
expect_output "Check that commit out first: git checkout $later"
git_c checkout --quiet --detach "$later"
run env -u GD_IMAGE "$C/ghost-docker" --dir "$C" restore --yes "$backup"
expect_status 0
[[ $(http_status "$clone_port") == 200 ]] || fail "the restored site does not answer on 127.0.0.1:$clone_port"
ok "refused at ${installed:0:12}, restored at ${later:0:12}"

passed 'All checks passed.'
