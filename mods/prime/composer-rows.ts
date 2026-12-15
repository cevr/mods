// The two rows around the composer, fitted to their width without an ellipsis: the hint line above it (the leader
// chord, the starting notice or the send key on the left; the update notice on the right) and the tray under it (the
// way to move on the left; the model and the usage on the right). Each segment has a long form and a short one; a
// row that fits in long forms reads exactly as before, a row that does not switches every segment to its short form,
// and one still too wide drops whole segments by `KEEP`, never a part of one. The words are chrome.ts's,
// subagent.ts's, pending.ts's, starting.ts's and update.ts's; tui/chrome.tsx draws the runs.
import { Array as Arr, Boolean as Bool, Option } from "effect"
import { type CurrentModel, modelWord, trayModel, trayModelQueued, type Usage, usageLabel, usageShort } from "./chrome.ts"
import { leaderLabel, LEADER_REST } from "./pending.ts"
import { type HintMove, type HintPart, navigationHint } from "./subagent.ts"
import { UPDATE_LEAD, UPDATE_REST } from "./update.ts"

/** A run of a row's text: a part a click moves by (`move`), and its tone (a notice's lead is brighter). */
export type Run = { readonly text: string; readonly move?: HintMove; readonly tone?: "lead" }

export type SegmentKey = "leader" | "starting" | "send" | "update" | "upstream" | "back" | "across" | "down" | "model" | "usage"

/** A segment in its two forms, the short one tried before the segment drops. */
export type Segment = { readonly key: SegmentKey; readonly long: ReadonlyArray<Run>; readonly short: ReadonlyArray<Run> }

/**
 * Which segment a row too narrow for its short forms keeps longest: the higher, the later it drops. One table for
 * both rows. The way down to the subagents goes first (the dock's count under it says the same), then the way
 * across, the upstream notice, the update notice, the send key, the way back; the model before the usage, whose
 * context share is the live figure; the starting notice and a leader chord waiting for its key last.
 */
export const KEEP: Readonly<Record<SegmentKey, number>> = {
  down: 0,
  across: 1,
  upstream: 2,
  update: 3,
  send: 4,
  back: 5,
  model: 6,
  usage: 7,
  starting: 8,
  leader: 9,
}

/**
 * Whether the way down to the subagents drops as soon as the tray is tight (its long forms do not fit) while the
 * dock line under it shows the subagent count, even when its short form would fit: `↓ sub` says less than `4 sub`
 * right under it.
 */
export const DOWN_DROPS_WHEN_TIGHT = true

/**
 * A row's layout: cells before the left side, cells its boxes keep after the left side whatever shows (`pad`), and
 * the gap they keep before a right side that shows.
 */
type Layout = { readonly indent: number; readonly pad: number; readonly gap: number; readonly leftSep: string; readonly rightSep: string }

/** A fitted row: the runs drawn on each side, each segment's whole form. */
export type Fitted = { readonly left: ReadonlyArray<Run>; readonly right: ReadonlyArray<Run>; readonly indent: number }

const cells = (text: string) => [...text].length

/** The text of a side's runs. */
export const runsText = (runs: ReadonlyArray<Run>) => runs.map((run) => run.text).join("")

/** The segments' runs in `form`, `sep` between two segments. */
const side = (segments: ReadonlyArray<Segment>, form: "long" | "short", sep: string): ReadonlyArray<Run> =>
  segments.flatMap((segment, index) => Bool.match(index === 0, { onTrue: () => segment[form], onFalse: () => [{ text: sep }, ...segment[form]] }))

