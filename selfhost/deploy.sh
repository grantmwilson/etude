#!/usr/bin/env bash
# Deploy a commit of this fork's main on the server: fast-forward the checkout,
# check Etude's new Caddy site, rebuild and restart the Etude release that's
# already running with this folder's new files, wait until it is healthy, then
# put the new site live. If any step fails, the previous commit is put back and
# deployed again. It never changes the Etude release; the weekly update does.
# The exception is pin.env: while it names a branch, each deploy builds that
# branch's newest commit, and the deploy that deletes it goes back to releases.
#
# GitHub Actions runs it over SSH when selfhost/ changes on main and its checks
# pass, with a key that can run nothing else (README.md, "Automatic deploys").
# The commit comes from the SSH command line. By hand, from ~/etude:
#   ./selfhost/deploy.sh           # the latest main
#   ./selfhost/deploy.sh <sha>     # a specific commit of main
set -euo pipefail

# Everything runs inside main(), which bash reads in full before running it,
# so the fast-forward below can safely replace this file mid-run.
main() {
  cd "$(dirname "$0")"
  local want=${SSH_ORIGINAL_COMMAND:-${1:-}}
  if [ -n "$want" ] && ! [[ $want =~ ^[0-9a-f]{40}$ ]]; then
    echo "error: expected a full commit SHA, got: $want" >&2
    exit 2
  fi
  [ -f .env ] || { echo "error: run selfhost/setup.sh first" >&2; exit 2; }

  # One at a time, and never during the weekly update: the same lock as
  # update.sh, which is told it already holds it.
  exec 9>.update.lock
  flock 9
  export ETUDE_UPDATE_LOCKED=1 ETUDE_RECREATE=1

  [ -d app/.git ] || { echo "error: no Etude checkout in selfhost/app; run selfhost/setup.sh first" >&2; exit 2; }
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    echo "error: the checkout on the server has local changes; commit or undo them first:" >&2
    git status --short --untracked-files=no >&2
    exit 2
  fi

  echo "==> Fetching main"
  git fetch --quiet origin main
  local target previous
  if ! target=$(git rev-parse --verify --quiet "${want:-origin/main}^{commit}") \
    || ! git merge-base --is-ancestor "$target" origin/main; then
    echo "error: ${want:-origin/main} is not a commit on main" >&2
    exit 2
  fi
  previous=$(git rev-parse HEAD)
  if [ "$previous" = "$target" ]; then
    echo "Already at $target; deploying again in case the last deploy stopped part-way."
  elif git merge-base --is-ancestor "$target" HEAD; then
    echo "Already past $target (a newer deploy ran first); nothing to do."
    exit 0
  fi

  echo "==> Updating the checkout to $target"
  git merge --ff-only --quiet "$target"
  if deploy_release; then
    echo "==> Deployed $(git log -1 --format='%h %s') with Etude $(running)"
    return 0
  fi

  echo "error: the deploy of $(git rev-parse --short "$target") failed." >&2
  if [ "$previous" != "$target" ]; then
    echo "==> Putting $(git rev-parse --short "$previous") back" >&2
    git reset --quiet --keep "$previous"
    if deploy_release; then
      echo "$(git log -1 --format='%h %s') is running again." >&2
    else
      echo "error: the previous commit didn't come back either; see the messages above." >&2
    fi
  fi
  exit 1
}

# What selfhost/app holds: a release's tag, or a pinned branch's commit.
running() {
  git -C app describe --tags --exact-match 2>/dev/null || git -C app rev-parse --short HEAD
}

# Which Etude to run with this folder's files. While pin.env names a branch,
# update.sh builds that branch's newest commit. Otherwise the release already
# running is rebuilt, or, right after pin.env is deleted (app is on a branch's
# commit), the newest release.
deploy_release() {
  local release=""
  if [ ! -f pin.env ]; then release=$(git -C app describe --tags --exact-match 2>/dev/null || true); fi
  # Check the site first, so a bad one stops the deploy before anything restarts.
  echo "==> Checking Etude's Caddy site"
  ./caddy-site.sh --check || return 1
  ./update.sh ${release:+"$release"} || return 1
  echo "==> Caddy"
  ./caddy-site.sh || return 1
}

main "$@"
exit
