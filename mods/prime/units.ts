// The dock's subagent list as units on a track (tui/live.tsx draws it), as
// plain values. An orchestrate unit is the work its agents share: their call's
// description names it in the skill's form, `<role> <unit> r<N> — <purpose>
// (lane: <path>)`, and an agent whose description does not is a unit of its own,
// named by its description. Each unit is one row:
//
//   dock-routes        ◆──○──○  implement ×2  running bun test mods/prime · 12m
//   batch-main-3a15881 ●──◆──○  verify        editing · 1h 26m
//
// its name, its track (implement, verify, landed: the stages behind it done,
// its own a diamond, the ones ahead open), its stage's word, how many of its
// agents work it now when more than one, then what its newest agent last said
// or did and how long since. Role and model show only in the opened session.
// A unit no agent works while one is live (waiting, blocked or held) reads
// what it waits on in place of its stage word, from the row's `wait`:
//
//   dock-waits         ◆──○──○  waits on scan-rows
//   ├─ scan-rows       ◆──○──○  implement  reading mods/prime/units.ts · 1m 00s
//   └─ probe-tree      ◆──○──○  waits on its shell (4m 00s)
//   handle-cleanup     ◆──○──○  waits on you: Drop the old handles?
//   └─ wake-scan       ◆──○──○  held: rate limit until 14:20
//
// A unit started by another unit's agent sits under it, its tree lines one
// level per parent (`planted`). Only the subagent tree is drawn: which unit
// waits for another's land is not in the dock's data.
//
// The stage is read from the dock's own data, never guessed: implement while an
// implementor, worker or other agent of the unit works or is held, verify while
// a verifier does (a candidate batch's verifier works each unit the root's verify
// call named in its metadata, on that unit's own row; a batch with none, such as
// main's, keeps a row of its own); landed once a land (the root's orchestrate or work land
// call, whose metadata names each workspace it pushed) took the unit's lane
// after its last agent ended. A unit with no live agent that has not landed
// keeps its last agent's stage, dimmed (`active` false). Nothing reads a
// `landing` stage: no data says a land is under way for one unit.
//
// The list keeps the order the units first started in, the newest first: a
// new one comes in at the top, and no activity, state or status moves a row.
// Only a unit with a live agent (working, waiting, blocked or held) shows;
// every other one, landed, done or ended unlanded, hides until ctrl+o, which
// lists them after the live ones.
//
// As the width shrinks the track drops first, when the row cannot keep the
// update's least room and its age beside it; then the update, then the line is
// cut where the width ends.
import { duration, fit } from "@dotfiles/opencode-subagents/line"
import type { Call, Message, Part } from "@dotfiles/opencode-subagents/family"
import { live, type Row, type State, type Wait } from "@dotfiles/opencode-subagents/subagent-row"
import { Array as Arr, Match, Option, Schema } from "effect"

export const STAGES = ["implement", "verify", "landed"] as const
export type Stage = (typeof STAGES)[number]

/** The words a description may start with that name the agent's role, ahead of its unit. */
const ROLE_WORDS: ReadonlyArray<string> = ["implementor", "verifier", "worker"]
/** `<unit> r<N>[ — <purpose>][ (lane: <path>)]`, the rest of the skill's form after the role. */
const FORM = /^(\S+) r\d+(?:\s+[—–-]\s+.*?)?(?:\s*\(lane:\s*([^)]*)\))?\s*$/

/** An agent's unit as its description names it: the unit's name, its lane when said, and the agent's role. */
export type Named = { readonly name: string; readonly lane: Option.Option<string>; readonly role: string }

/** The unit `row`'s description names, else the description itself as a unit of its own. */
export function namedOf(row: Pick<Row, "role" | "unit">): Named {
  const text = row.unit.trim()
  const words = text.split(/\s+/)
  const first = Option.getOrElse(Arr.head(words), () => "")
  const worded = ROLE_WORDS.includes(first)
  const role = Option.getOrElse(Option.liftPredicate(first, () => worded), () => row.role)
  const rest = Option.getOrElse(Option.liftPredicate(words.slice(1).join(" "), () => worded), () => text)
  return Option.match(Option.fromNullishOr(FORM.exec(rest)), {
    onNone: () => ({ name: text, lane: Option.none(), role }),
    onSome: (match) => ({
      name: Option.getOrElse(Option.fromUndefinedOr(match[1]), () => text),
      lane: Option.filter(Option.map(Option.fromUndefinedOr(match[2]), (lane) => lane.trim()), (lane) => lane !== ""),
      role,
    }),
  })
}

