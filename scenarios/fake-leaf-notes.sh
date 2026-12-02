#!/bin/sh
# Leaf for the kept leaf-review scenario (scenarios/kept/leaf-review.ts): tests/leaf-review/fake-leaf.sh with the
# reviewer approving with notes. The launcher passes Leaf no FAKE_* variable, so the mode is fixed here.
[ "$1" = version ] || export FAKE_LEAF=approve_with_notes
exec "$(dirname "$0")/../tests/leaf-review/fake-leaf.sh" "$@"
