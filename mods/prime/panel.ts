// The dock's tabs under the composer in the Prime look (tui/chrome.tsx `Dock`,
// the keys once Down gives them to it), as plain values: its hint line, and one line per row in every tab,
// each in the same columns, as Prime Agent's agents view lays a session out.
//
//   ◈ implementor opus 5.5  Corpus HP   editing src/corpus.ts   working   3h 40m  updated 13m ago
//   ◈                       bun test    ok 12 passed            running   1m 05s
//   ◇                       Check CI    wake · once             pending  in 4m 12s
//
// A row says who (a subagent's role and model), its name, what it last said
// or did, its state in a word, how long it has been at it (live) and, where
// the data says, how long since it was last heard from. The diamond leads in
// the state's colour (@dotfiles/opencode-subagents/line), and every row of a
// tab shares its columns, so the times line up at the right. As the width
// shrinks the parts drop in turn: the last-heard age, the model's version,
// the model, the state's word, then what it last did; the name is cut next,
// then the role drops, and the name and the time go last. A phone-width
// terminal (`narrowParts`, rows.ts `narrow`) drops nothing: the mark and the
// name stay put and every word after them moves through the room left as a
// marquee (marquee.ts), so the row reads whole.
import { duration, fit, glyph, stale, stateTone, type StateTone } from "@dotfiles/opencode-subagents/line"
import { modelLabel } from "@dotfiles/opencode-subagents/model"
import { live, visible, type Row as SubagentRow, type Tone as RoleTone } from "@dotfiles/opencode-subagents/subagent-row"
import { Option } from "effect"
import { jobElapsed, type JobEntry, type JobRow, jobState, runs } from "./jobs.ts"
import { cellsOf, overflowOf, windowOf } from "./marquee.ts"
import { keyLabel } from "./pending.ts"
import { lastLine, shellState, shellTitle, type ShellEntry } from "./shells.ts"
import { lastOutput, repeat, type WakeEntry } from "./wakes.ts"

/** One row of a tab, its words before they are laid out. An empty string is a part the row has not. */
export type Line = {
  /** The leading diamond, a working row's spinner frame. */
  readonly glyph: string
  /** The colour the diamond and the state's word draw in. */
  readonly tone: StateTone
  /** A subagent's depth under the session's root: 0 for a child of it. */
  readonly depth: number
  /** A subagent's role (`implementor`), in its role's colour. */
  readonly role: string
  readonly roleTone: RoleTone
  /** A subagent's model with its version (`opus 5.5`), and without (`opus`). */
  readonly model: string
  readonly modelShort: string
  readonly name: string
  /** What it last said or did: a subagent's update, a shell's last output line. */
  readonly status: string
  /** The state in a word: `working`, `running`, `pending`. */
  readonly state: string
  /** How long it has been at it (`3h 40m`), or until it is due (`in 4m 12s`). */
  readonly time: string
  /** How long since it was last heard from: `updated 13m ago`, `checked 30s ago`. */
  readonly stale: string
}

/** What a stretch of a laid-out row is, for its colour. */
export type Kind = "lead" | "role" | "model" | "name" | "status" | "state" | "time" | "stale" | "faint"
export type Cell = { readonly text: string; readonly kind: Kind }

/** The widest a name column grows; a longer name is cut. */
export const NAME_MAX = 32
/** The least a name is cut to before the role drops. */
const NAME_MIN = 8
/** The least room what a row last did is shown in; with less it drops. */
const STATUS_MIN = 12
const GAP = "  "

const cells = (text: string) => Array.from(text).length
const widest = (texts: ReadonlyArray<string>) => Math.max(0, ...texts.map(cells))
const indent = (depth: number) => "  ".repeat(Math.max(0, depth))

/** The column widths every row of one tab shares. */
export type Widths = {
  readonly lead: number
  readonly role: number
  readonly model: number
  readonly modelShort: number
  readonly name: number
  readonly state: number
  readonly time: number
  readonly stale: number
}

