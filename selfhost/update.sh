#!/usr/bin/env bash
# Update Etude to the newest upstream release, or to the release given.
#   ./update.sh            # the newest release (a vX.Y.Z tag)
#   ./update.sh v3.8.13    # a specific release
# While pin.env names a branch, it builds that branch's newest commit instead,
# and takes no release (README.md, "Running a branch").
# It backs up first, checks the release out in selfhost/app, rebuilds the image
# with fresh base images (Node security fixes), restarts, and waits until Etude
# is healthy. If it doesn't come up healthy, the previous image and release are
# put back. The fixes in patches/ are added to the release before the build, and
# the update stops there if one no longer fits. weekly-update.sh runs this from cron; run it by hand the day a
# security fix is released. deploy.sh runs it with the release already running,
# to rebuild with this folder's newest files.
set -euo pipefail

# bash reads main() in full before running it, so a git pull that replaces
# this file mid-run is safe.
main() {
  cd "$(dirname "$0")"
  set -a; . ./.env; set +a
  local pin_source="" pin_branch=""
  if [ -f pin.env ]; then
    pin_source=$(sed -n 's/^ETUDE_PIN_SOURCE=//p' pin.env | tail -1)
    pin_branch=$(sed -n 's/^ETUDE_PIN_BRANCH=//p' pin.env | tail -1)
    if ! [[ $pin_source =~ ^https://[A-Za-z0-9./_-]+\.git$ ]] || ! [[ $pin_branch =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ ]]; then
      echo "error: pin.env needs ETUDE_PIN_SOURCE=https://...git and ETUDE_PIN_BRANCH=<branch>" >&2
      exit 2
    fi
    if [ -n "${1:-}" ]; then
      echo "error: pin.env runs branch $pin_branch; delete it to run a release" >&2
      exit 2
    fi
  fi
  # One at a time. deploy.sh takes this lock itself before it runs this script.
  if [ "${ETUDE_UPDATE_LOCKED:-}" != 1 ]; then
    exec 9>.update.lock
    flock 9
  fi
  # deploy.sh asks for fresh containers, so changed Compose settings and MCP
  # gateway code take effect even when the image is the same.
  local up=(up -d)
  if [ "${ETUDE_RECREATE:-}" = 1 ]; then up+=(--force-recreate); fi

  # Where releases come from. If upstream ever disappears, point this at your
  # fork (or another copy) in .env and keep going.
  local source=${ETUDE_SOURCE:-https://github.com/Zibhelina/etude.git}
  if [ -n "$pin_branch" ]; then source=$pin_source; fi
  if [ ! -d app/.git ]; then
    echo "==> Cloning $source"
    git clone --quiet --no-checkout "$source" app
  fi
  git -C app remote set-url origin "$source"
  git -C app fetch --quiet --tags --force --prune origin

  local want=${1:-}
  if [ -n "$pin_branch" ]; then
    git -C app fetch --quiet --force origin "+refs/heads/$pin_branch:refs/remotes/origin/$pin_branch"
    if ! want=$(git -C app rev-parse --verify --quiet "refs/remotes/origin/$pin_branch^{commit}"); then
      echo "error: no branch called '$pin_branch' at $source" >&2
      exit 2
    fi
    echo "==> pin.env: branch $pin_branch of $source"
  else
    if [ -z "$want" ]; then
      want=$(git -C app tag -l 'v*' --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -1)
    fi
    if ! [[ $want =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || ! git -C app rev-parse --verify --quiet "refs/tags/$want" >/dev/null; then
      echo "error: no release called '$want'" >&2
      exit 2
    fi
  fi
  # A release's tag, or the commit a pinned branch was at.
  local current
  current=$(git -C app describe --tags --exact-match 2>/dev/null || git -C app rev-parse --verify --quiet HEAD 2>/dev/null || echo none)
  echo "==> Running $current; updating to $want"

  if [ -n "$(docker compose ps -q --status running etude 2>/dev/null)" ]; then
    echo "==> Backing up"
    ./backup.sh
  fi
  docker image tag etude-selfhost:latest etude-selfhost:previous 2>/dev/null || true

  git -C app -c advice.detachedHead=false checkout --quiet --force "$want"
  if ! apply_patches; then
    echo "error: not updated to $want. What was running still is; see \"Our own fixes\" in README.md." >&2
    if [ "$current" != none ]; then git -C app -c advice.detachedHead=false checkout --quiet --force "$current"; fi
    exit 1
  fi
  echo "==> Building $want"
  docker compose build --pull
  prepare_gateway
  echo "==> Restarting"
  docker compose "${up[@]}"

  if wait_healthy; then
    docker image prune -f >/dev/null
    echo "==> Etude $want is running"
    return 0
  fi

  echo "error: Etude $want didn't come up healthy. Recent logs:" >&2
  docker compose logs --tail 40 etude etude-mcp >&2 || true
  if [ "$current" != none ] && docker image inspect etude-selfhost:previous >/dev/null 2>&1; then
    echo "==> Putting $current back" >&2
    git -C app -c advice.detachedHead=false checkout --quiet --force "$current"
    docker image tag etude-selfhost:previous etude-selfhost:latest
    docker compose "${up[@]}" --no-build
    wait_healthy && echo "$current is running again. If $want changed the database, restore the backup taken just before (see README.md)." >&2
  fi
  exit 1
}

# This fork's fixes to Etude itself. --index lets the next forced checkout drop
# them again, including any file a patch adds.
apply_patches() {
  local patch
  for patch in "$PWD"/patches/*.patch; do
    [ -e "$patch" ] || continue
    echo "==> Applying ${patch##*/}"
    if ! git -C app apply --index "$patch"; then
      echo "error: patches/${patch##*/} doesn't fit this release" >&2
      return 1
    fi
  done
}

# The MCP gateway's folder for connected apps, and data/.env, which it hides
# with an empty file. Docker would otherwise make both itself, owned by root.
prepare_gateway() {
  mkdir -p mcp-state
  if [ ! -e data/.env ]; then
    if [ "$(id -u)" = 1000 ]; then install -m 600 /dev/null data/.env; else sudo install -m 600 -o 1000 -g 1000 /dev/null data/.env; fi
  fi
  [ "$(stat -c %u mcp-state)" = 1000 ] || sudo chown 1000:1000 mcp-state
}

# Etude, and the MCP gateway that runs from the same image.
wait_healthy() {
  local id state service
  for service in etude etude-mcp; do
    for _ in $(seq 1 36); do
      id=$(docker compose ps -q "$service")
      state=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$id" 2>/dev/null || true)
      [ "$state" = healthy ] && continue 2
      sleep 5
    done
    echo "error: $service isn't healthy" >&2
    return 1
  done
}

main "$@"
