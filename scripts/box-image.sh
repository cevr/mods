#!/usr/bin/env bash
# Runs inside a fresh Linux box (as its user, in HOME) for scripts/box-image.ts: makes the box an image of the mods
# merge check. Usage: box-image.sh <mods url> <mods commit> <fork url> <fork commit>
# It checks out mods at <mods commit> (whole history: a merge check diffs against its base) in ~/mods and the fork at
# <fork commit> (that commit alone) in ~/fork, installs bun at the fork's packageManager version, runs both
# installs, gives git an identity (real-git tests commit), puts bun on every login shell's PATH (/etc/profile.d;
# every `instabox exec` is a login shell) and a mktemp that takes macOS's `-t <prefix>` ahead of GNU's, then
# records what it holds in ~/box-image.json.
set -euo pipefail
mods_url=$1 mods_commit=$2 fork_url=$3 fork_commit=$4
cd "$HOME"
step() { printf '%s box-image: %s\n' "$(date -u +%H:%M:%S)" "$*"; }

step "fork $fork_commit"
rm -rf fork mods
git init -q fork
git -C fork remote add origin "$fork_url"
git -C fork fetch -q --depth 1 origin "$fork_commit"
git -C fork checkout -q --detach FETCH_HEAD

bun_version=$(sed -n 's/.*"packageManager": *"bun@\([0-9.]*\)".*/\1/p' fork/package.json)
test -n "$bun_version" || { echo "box-image: the fork's package.json names no bun version" >&2; exit 2; }
step "bun $bun_version"
curl -fsSL https://bun.sh/install | bash -s "bun-v$bun_version" >/dev/null

step "PATH"
sudo tee /etc/profile.d/mods-check.sh >/dev/null <<'PROFILE'
export PATH="$HOME/.bun/bin:$PATH"
PROFILE
. /etc/profile.d/mods-check.sh
test "$(bun --version)" = "$bun_version"

step "mktemp"
# Many tests make their scratch folder with `mktemp -d -t <prefix>`, macOS's (BSD) form: the prefix needs no X's.
# GNU mktemp refuses a template with too few X's, so on Linux such a test got an empty path ("/log", "/fork").
# This mktemp ahead of /usr/bin on PATH gives such a prefix its X's and runs GNU mktemp, as macOS's does.
sudo tee /usr/local/bin/mktemp >/dev/null <<'MKTEMP'
#!/bin/sh
count=$#
previous=
for each do
  case "$previous" in
    -t | -dt | -td) case "$each" in *XXX*) ;; *) each="$each.XXXXXXXX" ;; esac ;;
  esac
  set -- "$@" "$each"
  previous=$each
done
shift "$count"
exec /usr/bin/mktemp "$@"
MKTEMP
sudo chmod 755 /usr/local/bin/mktemp
test -n "$(mktemp -d -t box-image-probe)"

step "git identity"
git config --global user.name "mods check"
git config --global user.email "check@box.invalid"
git config --global init.defaultBranch main

step "mods $mods_commit"
git clone -q "$mods_url" mods
git -C mods checkout -q --detach "$mods_commit"

step "fork install"
(cd fork && bun install --frozen-lockfile >/dev/null)
step "mods install"
(cd mods && bun install --frozen-lockfile >/dev/null)

printf '{"mods":"%s","fork":"%s","bun":"%s"}\n' "$mods_commit" "$fork_commit" "$bun_version" > box-image.json
step "done"