export function widths(lines: ReadonlyArray<Line>): Widths {
  return {
    lead: widest(lines.map((line) => `${indent(line.depth)}${line.glyph} `)),
    role: widest(lines.map((line) => line.role)),
    model: widest(lines.map((line) => line.model)),
    modelShort: widest(lines.map((line) => line.modelShort)),
    name: Math.min(NAME_MAX, widest(lines.map((line) => line.name))),
    state: widest(lines.map((line) => line.state)),
    time: widest(lines.map((line) => line.time)),
    stale: widest(lines.map((line) => line.stale)),
  }
}

/** Which parts a tab's rows show at one width, and how wide the name is. */
type Plan = {
  readonly stale: boolean
  readonly version: boolean
  readonly model: boolean
  readonly state: boolean
  readonly status: boolean
  readonly role: boolean
  readonly name: number
}

const column = (shown: boolean, width: number) => Number(shown && width > 0) * (GAP.length + width)
const modelWidth = (plan: Plan, w: Widths) => Number(plan.model) * Math.max(Number(plan.version) * w.model, w.modelShort)
const who = (plan: Plan, w: Widths) => {
  const role = Number(plan.role) * w.role
  const model = modelWidth(plan, w)
  return role + model + Number(role > 0 && model > 0) + Number(role + model > 0) * GAP.length
}

/** The cells every part but what it last did takes. */
const fixed = (plan: Plan, w: Widths) =>
  w.lead + who(plan, w) + plan.name + column(plan.state, w.state) + column(true, w.time) + column(plan.stale, w.stale)

/** The parts that drop, in turn, while what a row last did has too little room. */
const DROPS: ReadonlyArray<(plan: Plan) => Plan> = [
  (plan) => ({ ...plan, stale: false }),
  (plan) => ({ ...plan, version: false }),
  (plan) => ({ ...plan, model: false }),
  (plan) => ({ ...plan, state: false }),
]

/** What a tab's rows show at `width`: as much as fits, dropping in the order the head comment gives. */
export function plan(w: Widths, width: number): Plan {
  const room = (each: Plan) => width - fixed(each, w) - GAP.length
  const full: Plan = { stale: true, version: true, model: true, state: true, status: true, role: true, name: w.name }
  let kept = full
  for (const drop of DROPS) if (room(kept) < STATUS_MIN) kept = drop(kept)
  if (room(kept) >= STATUS_MIN) return kept
  const bare: Plan = { ...kept, status: false }
  const nameRoom = (each: Plan) => width - (fixed(each, w) - each.name)
  const cut: Plan = { ...bare, name: Math.max(Math.min(w.name, NAME_MIN), Math.min(w.name, nameRoom(bare))) }
  if (fixed(cut, w) <= width) return cut
  const roleless: Plan = { ...cut, role: false }
  return { ...roleless, name: Math.max(0, Math.min(w.name, nameRoom(roleless))) }
}

/** `text` in exactly `width` cells: cut with an ellipsis, or padded at the end (`start` pads at the start). */
const pad = (text: string, width: number, start = false) => {
  const cut = fit(text, width)
  const fill = " ".repeat(Math.max(0, width - cells(cut)))
  if (start) return `${fill}${cut}`
  return `${cut}${fill}`
}

/** The cells of the parts before the name: the lead, then the role and the model. */
function head(line: Line, p: Plan, w: Widths): Cell[] {
  const lead = `${indent(line.depth)}${line.glyph}`
  const out: Cell[] = [
    { text: lead, kind: "lead" },
    { text: " ".repeat(Math.max(0, w.lead - cells(lead))), kind: "faint" },
  ]
  const role = Number(p.role) * w.role
  const model = modelWidth(p, w)
  if (role > 0) out.push({ text: pad(line.role, role), kind: "role" })
  if (role > 0 && model > 0) out.push({ text: " ", kind: "faint" })
  let label = line.modelShort
  if (p.version) label = line.model
  if (model > 0) out.push({ text: pad(label, model), kind: "model" })
  if (role + model > 0) out.push({ text: GAP, kind: "faint" })
  return out
}

