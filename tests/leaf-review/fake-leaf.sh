#!/bin/sh
# A stand-in for Leaf 0.18's review contract, for tests only (no PTY, no UI).
#   leaf version                                  -> "leaf 0.18.0" (FAKE_LEAF_VERSION overrides)
#   leaf plan --result <out> [--title <t>] <file>  -> writes <out>.partial, renames it to <out>
#   leaf review --result <out> --patch <file>     -> the same
# FAKE_LEAF picks what the reviewer does: approve | approve_with_notes | request_changes
# (a verdict, exit 0), close (q with no verdict, exit 0), quit (exit 0, no file),
# fail (input or terminal failure, exit 1, no file), torn (a .partial only, exit 0).
# --wait or --print prints Markdown on stdout instead and exits 0: the managed path must
# never pass them. FAKE_LEAF_ARGV, when set, gets one line per argument; FAKE_LEAF_ENV
# gets the pane variables Leaf would route by, one per line, empty when unset.
if [ "$1" = "version" ]; then
  echo "${FAKE_LEAF_VERSION:-leaf 0.18.0}"
  exit 0
fi
if [ -n "$FAKE_LEAF_ARGV" ]; then
  : > "$FAKE_LEAF_ARGV"
  for arg in "$@"; do printf '%s\n' "$arg" >> "$FAKE_LEAF_ARGV"; done
fi
if [ -n "$FAKE_LEAF_ENV" ]; then
  {
    echo "REX_SESSION=${REX_SESSION:-}"
    echo "REX_BLOCK=${REX_BLOCK:-}"
    echo "TMUX=${TMUX:-}"
    echo "TMUX_PANE=${TMUX_PANE:-}"
    echo "OTHER_HOST=${OTHER_HOST:-}"
    echo "OTHER_HOST_PANE_ID=${OTHER_HOST_PANE_ID:-}"
    echo "LEAF_AGENT_PANE=${LEAF_AGENT_PANE:-}"
    echo "XDG_DATA_HOME=${XDG_DATA_HOME:-}"
  } > "$FAKE_LEAF_ENV"
fi
mode="$1"
shift
case "$mode" in
  plan|review) ;;
  *) echo "leaf: unknown command $mode" >&2; exit 2 ;;
esac
out=""
input=""
while [ $# -gt 0 ]; do
  case "$1" in
    --result) out="$2"; shift 2 ;;
    --title) shift 2 ;;
    --patch) input="$2"; shift 2 ;;
    --wait|--print)
      echo "## Review"
      echo
      echo "1. approved"
      exit 0 ;;
    --*) echo "leaf: unknown option $1" >&2; exit 2 ;;
    *) input="$1"; shift ;;
  esac
done
if [ -z "$out" ] || [ -z "$input" ]; then echo "leaf: no place to review" >&2; exit 2; fi
if [ ! -f "$input" ]; then echo "leaf: $input: no such file" >&2; exit 1; fi
text="1. A note on the first block.\n2. Approved means nothing here: only the verdict field counts."
case "${FAKE_LEAF:-close}" in
  approve|approve_with_notes|request_changes)
    printf '{"outcome":"sent","verdict":"%s","text":"%s"}' "$FAKE_LEAF" "$text" > "$out.partial" && mv "$out.partial" "$out" ;;
  close) printf '{"outcome":"closed"}' > "$out.partial" && mv "$out.partial" "$out" ;;
  torn) printf '{"outcome":"sent","verdict":"approve","te' > "$out.partial" ;;
  quit) ;;
  fail) echo "leaf: terminal failure" >&2; exit 1 ;;
esac
exit 0
