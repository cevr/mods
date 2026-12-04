#!/bin/sh
set -eu

default_fork="$HOME/Developer/personal/.rifts/opencode/prime-look"
last_err=""
tried=""

for candidate in "${OPENCODE_DEV:-}" "$default_fork"; do
  [ -n "$candidate" ] || continue
  if [ "$candidate" = "$tried" ]; then
    continue
  fi
  tried="$candidate"
  if output=$(OPENCODE_DEV="$candidate" bun scripts/link-fork.ts 2>&1); then
    exit 0
  fi
  last_err=$(printf '%s\n' "$output" | head -n 1)
done

printf 'postcreate: fork link skipped (%s); lane created without fork links\n' "${last_err:-no fork checkout resolved}"
exit 0