function fit(width: number, left: ReadonlyArray<Segment>, right: ReadonlyArray<Segment>, layout: Layout, tight: (key: SegmentKey) => boolean): Fitted {
  const draw = (form: "long" | "short", dropped: ReadonlySet<SegmentKey>): Fitted => ({
    left: side(
      left.filter((segment) => !dropped.has(segment.key)),
      form,
      layout.leftSep,
    ),
    right: side(
      right.filter((segment) => !dropped.has(segment.key)),
      form,
      layout.rightSep,
    ),
    indent: layout.indent,
  })
  const fits = (row: Fitted) => {
    const shown = cells(runsText(row.right))
    return layout.indent + cells(runsText(row.left)) + layout.pad + Bool.match(shown > 0, { onTrue: () => layout.gap + shown, onFalse: () => 0 }) <= width
  }
  const long = draw("long", new Set())
  if (fits(long)) return long
  const keys = [...left, ...right].map((segment) => segment.key)
  const dropped = new Set(keys.values().filter(tight))
  // Every segment short first, then one more dropped at a time, the one `KEEP` holds least first.
  for (const key of [Option.none<SegmentKey>(), ...keys.toSorted((a, b) => KEEP[a] - KEEP[b]).map(Option.some)]) {
    Option.map(key, (drop) => dropped.add(drop))
    const row = draw("short", dropped)
    if (fits(row)) return row
  }
  return { left: [], right: [], indent: layout.indent }
}

/** The row's plain text at `width`: the left side after its indent, the right side flush right; no trailing spaces. */
export function rowText(row: Fitted, width: number) {
  const left = " ".repeat(row.indent) + runsText(row.left)
  const right = runsText(row.right)
  return (left.padEnd(width - cells(right)) + right).trimEnd()
}

/** What the tray reads: the prompt's model and a switch queued for the session, the usage, where the view sits. */
export type TrayInput = {
  readonly model: Option.Option<CurrentModel>
  readonly queued: Option.Option<CurrentModel>
  readonly usage: Option.Option<Usage>
  readonly child: boolean
  readonly others: number
  /** Whether the dock line under the tray shows the subagent count. */
  readonly counted: boolean
}

const segment = (key: SegmentKey, long: ReadonlyArray<Run>, short: ReadonlyArray<Run>): Segment => ({ key, long, short })

/** The way to move: down (`↓ sub`), or back (`↑ back`) and across (`←/→`) from a subagent. */
function hintSegments(input: { readonly child: boolean; readonly others: number }): ReadonlyArray<Segment> {
  const parts: ReadonlyArray<HintPart> = navigationHint(input)
  if (parts.length === 0) return []
  if (!input.child) return [segment("down", parts, [{ text: "↓ sub", move: "subagents" }])]
  const back = segment("back", parts.slice(0, 1), [{ text: "↑ back", move: "parent" }])
  // `navigationHint` gives the way across behind its ` · `: the row puts that separator between the segments.
  const across = parts.slice(2)
  return Bool.match(across.length === 0, { onTrue: () => [back], onFalse: () => [back, segment("across", across, across.slice(0, 3))] })
}

/**
 * The tray under the composer at `width`: the way to move on the left (`↓ subagents`, short `↓ sub`; `↑ back to
 * parent · ←/→ other subagents`, short `↑ back · ←/→`), the model and the usage on the right (`claude-fable-5-2 ·
 * 207k (42%) · cache 99%`, short `fable · 42%/99%`). The row's boxes keep 4 cells after the left side (two gaps of 2).
 */
export function trayRow(width: number, input: TrayInput): Fitted {
  const now = trayModel(Option.getOrUndefined(input.model))
  const word = Option.match(input.model, { onNone: () => "?", onSome: (model) => modelWord(model.modelID) })
  const model = Arr.filter(
    [
      segment("model", [{ text: trayModelQueued(now, Option.map(input.queued, trayModel)) }], [
        { text: Option.match(input.queued, { onNone: () => word, onSome: (next) => `${word} → ${modelWord(next.modelID)}` }) },
      ]),
    ],
    () => now !== "" || Option.isSome(input.queued),
  )
  const usage = Option.toArray(
    Option.flatMap(input.usage, (shown) =>
      Option.map(Option.fromNullishOr(usageLabel(shown)), (label) => segment("usage", [{ text: label }], [{ text: usageShort(shown) }])),
    ),
  )
  return fit(width, hintSegments(input), [...model, ...usage], { indent: 0, pad: 4, gap: 0, leftSep: " · ", rightSep: " · " }, (key) =>
    DOWN_DROPS_WHEN_TIGHT && input.counted && key === "down",
  )
}