/** The stage an agent of `role` works a unit at. */
export const stageOfRole = (role: string): Stage =>
  Match.value(role).pipe(
    Match.when("verifier", (): Stage => "verify"),
    Match.orElse((): Stage => "implement"),
  )

/** A workspace a land pushed, and when the land ended. */
export type Land = { readonly path: string; readonly at: number }

/** The tools whose land pushes workspaces: orchestrate's, and the work plugin's (and its alias). */
const LAND_TOOLS: ReadonlyArray<string> = ["orchestrate", "work", "rift"]
const Landed = Schema.Struct({ action: Schema.Literal("land"), landed: Schema.Array(Schema.Struct({ path: Schema.String })) })
const decodeLanded = Schema.decodeUnknownOption(Landed)

const partsOf = (message: Message): ReadonlyArray<Part> => {
  if (message.type !== "assistant") return []
  return message.parts
}
const callOf = (part: Part): ReadonlyArray<Call> => {
  if (part.type !== "call") return []
  return [part]
}
/**
 * A call and the calls a kernel cell made in it, in order. An inner call carries no time of its own, so it takes its
 * kernel call's end: the land ended by then, and that is after any agent that ended before the cell's land.
 */
const withInner = (call: Call): ReadonlyArray<Call> => [
  call,
  ...Option.getOrElse(Option.fromUndefinedOr(call.calls), () => []).flatMap((inner) => withInner({ ...inner, completed: inner.completed ?? call.completed })),
]

/** The completed calls among `messages`, kernel cells' inner calls too, of one of `tools`. */
const completedOf = (messages: ReadonlyArray<Message>, tools: ReadonlyArray<string>): ReadonlyArray<Call> =>
  messages
    .flatMap(partsOf)
    .flatMap(callOf)
    .flatMap(withInner)
    .filter((call) => call.status === "completed" && tools.includes(call.tool))

/** The workspaces the lands among `messages` (the root session's) pushed: each completed land call's metadata. */
export function landsOf(messages: ReadonlyArray<Message>): ReadonlyArray<Land> {
  return completedOf(messages, LAND_TOOLS)
    .flatMap((call) =>
      Option.match(decodeLanded(call.metadata), {
        onNone: () => [],
        onSome: (landed) => landed.landed.map((each) => ({ path: each.path, at: Option.getOrElse(Option.fromUndefinedOr(call.completed), () => 0) })),
      }),
    )
}

/** A candidate batch a verify built, and the units it covers. */
export type Batch = { readonly batch: string; readonly units: ReadonlyArray<string> }
const Verified = Schema.Struct({ action: Schema.Literal("verify"), batch: Schema.String, units: Schema.Array(Schema.String) })
const decodeVerified = Schema.decodeUnknownOption(Verified)

/** The candidate batches the verifies among `messages` (the root session's) built: each completed verify call's metadata. */
export function batchesOf(messages: ReadonlyArray<Message>): ReadonlyArray<Batch> {
  return completedOf(messages, ["orchestrate"]).flatMap((call) => Option.toArray(Option.map(decodeVerified(call.metadata), ({ batch, units }): Batch => ({ batch, units }))))
}

/** A path without its trailing slashes. */
const bare = (path: string) => path.replace(/\/+$/, "")
/** A path's last folder. */
const folderOf = (path: string) => Option.getOrElse(Arr.last(bare(path).split("/")), () => "")

/** When `lane` (else a workspace named `name`) last landed. */
const landedAt = (lands: ReadonlyArray<Land>, name: string, lane: Option.Option<string>): Option.Option<number> => {
  const ours = (land: Land) =>
    Option.match(lane, {
      onNone: () => folderOf(land.path) === name,
      onSome: (path) => bare(path) === bare(land.path),
    })
  return Option.map(Arr.match(lands.filter(ours), { onEmpty: () => Option.none<ReadonlyArray<Land>>(), onNonEmpty: Option.some }), (found) =>
    Math.max(...found.map((land) => land.at)),
  )
}