/** One row laid out in its tab's columns in at most `width` cells; the line ends at its last word. */
export function layout(line: Line, w: Widths, width: number): Cell[] {
  const p = plan(w, width)
  const out = head(line, p, w)
  out.push({ text: pad(line.name, p.name), kind: "name" })
  const tail: Cell[] = []
  if (p.state && w.state > 0) tail.push({ text: GAP, kind: "faint" }, { text: pad(line.state, w.state), kind: "state" })
  if (w.time > 0) tail.push({ text: GAP, kind: "faint" }, { text: pad(line.time, w.time, true), kind: "time" })
  if (p.stale && w.stale > 0) tail.push({ text: GAP, kind: "faint" }, { text: pad(line.stale, w.stale), kind: "stale" })
  const used = [...out, ...tail].reduce((sum, cell) => sum + cells(cell.text), 0)
  if (p.status) out.push({ text: GAP, kind: "faint" }, { text: pad(line.status, width - used - GAP.length), kind: "status" })
  return trim(cut([...out, ...tail], width))
}

/** The cells up to `width`, nothing drawn after the cut. */
function cut<C extends { readonly text: string }>(all: ReadonlyArray<C>, width: number): C[] {
  const drawn: C[] = []
  let left = width
  for (const cell of all) {
    const text = fit(cell.text, left)
    if (text) drawn.push({ ...cell, text })
    if (text !== cell.text) break
    left -= cells(text)
  }
  return drawn
}

/** The cells without the blanks after the last word. */
function trim(all: ReadonlyArray<Cell>): Cell[] {
  const end = all.findLastIndex((cell) => cell.text.trim() !== "")
  const kept = all.slice(0, end + 1)
  const last = kept.at(-1)
  if (last) kept[kept.length - 1] = { ...last, text: last.text.trimEnd() }
  return kept
}

/** Whether two layouts draw the same: a row keeps its old cells, and draws nothing. */
export const sameCells = (a: ReadonlyArray<Cell>, b: ReadonlyArray<Cell>) =>
  a.length === b.length && a.every((cell, at) => cell.text === b[at]?.text && cell.kind === b[at]?.kind)

// ── A phone's row ──

/** The least room a phone's row keeps for the part after its mark and name: the part that moves is never squeezed out. */
export const NARROW_ROOM_MIN = 16

/** A phone's row in two parts: its lead, which stays put, and its rest, whole, which moves through the room left. */
export type NarrowParts = {
  readonly lead: ReadonlyArray<Cell>
  readonly rest: ReadonlyArray<Cell>
  /** The cells of the rest the row shows at one time. */
  readonly room: number
  /** How far the rest can move: none when the row fits. */
  readonly overflow: number
}

/** The cells a phone's row leads with: its indent, its diamond and, where it has one, its kind word (`job`, `shell`). */
const markCells = (line: Line): Cell[] => {
  const mark: Cell[] = [{ text: `${indent(line.depth)}${line.glyph} `, kind: "lead" }]
  if (line.role !== "") mark.push({ text: line.role, kind: "role" })
  return mark
}

/** The words a phone's row moves after its name: its model, what it last did, its state, its time and its last-heard age. */
const movingCells = (line: Line): Cell[] => {
  const out: Cell[] = []
  const put = (text: string, kind: Kind) => {
    if (text === "") return
    if (out.length > 0) out.push({ text: GAP, kind: "faint" })
    out.push({ text, kind })
  }
  put([line.model, line.modelShort].find((model) => model !== "") ?? "", "model")
  put(line.status, "status")
  put(line.state, "state")
  put(line.time, "time")
  put(line.stale, "stale")
  return out
}

/** `text` cut to `room` cells with an ellipsis at its end, a wide glyph never split; whole while it fits. */
const nameIn = (text: string, room: number): string => {
  if (Bun.stringWidth(text) <= room) return text
  if (room <= 0) return ""
  if (room === 1) return "…"
  const kept = windowOf([{ text, kind: "name" as const }], 0, room - 1).map((cell) => cell.text).join("").trimEnd()
  return `${kept}…`
}

