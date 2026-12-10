// How much of the transcript shows at each of Ctrl+O's levels, and the
// blank rows between transcript rows.

/** How much of each tool call Prime's rows show. */
export type Detail = "details" | "all"

/**
 * Ctrl+O's level, the host's activity fold (its layout's `transcript.fold`): each run of work one row (the
 * default), then each thought in place between rows that count the calls between two thoughts, then every row.
 */
export type Level = "collapsed" | "thoughts" | "open"

const levels: readonly Level[] = ["collapsed", "thoughts", "open"]

/** The level Ctrl+O steps to: one up, and from the last back to the first. */
export function nextLevel(current: Level): Level {
  return levels[(levels.indexOf(current) + 1) % levels.length] ?? "collapsed"
}

/** What Prime's rows show at a level: everything when it is open, Details below. */
export function detailOf(level: Level): Detail {
  if (level === "open") return "all"
  return "details"
}

/** The kinds of transcript row the host lays out (the fork's `TranscriptRowKind`). */
export type RowKind = "user" | "text" | "reasoning" | "tool" | "group" | "footer" | "notice" | "other"

// Blank rows between transcript rows: a blank line around prose, but a
// group's nodes stack tight: the host gives each call and each thought its own row, so a group's header
// adds the blank row between two steps' groups (tui/tools.tsx), as a notice's
// group does between two notices' (tui/notice.tsx).
export function rowGap(row: { readonly kind: RowKind; readonly previous?: RowKind | undefined }) {
  if (row.kind === "footer") return 0
  // A thought is a node of its step's group, as a call is; the host wraps
  // each run of thoughts (and, ungrouped, of reads) in a `group` row.
  const node = (kind?: RowKind) => kind === "tool" || kind === "group" || kind === "reasoning"
  if (node(row.kind) && node(row.previous)) return 0
  // Notices stack like calls; a folded notice draws nothing, so it must add no gap either.
  if (row.kind === "notice" && row.previous === "notice") return 0
  return 1
}