/** The states an agent works a unit in now. */
const WORKING: ReadonlyArray<State> = ["working", "waiting", "blocked"]
/** One unit as its row reads it. */
export type Unit = {
  readonly name: string
  /** The session its row opens: its newest working agent, else its newest. */
  readonly id: string
  /** Every agent's session, in the order they started. */
  readonly ids: ReadonlyArray<string>
  readonly stage: Stage
  /** Whether any agent of it is live (working, waiting, blocked or a held start); a unit that is not is dimmed. */
  readonly active: boolean
  /**
   * Whether it is finished: every agent ended, no lane named (a worker, a verifier batch, a free-form subagent), so
   * nothing is left to land: its track's last mark is filled and its stage word reads `done`.
   */
  readonly done: boolean
  /** How many of its agents work it now. */
  readonly working: number
  /** What its newest agent last said or did. */
  readonly update: string
  /** Its newest agent's state, whose colour its update takes. */
  readonly state: State
  /** How long since its newest agent entered its state (live), else since it ended or the unit landed. */
  readonly age: Option.Option<number>
  /** While no agent of it works but one is live: what it waits on, in a few words (`waits on its shell (3m)`). */
  readonly wait: Option.Option<string>
  /** The unit whose agent started its newest agent, when that is not the root. */
  readonly parent: Option.Option<string>
  /** Its tree lines in the list: one level per parent (`├─ `), none at the top (`shownUnits`). */
  readonly branch: string
}

/** The agents of one unit, in the order they started. */
type Group = { readonly name: string; readonly rows: ReadonlyArray<Row>; readonly lane: Option.Option<string> }

/** A unit's agents as they are gathered, in the order they started. */
type Gathering = { readonly rows: Array<Row>; lane: Option.Option<string> }

/**
 * The units a row works: its description's unit, or, for a verifier named for a candidate batch whose units a verify
 * named (`batches`), each of those units, so the batch's verifier shows on their rows at verify.
 */
const coveredOf = (named: Named, batches: ReadonlyArray<Batch>): ReadonlyArray<string> =>
  Option.getOrElse(
    Option.filter(
      Option.map(
        Arr.findLast(batches, (batch) => named.role === "verifier" && batch.batch === named.name),
        (batch) => batch.units,
      ),
      Arr.isReadonlyArrayNonEmpty,
    ),
    () => [named.name],
  )

const groupsOf = (rows: ReadonlyArray<Row>, batches: ReadonlyArray<Batch>): ReadonlyArray<Group> => {
  const byName = new Map<string, Gathering>()
  rows.forEach((row) => {
    const named = namedOf(row)
    for (const name of coveredOf(named, batches)) {
      const group = Option.getOrElse(Option.fromUndefinedOr(byName.get(name)), (): Gathering => ({ rows: [], lane: Option.none() }))
      group.rows.push(row)
      group.lane = Option.orElse(named.lane, () => group.lane)
      byName.set(name, group)
    }
  })
  return [...byName].map(([name, group]) => ({ name, rows: group.rows, lane: group.lane }))
}

/** A time from `at` to `now`, when the data says `at`. */
const since = (now: number, at: Option.Option<number>) => Option.map(at, (from) => Math.max(0, now - from))

/** `yes` when `chosen`, else `no`. */
const either = <A>(chosen: boolean, yes: A, no: A): A => {
  if (chosen) return yes
  return no
}

/** The states an agent leads its unit's row in, the first found first: its work shows over a wait, the owner's over its own. */
const LEADS: ReadonlyArray<State> = ["working", "blocked", "waiting", "latched"]

/** The unit's agent its row reads: the newest working, else blocked, waiting or held, else its newest. */
const leadOf = (rows: ReadonlyArray<Row>, newest: Row): Row =>
  Option.getOrElse(Arr.findFirst(LEADS, (state) => Arr.findLast(rows, (row) => row.state === state)), () => newest)

/** What `wait` reads as on the row: the subagent waited on by its unit's name (`units`, by session). */
const waitText = (wait: Wait, since: Option.Option<number>, units: ReadonlyMap<string, string>, now: number): string =>
  Match.value(wait).pipe(
    Match.when({ on: "held" }, (held) => `held: ${held.what}`),
    Match.when({ on: "shell" }, () => `waits on its shell${Option.match(since, { onNone: () => "", onSome: (at) => ` (${duration(now - at)})` })}`),
    Match.when({ on: "child" }, (child) => `waits on ${Option.getOrElse(Option.fromUndefinedOr(units.get(child.id)), () => "its subagent")}`),
    Match.when({ on: "you" }, (you) => `waits on you: ${you.what}`),
    Match.when({ on: "host" }, () => "waits on the host"),
    Match.exhaustive,
  )

