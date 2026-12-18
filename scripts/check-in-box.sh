#!/usr/bin/env bash
# Runs inside a box made from a mods image (scripts/box-image.sh) for scripts/check-in-box.ts: brings the head in
# from ~/check.bundle (when the head carries commits the image lacks), sets the base ref, checks the head out and
# runs the gate there, exiting with its exit code (2 when it cannot start it).
# Usage: check-in-box.sh <head commit> <base name or -> <base commit or ->
set -uo pipefail
head=$1 base=$2 base_commit=$3
cd "$HOME/mods" || exit 2
# Git makes an identity from the host's domain name when no config names one, as a Mac's `.local` name gives it;
# a box's host name has no domain, so this box's gets one.
host=$(hostname)
grep -q " $host.box " /etc/hosts || echo "127.0.1.1 $host.box $host" | sudo tee -a /etc/hosts >/dev/null
if [ -f "$HOME/check.bundle" ]; then
  git fetch -q "$HOME/check.bundle" '+refs/check-in-box/*:refs/check-in-box/*' || exit 2
fi
if [ "$base" != "-" ]; then
  case "$base" in
    origin/*) base_ref="refs/remotes/$base" ;;
    *) base_ref="refs/heads/$base" ;;
  esac
  git update-ref "$base_ref" "$base_commit" || exit 2
fi
git checkout -q -B mods-check "$head" || exit 2
bun install --frozen-lockfile >/dev/null 2>&1 || { echo "check-in-box: bun install failed" >&2; exit 2; }
printf '%s check-in-box: gate at %s\n' "$(date -u +%H:%M:%S)" "$(git rev-parse HEAD)"
if [ "$base" = "-" ]; then
  OPENCODE_DEV="$HOME/fork" bun scripts/gate.ts
else
  OPENCODE_DEV="$HOME/fork" bun scripts/gate.ts --merge "$base"
fi
code=$?
printf '%s check-in-box: gate exit %s\n' "$(date -u +%H:%M:%S)" "$code"
exit "$code"
