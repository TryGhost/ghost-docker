#!/usr/bin/env bash
# Ghost's nightly channel, against real nightly builds (docs/configuration.md#ghost-channel).
#
#   tests/e2e/ghost-nightly.sh
#
# A local site with the upgrade supervisor is installed on an older nightly
# build of main's major, chosen by a date tag: its major's (6-20261015) when
# Hub holds an older one, else main's (20261015), as a site installed before
# major tags existed was. Either way the site follows its major's tag (6),
# read from the version it runs: the supervisor offers that tag's build
# one-click, though both may report the same version, and a request made by
# hand moves the site to it across whatever migrations main has gained since.
# update then has nothing newer.
#
# main's major is the major tag on latest's build. A nightly can be published
# while it runs, so it never assumes that tag is the build it saw at the
# start: the site must move off the build it started on, and once there,
# update must agree with whatever the tag is by then.
#
# It pulls images, starts containers and binds a loopback port. Exits non-zero
# at the first check that fails, naming it.
set -euo pipefail

ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd -P)
MANAGER=ghost-docker:e2e-ghost-nightly

# shellcheck source=/dev/null
source "$ROOT/tests/e2e/lib.sh"
require_docker
for tool in jq curl; do
    command -v "$tool" >/dev/null || {
        printf 'ghost-nightly.sh needs %s\n' "$tool" >&2
        exit 1
    }
done

work_dir nightly
S=$WORK/site

teardown() {
    [[ -f $S/.env ]] && docker compose --project-directory "$S" -f "$S/compose.yml" \
        --profile '*' down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1
    docker run --rm --user 0 --entrypoint rm -v "$WORK:/work" "$MANAGER" -rf /work/site >/dev/null 2>&1
    docker rmi "$MANAGER" >/dev/null 2>&1
}
# The supervisor's last words, with a failure, and which build of the site's
# major tag the daemon holds against what Docker Hub and the CI mirror name:
# the supervisor pulls through the daemon, so a mirror serving an older tag
# offers nothing.
on_fail() {
    [[ ! -f $S/.env ]] || docker compose --project-directory "$S" -f "$S/compose.yml" \
        logs --no-color --tail 60 supervisor >&2 2>&1 || true
    {
        printf -- '--- ghost/nightly images on this host ---\n'
        docker images --digests --format '{{.Tag}} {{.Digest}} {{.ID}} {{.CreatedAt}}' ghost/nightly || true
        local hub hub_digest mirror
        hub=$(curl --silent --max-time 30 --write-out '\n%{http_code}' \
            "https://hub.docker.com/v2/repositories/ghost/nightly/tags/${TRACK:-latest}" || true)
        hub_digest=$(jq -r '.digest // empty' <<<"${hub%$'\n'*}" 2>/dev/null || true)
        printf 'Docker Hub %s: %s\n' "${TRACK:-latest}" "${hub_digest:-no digest, HTTP ${hub##*$'\n'}}"
        for mirror in $(docker info --format '{{range .RegistryConfig.Mirrors}}{{.}} {{end}}' 2>/dev/null); do
            printf '%s %s: %s\n' "$mirror" "${TRACK:-latest}" "$(curl --silent --head --max-time 30 \
                -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json' \
                "${mirror%/}/v2/ghost/nightly/manifests/${TRACK:-latest}" |
                tr -d '\r' | awk 'NR == 1 { status = $2 } tolower($1) == "docker-content-digest:" { digest = $2 }
                    END { print (digest != "" ? digest : status != "" ? "no digest, HTTP " status : "no answer") }' || true)"
        done
    } >&2
}

gd() { "$S/ghost-docker" --dir "$S" "$@"; }
# shellcheck source=supervisor-api.sh
source "$ROOT/tests/e2e/supervisor-api.sh"
wait_for() {
    local want=$1 seconds=$2 got=''
    shift 2
    for ((tick = 0; tick < seconds; tick += 2)); do
        got=$("$@" || true)
        [[ $got == "$want" ]] && return 0
        sleep 2
    done
    fail "waited ${seconds}s for $* to be $want; it is ${got:-nothing}"
}

tag_digest() {
    curl --silent --fail --max-time 30 \
        "https://hub.docker.com/v2/repositories/ghost/nightly/tags/$1" | jq -r '.digest'
}

step "Choose an older nightly build of main's major"
# The tags, newest first: main's major is the major tag on latest's build. The
# build to start from is the newest date tag not on latest's build: of that
# major (6-20261015) first, else of main (20261015). The major's own date tags
# begin only with the first build that was tagged by major.
tags=$(curl --silent --fail --max-time 30 \
    'https://hub.docker.com/v2/repositories/ghost/nightly/tags?page_size=50&ordering=last_updated' |
    jq -r '.results[].name')