const unitOf = (group: Group, lands: ReadonlyArray<Land>, now: number, units: ReadonlyMap<string, string>): Option.Option<Unit> =>
  Option.map(Arr.last(group.rows), (newest) => {
    const working = group.rows.filter((row) => WORKING.includes(row.state))
    const held = group.rows.filter((row) => row.state === "latched")
    const lead = leadOf(group.rows, newest)
    const active = working.length + held.length > 0
    const ended = Math.max(0, ...group.rows.map((row) => Option.getOrElse(Option.fromUndefinedOr(row.ended), () => 0)))
    const landed = Option.filter(landedAt(lands, group.name, group.lane), (at) => !active && at >= ended)
    const stage = Option.match(landed, {
      onSome: (): Stage => "landed",
      onNone: () => stageOfRole(namedOf(lead).role),
    })
    const age = Option.match(landed, {
      onSome: (at) => since(now, Option.some(at)),
      onNone: () =>
        Option.orElse(since(now, Option.filter(Option.fromUndefinedOr(lead.since), () => active)), () => since(now, Option.fromUndefinedOr(lead.ended))),
    })
    return {
      name: group.name,
      id: lead.id,
      ids: group.rows.map((row) => row.id),
      stage,
      active,
      done: !active && Option.isNone(landed) && Option.isNone(group.lane),
      working: working.length,
      update: lead.update,
      state: lead.state,
      age,
      wait: Option.map(
        Option.filter(Option.fromUndefinedOr(lead.wait), () => lead.state !== "working" && live(lead.state)),
        (wait) => waitText(wait, Option.fromUndefinedOr(lead.since), units, now),
      ),
      parent: Option.filter(
        Option.flatMap(Option.fromUndefinedOr(lead.parent), (id) => Option.fromUndefinedOr(units.get(id))),
        (name) => name !== group.name,
      ),
      branch: "",
    }
  })

/**
 * Every unit `rows` (all of a family's subagents, live or not, in the order they started) work, by when each first
 * started, the newest first: a new unit comes first, and no activity, state or status moves one.
 */
export function unitsOf(rows: ReadonlyArray<Row>, lands: ReadonlyArray<Land>, now: number, batches: ReadonlyArray<Batch> = []): ReadonlyArray<Unit> {
  const groups = groupsOf(rows, batches)
  const units = new Map(groups.flatMap((group) => group.rows.map((row) => [row.id, group.name] as const)))
  return groups.flatMap((group) => Option.toArray(unitOf(group, lands, now, units))).toReversed()
}

/** Whether a unit hides until asked (ctrl+o): no agent of it is live (it landed, it is done, or it ended unlanded). */
export const hidden = (unit: Pick<Unit, "active">): boolean => !unit.active

/** A child's tree lines: its parents' (a rail while they have a later sibling), then its own branch. */
const TREE = { mid: "├─ ", last: "└─ ", rail: "│  ", none: "   " } as const

/**
 * `units` (in the list's order) as trees: each under the unit that started it, one level per parent, its siblings in
 * the list's order; a unit whose parent is not among them at the top. Each takes its tree lines as its `branch`.
 */
export function planted(units: ReadonlyArray<Unit>): ReadonlyArray<Unit> {
  const names = new Set(units.map((unit) => unit.name))
  const parentOf = (unit: Unit) => Option.filter(unit.parent, (name) => names.has(name))
  // The top's key is no name a unit has.
  const key = (name: Option.Option<string>) => Option.getOrElse(name, () => "\u0000")
  const under = (name: Option.Option<string>) => units.filter((unit) => key(parentOf(unit)) === key(name))
  const walk = (name: Option.Option<string>, lines: string, seen: ReadonlySet<string>): ReadonlyArray<Unit> => {
    const children = under(name).filter((unit) => !seen.has(unit.name))
    return children.flatMap((unit, at) => {
      const last = at === children.length - 1
      const branch = Option.match(name, { onNone: () => "", onSome: () => `${lines}${either(last, TREE.last, TREE.mid)}` })
      const deeper = Option.match(name, { onNone: () => "", onSome: () => `${lines}${either(last, TREE.none, TREE.rail)}` })
      return [{ ...unit, branch }, ...walk(Option.some(unit.name), deeper, new Set([...seen, unit.name]))]
    })
  }
  const drawn = walk(Option.none(), "", new Set())
  // A unit in a loop of parents has no top: it shows at the top, in the list's order, never dropped.
  const kept = new Set(drawn.map((unit) => unit.name))
  return [...drawn, ...units.filter((unit) => !kept.has(unit.name))]
}