/** A notice in two runs, its lead brighter: update.ts `upstreamNotice`, starting.ts `startingLine`. */
export type Notice = { readonly lead: string; readonly rest: string }

/** What takes the hint line's left: a leader chord's keys, the service starting, or the send hint (pending.ts `sendHint`). */
export type HintLeft =
  | { readonly kind: "leader"; readonly keys: string }
  | { readonly kind: "starting"; readonly line: Option.Option<Notice> }
  | { readonly kind: "send"; readonly hint: string }

export type HintInput = { readonly left: HintLeft; readonly update: boolean; readonly upstream: Option.Option<Notice> }

const GUTTER = 1

const noticeRuns = (notice: Notice): ReadonlyArray<Run> => [{ text: notice.lead, tone: "lead" }, ...Arr.filter([{ text: notice.rest }], () => notice.rest !== "")]

/**
 * The upstream notice's short form: `+167 blocked` for `upstream +167 · merge blocked`, `+12` for `upstream +12`,
 * `update failed` alone for a failure with its reason.
 */
export function upstreamShort(notice: Notice): Notice {
  return Option.match(Option.fromNullishOr(/^upstream (\+\d+)$/.exec(notice.lead)), {
    onNone: () => ({ lead: notice.lead, rest: "" }),
    onSome: (count) => ({ lead: count[1] ?? notice.lead, rest: Bool.match(notice.rest === "", { onTrue: () => "", onFalse: () => " blocked" }) }),
  })
}

function leftSegments(left: HintLeft): ReadonlyArray<Segment> {
  if (left.kind === "leader") {
    const keys: Run = { text: leaderLabel(left.keys), tone: "lead" }
    return [segment("leader", [keys, { text: LEADER_REST }], [keys])]
  }
  if (left.kind === "starting")
    return Option.toArray(
      Option.map(left.line, (line) => {
        // ` · 42s · a prompt sent now waits for it`: the short form keeps the time.
        const time = Option.match(Option.fromNullishOr(line.rest.split(" · ")[1]), { onNone: () => "", onSome: (shown) => ` · ${shown}` })
        return segment("starting", noticeRuns(line), noticeRuns({ lead: line.lead, rest: time }))
      }),
    )
  return Arr.filter([segment("send", [{ text: left.hint }], [{ text: left.hint.replace(" interrupt and send", " send now") }])], () => left.hint !== "")
}

/**
 * The hint line above the composer at `width`: its left as `leftSegments` says, the update notice on the right
 * (`update available · restart to update`, short `restart to update`; then the upstream notice, short as
 * `upstreamShort`). The send hint and the leader keep `GUTTER` cells after them and the starting notice as many
 * before it; the sides keep a gap of 2.
 */
export function hintRow(width: number, input: HintInput): Fitted {
  const starting = input.left.kind === "starting"
  const update = Arr.filter([segment("update", [{ text: UPDATE_LEAD, tone: "lead" }, { text: UPDATE_REST }], [{ text: "restart to update", tone: "lead" }])], () => input.update)
  const upstream = Option.toArray(Option.map(input.upstream, (notice) => segment("upstream", noticeRuns(notice), noticeRuns(upstreamShort(notice)))))
  const indent = Bool.match(starting, { onTrue: () => GUTTER, onFalse: () => 0 })
  return fit(width, leftSegments(input.left), [...update, ...upstream], { indent, pad: GUTTER - indent, gap: 2, leftSep: "", rightSep: "  ·  " }, () => false)
}
