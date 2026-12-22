// The compaction windows the primary agents and the roles run at, and what
// every compaction keeps word for word.

/**
 * The window every primary agent compacts at, in tokens. The host never raises
 * a model's own window, so a smaller model compacts at its own ceiling instead.
 */
export const WINDOW = 400_000

/**
 * The window every role compacts at, in tokens: the host compacts at 85% of
 * it, 229,500. A role's step reads its whole context from the cache, so a long
 * session pays mostly for reads: over the 7 days to 2026-12-21, implementors
 * read 4.08 billion cached tokens, about $816. Replaying those sessions cost
 * $994 with a trigger near 230k against $1,166 at 340k (`WINDOW`'s), with 15k
 * tokens read again after each compaction. The cost is flat from 200k to 260k,
 * so the exact number matters little.
 *
 * What a session reads again after a compaction (the rework) decides it. The
 * same week by scripts/compaction-window.ts, this window against `WINDOW`: $980
 * against $1,102 at 15k of rework, $1,065 against $1,142 at 30k, $1,137 against
 * $1,184 at 45k, and break-even at 64k. Measured rework is about 17k. On
 * generated sessions of the mean shape the break-even is near 40k, so a rework
 * measured near 45k is a reason to go back to `WINDOW`.
 */
export const ROLE_WINDOW = 270_000

/**
 * Kept word for word through every compaction, as on Claude Code: the files
 * the work depends on, where it stands and what the user asked.
 */
export const KEEP =
  "Keep these word for word: the path of every plan, log, notes or state file the work reads or writes; the current step and its next action; each instruction the user gave during the session. Name a file by its path rather than restating its contents: it can be read again."

/** The keep-list as the user message the compaction request carries after the conversation, before the summary prompt. */
export const keepMessage = (): { role: "user"; content: Array<{ type: "text"; text: string }> } => ({
  role: "user",
  content: [{ type: "text", text: KEEP }],
})