/** The units the list shows, as trees (`planted`): the ones with no live agent only when asked (ctrl+o), after the live ones. */
export const shownUnits = (units: ReadonlyArray<Unit>, all: boolean): ReadonlyArray<Unit> =>
  planted([...units.filter((unit) => !hidden(unit)), ...units.filter((unit) => all && hidden(unit))])

/** The colour a unit's state draws its diamond, its stage word and what it waits on in. */
export type StateTone = "accent" | "dim" | "warning" | "faint"

/** Working the accent, waiting on its own work or a hold dim, waiting on the owner the warning; with no live agent faint. */
export const toneOf = (unit: Pick<Unit, "active" | "state">): StateTone =>
  Match.value(unit.state).pipe(
    Match.when((state) => !unit.active || !live(state), (): StateTone => "faint"),
    Match.when("working", (): StateTone => "accent"),
    Match.when("blocked", (): StateTone => "warning"),
    Match.orElse((): StateTone => "dim"),
  )

// ── The row ──

export type UnitKind = "mark" | "branch" | "name" | "wait" | "done" | "now" | "ahead" | "rail" | "stage" | "count" | "update" | "time" | "faint"
export type UnitSegment = { readonly text: string; readonly kind: UnitKind }

/** The track's marks: a stage behind the unit, its own, one ahead, and the rail between two. Each mark one cell. */
export const MARKS = { done: "●", now: "◆", ahead: "○", rail: "──" } as const
/** The track's cells: three marks and two rails. */
export const TRACK_WIDTH = STAGES.length + (STAGES.length - 1) * MARKS.rail.length
/** The widest unit name a list gives room to; a longer one is cut. */
export const NAME_MAX = 24
/** The stage word's cells: the longest, `implement`. */
const STAGE_WIDTH = 9
/** The least room an update is shown in; with less it drops. */
const UPDATE_MIN = 8
const GAP = "  "
const SEP = " · "

const cells = (text: string) => Array.from(text).length

/** `×N` while N agents work the unit, N above one; else nothing. */
export const countOf = (unit: Pick<Unit, "working">): string => [`×${unit.working}`].filter(() => unit.working > 1).join("")

/** The widths the rows of one list share, so their tracks and stages line up. */
export type UnitColumns = { readonly name: number; readonly count: number }

export function unitColumns(units: ReadonlyArray<Unit>): UnitColumns {
  const widest = (texts: ReadonlyArray<string>) => Math.max(0, ...texts.map(cells))
  return { name: Math.min(NAME_MAX, widest(units.map((unit) => `${unit.branch}${unit.name}`))), count: widest(units.map(countOf)) }
}

/** A track mark's glyph. */
const glyphOf = (kind: UnitKind): string => {
  if (kind === "done") return MARKS.done
  if (kind === "now") return MARKS.now
  return MARKS.ahead
}

const markKind = (at: number, stage: number, done: boolean): UnitKind => {
  if (at < stage || (done && at === stage)) return "done"
  if (at === stage) return "now"
  return "ahead"
}

/** The unit's track: a mark per stage, the rail between, the stage's own mark a diamond (filled once the unit is done). */
export const track = (stage: Stage, done: boolean): ReadonlyArray<UnitSegment> =>
  STAGES.flatMap((_, at) => {
    const kind = markKind(at, STAGES.indexOf(stage), done)
    const rail: UnitSegment = { text: MARKS.rail, kind: "rail" }
    return [...Arr.filter([rail], () => at > 0), { text: glyphOf(kind), kind }]
  })

/**
 * One unit as one line of at most `width` cells, in the list's shared columns; `mark` leads inside a subagent's
 * view with the mark column (`true` for the unit of the session shown).
 */
export function unitLine(unit: Unit, width: number, cols: UnitColumns, mark: Option.Option<boolean>): ReadonlyArray<UnitSegment> {
  const lead = Option.match(mark, {
    onNone: (): ReadonlyArray<UnitSegment> => [],
    onSome: (marked): ReadonlyArray<UnitSegment> => [{ text: either(marked, "› ", "  "), kind: "mark" }],
  })
  return Option.match(unit.wait, {
    onSome: (wait) => waitLine(unit, wait, width, cols, lead),
    onNone: () => workLine(unit, width, cols, lead),
  })
}

/** The least a name keeps of its column while the row makes room for what it waits on. */
const NAME_MIN = 8

/** Its tree lines, then its name cut to the column's `room`, padded to it. */
const named = (unit: Unit, room: number): ReadonlyArray<UnitSegment> => {
  const branch = fit(unit.branch, room)
  const left = room - cells(branch)
  return [...Arr.filter([{ text: branch, kind: "branch" as const }], () => branch !== ""), { text: fit(unit.name, left).padEnd(left), kind: "name" }]
}