latest_digest=$(tag_digest latest)
TRACK=""
# A major is 1-4 digits, as manager/src/ghost.ts's NIGHTLY_TAG has it; a date tag
# (20261015) is on latest's build too and must not be taken for one.
for tag in $(grep -E '^[1-9][0-9]{0,3}$' <<<"$tags" || true); do
    if [[ $(tag_digest "$tag") == "$latest_digest" ]]; then
        TRACK=$tag
        break
    fi
done
[[ -n $TRACK ]] || fail "no major tag (6, 7) is on latest's build: are major tags published yet?" "$tags"
FROM=""
for tag in $(grep -E "^$TRACK-[0-9]{8}\$" <<<"$tags" || true) \
    $(grep -E '^[0-9]{8}$' <<<"$tags" || true); do
    if [[ $(tag_digest "$tag") != "$latest_digest" ]]; then
        FROM=$tag
        break
    fi
done
[[ -n $FROM ]] || fail "no nightly build of Ghost $TRACK older than latest was found" "$tags"
ok "main is Ghost $TRACK; starting from $FROM"

step "Build the manager image from this checkout"
commit=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || printf '')
run docker build --quiet --file "$ROOT/manager/Dockerfile" --build-arg GD_VERSION=checkout \
    --build-arg "GD_COMMIT=$commit" --tag "$MANAGER" "$ROOT"
expect_status 0
ok "$MANAGER"

step "A local site on nightly $FROM, with the supervisor"
mkdir -p "$S"
run env GD_IMAGE="$MANAGER" "$ROOT/ghost-docker" --dir "$S" install --local --ghost-channel nightly \
    --version "$FROM" --with supervisor --no-prompt
expect_status 0
grep -qE 'Channel +nightly' <<<"$OUT" ||
    fail "the summary does not say the site is on the nightly channel" "$OUT"
PROJECT=$(setting "$S" COMPOSE_PROJECT_NAME)
[[ $(setting "$S" GHOST_IMAGE) == ghost/nightly ]] || fail "GHOST_IMAGE is not ghost/nightly"
[[ $(setting "$S" GHOST_IMAGE_REF) == ghost/nightly@sha256:* ]] || fail "the build is not pinned by digest"
from_version=$(compose_in "$S" exec -T ghost printenv GHOST_VERSION)
from_ref=$(setting "$S" GHOST_IMAGE_REF)
# A main date tag from before main moved majors is of the older major, which
# no longer follows latest: the site would then have nothing to be offered.
[[ ${from_version%%.*} == "$TRACK" ]] ||
    fail "$FROM is Ghost $from_version, not a build of Ghost $TRACK" "$tags"
ok "Ghost $from_version, $from_ref"

step "The supervisor offers the newest build of Ghost $TRACK one-click"
wait_for ready 300 availability
to=$(await_offered_ghost 300) || fail "no one-click nightly update is offered" "$(status_json)"
ok "Ghost $to"

step "A request made by hand moves the site to it"
run request_update "$to"
[[ ${OUT%% *} == 202 ]] || fail "the request was not accepted" "$OUT"
id=$(jq -r '.id' <<<"${OUT#* }")
wait_for "done" 900 job_state "$id"
[[ $(compose_in "$S" exec -T ghost printenv GHOST_VERSION) == "$to" ]] || fail "Ghost is not $to"
to_ref=$(setting "$S" GHOST_IMAGE_REF)
[[ $to_ref == ghost/nightly@sha256:* && $to_ref != "$from_ref" ]] ||
    fail "the site did not move off $from_ref" "$to_ref"
run gd check
expect_status 0
ok "Ghost $to, $to_ref; check passes"

step "update agrees with ghost/nightly:$TRACK"
track_now=$(tag_digest "$TRACK")
run gd update --check
expect_status 0
grep -q "ghost/nightly:$TRACK is Ghost" <<<"$OUT" ||
    fail "update --check did not follow ghost/nightly:$TRACK" "$OUT"
if [[ "ghost/nightly@$track_now" == "$to_ref" ]]; then
    grep -q 'It is up to date' <<<"$OUT" || fail "update offered something past :$TRACK" "$OUT"
    ok "nothing newer than :$TRACK"
else
    # Published since the job's discovery: a newer build is the right answer.
    grep -q 'An update is available' <<<"$OUT" ||
        fail ":$TRACK moved to $track_now, and update --check does not offer it" "$OUT"
    ok ":$TRACK moved on during the run, and update --check offers it"
fi

passed 'All checks passed.'
