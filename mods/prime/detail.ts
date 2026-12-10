// How much of each tool call the transcript shows, and the blank rows
// between transcript rows. Ctrl+O cycles the level.

/** How much of each tool call the transcript shows; Ctrl+O cycles it. */
export type Detail = "details" | "all"

export const details: readonly Detail[] = ["details", "all"]

export function nextDetail(current: Detail): Detail {
  return details[(details.indexOf(current) + 1) % details.length] ?? "details"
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