/**
 * A unit no agent works while one is live: its name, its track, what it waits on in place of its stage word. As the
 * width shrinks the name gives up its column down to `NAME_MIN` first, then the track drops, then the line is cut.
 */
function waitLine(unit: Unit, wait: string, width: number, cols: UnitColumns, lead: ReadonlyArray<UnitSegment>): ReadonlyArray<UnitSegment> {
  const before = lead.reduce((sum, segment) => sum + cells(segment.text), 0)
  const least = Math.min(cols.name, NAME_MIN)
  const room = (others: number) => Math.max(least, Math.min(cols.name, width - before - others - cells(wait)))
  const tracked = before + least + cells(GAP) + TRACK_WIDTH + cells(GAP) + cells(wait) <= width
  const gap: UnitSegment = { text: GAP, kind: "faint" }
  const name = room(either(tracked, cells(GAP) + TRACK_WIDTH + cells(GAP), cells(GAP)))
  return cut([...lead, ...named(unit, name), gap, ...Arr.filter([...track(unit.stage, unit.done), gap], () => tracked), { text: wait, kind: "wait" }], width)
}

function workLine(unit: Unit, width: number, cols: UnitColumns, lead: ReadonlyArray<UnitSegment>): ReadonlyArray<UnitSegment> {
  const count: ReadonlyArray<UnitSegment> = Arr.filter([{ text: ` ${countOf(unit).padEnd(cols.count)}`, kind: "count" }], () => cols.count > 0)
  const time = Option.map(unit.age, duration)
  const widthOf = (segments: ReadonlyArray<UnitSegment>) => segments.reduce((sum, segment) => sum + cells(segment.text), 0)
  const fixed = widthOf(lead) + cols.name + cells(GAP) + STAGE_WIDTH + widthOf(count)
  const tail = Option.match(time, { onNone: () => 0, onSome: (text) => cells(SEP) + cells(text) })
  const wanted = Math.min(UPDATE_MIN, cells(unit.update))
  // The track stays while the update keeps its least room and the age beside it.
  const tracked = width - fixed - TRACK_WIDTH - cells(GAP) - cells(GAP) >= wanted + tail
  const room = width - fixed - Number(tracked) * (TRACK_WIDTH + cells(GAP)) - cells(GAP) - tail
  const update = Arr.filter([fit(unit.update, room)], () => unit.update !== "" && room >= wanted)
  const after: ReadonlyArray<UnitSegment> = [
    ...update.flatMap((text): ReadonlyArray<UnitSegment> => [{ text: GAP, kind: "faint" }, { text, kind: "update" }]),
    ...Option.match(time, {
      onNone: (): ReadonlyArray<UnitSegment> => [],
      onSome: (text): ReadonlyArray<UnitSegment> => [{ text: either(update.length > 0, SEP, GAP), kind: "faint" }, { text, kind: "time" }],
    }),
  ]
  const gap: UnitSegment = { text: GAP, kind: "faint" }
  const segments: ReadonlyArray<UnitSegment> = [
    ...lead,
    ...named(unit, cols.name),
    gap,
    ...Arr.filter([...track(unit.stage, unit.done), gap], () => tracked),
    { text: either(unit.done, "done", unit.stage).padEnd(STAGE_WIDTH), kind: "stage" },
    ...count,
    ...after,
  ]
  return cut(segments, width)
}

/** `segments` cut where `width` ends, nothing drawn after the cut, and no padding at the line's end. */
function cut(segments: ReadonlyArray<UnitSegment>, width: number): ReadonlyArray<UnitSegment> {
  const drawn: Array<UnitSegment> = []
  let left = width
  for (const segment of segments) {
    const text = fit(segment.text, left)
    if (text) drawn.push({ ...segment, text })
    if (text !== segment.text) break
    left -= cells(text)
  }
  while (drawn.length > 0 && Option.exists(Arr.last(drawn), (last) => last.text.trim() === "")) drawn.pop()
  return Arr.match(drawn, {
    onEmpty: () => drawn,
    onNonEmpty: (all) => [...all.slice(0, -1), { ...Arr.lastNonEmpty(all), text: Arr.lastNonEmpty(all).text.trimEnd() }],
  })
}

/** The text of a line, its segments joined. */
export const textOf = (segments: ReadonlyArray<UnitSegment>): string => segments.map((segment) => segment.text).join("")