/**
 * One row of a tab as a phone draws it (rows.ts `narrow`): its lead — the mark and the name — put, and every word after
 * them whole, with the room left for it to move in (marquee.ts). The name gives up width, down to `NAME_MIN`, so the part
 * that moves keeps `NARROW_ROOM_MIN`; a row that fits keeps its name whole too, and nothing moves.
 */
export function narrowParts(line: Line, width: number): NarrowParts {
  const mark = markCells(line)
  const rest = movingCells(line)
  const before = Number(line.name !== "" && line.role !== "") * cells(GAP)
  const after = Number(rest.length > 0) * cells(GAP)
  const room = Math.max(0, width - cellsOf(mark))
  const name = Bun.stringWidth(line.name)
  const lead: Cell[] = [...mark]
  // The name goes down to `NAME_MIN` so the rest keeps `NARROW_ROOM_MIN`; a row that fits keeps it whole.
  let nameWidth = name
  if (before + name + after + cellsOf(rest) > room) nameWidth = Math.max(0, Math.max(Math.min(name, NAME_MIN), Math.min(name, room - before - after - NARROW_ROOM_MIN)))
  if (nameWidth > 0) {
    if (before > 0) lead.push({ text: GAP, kind: "faint" })
    lead.push({ text: nameIn(line.name, nameWidth), kind: "name" })
  }
  if (after > 0) lead.push({ text: GAP, kind: "faint" })
  const shown = Math.max(0, width - cellsOf(lead))
  return { lead, rest, room: shown, overflow: overflowOf(cellsOf(rest), shown) }
}

/** A phone's row as drawn at `offset` (marquee.ts `marqueeAt`): its lead, then the room's cells of its rest from there. */
export function narrowAt(parts: NarrowParts, offset: number): ReadonlyArray<Cell> {
  if (parts.overflow === 0) return [...parts.lead, ...parts.rest]
  return [...parts.lead, ...windowOf(parts.rest, offset, parts.room)]
}

// ── The rows of each tab ──

const blank = { depth: 0, role: "", roleTone: "other", model: "", modelShort: "", status: "", state: "", time: "", stale: "" } satisfies Partial<Line>

/** A subagent's row at `now`, its diamond turning through `frame` while it works. */
export function subagentLine(row: SubagentRow, now: number, frame: string): Line {
  const shown = visible([row], now, { current: row.id })[0] ?? row
  const time = Option.fromNullishOr(shown.elapsed).pipe(
    Option.filter(() => live(shown.state)),
    Option.match({ onNone: () => "", onSome: duration }),
  )
  const ended = Option.fromNullishOr(shown.ended).pipe(
    Option.filter(() => !live(shown.state)),
    Option.match({ onNone: () => "", onSome: (at) => `ended ${duration(now - at)} ago` }),
  )
  return {
    glyph: glyph(shown.state, frame),
    tone: stateTone(shown.state),
    depth: shown.depth,
    role: shown.role,
    roleTone: shown.tone,
    model: modelLabel(shown.model),
    modelShort: modelLabel(shown.model, true),
    name: shown.unit,
    status: shown.update,
    state: shown.state,
    time,
    stale: stale(shown) ?? ended,
  }
}

/** A shell command's row: its description or command, its last output line, how long it has run. */
export function shellLine(shell: ShellEntry, now: number, output: string, frame: string): Line {
  let lead = glyph("done")
  let tone: StateTone = "muted"
  if (shell.status !== "exited" || shell.exit !== 0) tone = "error"
  if (shell.status === "running") {
    lead = frame
    tone = "success"
  }
  return {
    ...blank,
    glyph: lead,
    tone,
    name: shellTitle(shell),
    status: lastLine(output) ?? "no output yet",
    state: shellState(shell),
    time: duration((shell.time.completed ?? now) - shell.time.started),
  }
}

const firstLine = (text: string) => text.split(/\r?\n/).find((line) => line.trim() !== "")?.trim() ?? ""

/** An alarm's row: its note, its mode and repeat, and how long until it is due. */
export function alarmLine(entry: WakeEntry, now: number): Line {
  const alarm = { ...blank, glyph: "◇", name: firstLine(entry.note), status: `${entry.mode} · ${repeat(entry)}` }
  if (entry.dueAt <= now) return { ...alarm, tone: "warning", state: "due", time: "now" }
  return { ...alarm, tone: "info", state: "pending", time: `in ${duration(entry.dueAt - now)}` }
}

/** A monitor's row: its command, its newest output line, how long it has watched and when it last checked. */
export function monitorLine(entry: WakeEntry, now: number, frame: string): Line {
  return {
    ...blank,
    glyph: frame,
    tone: "info",
    name: firstLine(entry.command ?? ""),
    status: lastOutput(entry.last),
    state: "watching",
    time: Option.fromNullishOr(entry.setAt).pipe(Option.match({ onNone: () => "", onSome: (at) => duration(now - at) })),
    stale: Option.fromNullishOr(entry.last).pipe(
      Option.match({ onNone: () => "", onSome: (last) => `checked ${duration(now - last.at)} ago` }),
    ),
  }
}

/** A pending wake's row: an alarm's or a monitor's. */
export function wakeLine(entry: WakeEntry, now: number, frame: string): Line {
  if (entry.kind === "alarm") return alarmLine(entry, now)
  return monitorLine(entry, now, frame)
}

/**
 * A job's row: its id where a subagent's role goes, its note, its command,
 * its state in the words a shell's row uses (`running`, `exited 2`, `killed`)
 * and how long it has run, or ran. A running one's diamond turns.
 */
export function jobLine(job: JobEntry, now: number, frame: string): Line {
  const row = { ...blank, role: job.id, roleTone: "general", name: firstLine(job.note), status: firstLine(job.command), state: jobState(job), time: jobElapsed(job, now) } satisfies Partial<Line>
  if (runs(job)) return { ...row, glyph: frame, tone: "success" }
  if (job.state === "exited" && Option.exists(job.exitCode, (code) => code === 0)) return { ...row, glyph: glyph("done"), tone: "muted" }
  return { ...row, glyph: glyph("done"), tone: "error" }
}

/** A clock time, `14:30`, in `timeZone` (the host's own by default). */
const clock = (ms: number, timeZone?: string) =>
  new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...Option.match(Option.fromUndefinedOr(timeZone), { onNone: () => ({}), onSome: (zone) => ({ timeZone: zone }) }) }).format(ms)

/**
 * A Jobs tab row, a job's or a shell's: which it is where a subagent's role goes, its own words (jobLine, shellLine),
 * its state (`running`, or how it ended), how long it ran, and when it started (`started 14:20`).
 */
export function jobRowLine(row: JobRow, now: number, output: string, frame: string, timeZone?: string): Line {
  const started = `started ${clock(row.startedAt, timeZone)}`
  if (row.kind === "job") return { ...jobLine(row.job, now, frame), role: "job", stale: started }
  return { ...shellLine(row.shell, now, output, frame), role: "shell", roleTone: "general", stale: started }
}

export type HintCell = { readonly text: string; readonly kind: "key" | "label" | "faint" }

/**
 * The dock's hint line while it holds the keys, as Prime's hint line words a
 * key: the caret's row's keys, then ←/→ between the tabs and Esc back to the
 * composer: `Enter open · Ctrl+D interrupt · ←/→ tabs · Esc back`.
 */
export function footer(hints: ReadonlyArray<{ readonly label: string; readonly shortcut: string }>, tabs: number): HintCell[] {
  const all = [
    ...hints.flatMap((hint) => [{ key: keyLabel(hint.shortcut), label: hint.label }].filter(() => hint.shortcut !== "")),
    ...[{ key: "←/→", label: "tabs" }].filter(() => tabs > 1),
    { key: keyLabel("esc"), label: "back" },
  ]
  return all.flatMap((hint, at): HintCell[] => [
    ...[{ text: " · ", kind: "faint" as const }].filter(() => at > 0),
    { text: hint.key, kind: "key" },
    { text: ` ${hint.label}`, kind: "label" },
  ])
}
