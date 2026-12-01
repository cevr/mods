// The dock's subagent list as units on a track (tui/live.tsx draws it), as
// plain values. An orchestrate unit is the work its agents share: their call's
// description names it in the skill's form, `<role> <unit> r<N> — <purpose>
// (lane: <path>)`, and an agent whose description does not is a unit of its own,
// named by its description. Each unit is one row:
//
//   dock-routes        ●──◆──○──○  build  ×2  running bun test mods/prime · 12m
//   batch-main-3a15881 ●──●──◆──○  verify     editing · 1h 26m
//
// its name, its track (new, build, verify, landed: the stages behind it done,
// its own a diamond, the ones ahead open), its stage's word, how many of its
// agents work it now when more than one, then what its newest agent last said
// or did and how long since. Role and model show only in the opened session.
//
// The stage is read from the dock's own data, never guessed: build while an
// implementor, worker or other agent of the unit works (working, waiting or
// blocked), verify while a verifier does, new while its only live agent is a
// held start (latched); landed once a land (the root's orchestrate or work land
// call, whose metadata names each workspace it pushed) took the unit's lane
// after its last agent ended. A unit with no live agent that has not landed
// keeps its last agent's stage, dimmed (`active` false). Nothing reads a
// `landing` stage: no data says a land is under way for one unit.
//
// The list puts what is live now first: the units an agent works now (working,
// or waiting on its own shell or child), the newest activity first; then the
// ones waiting on the owner or on a held start; then the rest, the newest
// activity first. Only a unit with a live agent (working, waiting, blocked or
// held) shows; every other one, landed, done or ended unlanded, hides until
// ctrl+o.
//
// As the width shrinks the track drops first, when the row cannot keep the
// update's least room and its age beside it; then the update, then the line is
// cut where the width ends.
import { duration, fit } from "@dotfiles/opencode-subagents/line"
import type { Call, Message, Part } from "@dotfiles/opencode-subagents/family"
import type { Row, State } from "@dotfiles/opencode-subagents/subagent-row"
import { Array as Arr, Match, Option, Order, Predicate, Schema } from "effect"

export const STAGES = ["new", "build", "verify", "landed"] as const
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
    Match.orElse((): Stage => "build"),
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

/** The workspaces the lands among `messages` (the root session's) pushed: each completed land call's metadata. */
export function landsOf(messages: ReadonlyArray<Message>): ReadonlyArray<Land> {
  return messages
    .flatMap(partsOf)
    .flatMap(callOf)
    .flatMap(withInner)
    .filter((call) => call.status === "completed" && LAND_TOOLS.includes(call.tool))
    .flatMap((call) =>
      Option.match(decodeLanded(call.metadata), {
        onNone: () => [],
        onSome: (landed) => landed.landed.map((each) => ({ path: each.path, at: Option.getOrElse(Option.fromUndefinedOr(call.completed), () => 0) })),
      }),
    )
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
/** The states whose agent's own work runs now: its turn, or the shell or child it waits on. */
const RUNNING: ReadonlyArray<State> = ["working", "waiting"]

/** How live a unit is, the list's first order: 0 an agent's work runs now, 1 one waits on the owner or a held start, 2 neither. */
export type Rank = 0 | 1 | 2

const rankOf = (rows: ReadonlyArray<Row>): Rank => {
  if (rows.some((row) => RUNNING.includes(row.state))) return 0
  if (rows.some((row) => row.state === "blocked" || row.state === "latched")) return 1
  return 2
}

/** When a row last did anything, if the data says: its newest words or call, its state's start, its end. */
const lastOf = (row: Row): ReadonlyArray<number> => [row.last, row.heard, row.since, row.ended].filter(Predicate.isNumber)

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
  /** How live it is (`Rank`). */
  readonly rank: Rank
  /** When any agent of it last did anything, or it landed, if the data says. */
  readonly heard: Option.Option<number>
}

/** The agents of one unit, in the order they started. */
type Group = { readonly name: string; readonly rows: ReadonlyArray<Row>; readonly lane: Option.Option<string> }

/** A unit's agents as they are gathered, in the order they started. */
type Gathering = { readonly rows: Array<Row>; lane: Option.Option<string> }

const groupsOf = (rows: ReadonlyArray<Row>): ReadonlyArray<Group> => {
  const byName = new Map<string, Gathering>()
  rows.forEach((row) => {
    const named = namedOf(row)
    const group = Option.getOrElse(Option.fromUndefinedOr(byName.get(named.name)), (): Gathering => ({ rows: [], lane: Option.none() }))
    group.rows.push(row)
    group.lane = Option.orElse(named.lane, () => group.lane)
    byName.set(named.name, group)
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

const unitOf = (group: Group, lands: ReadonlyArray<Land>, now: number): Option.Option<Unit> =>
  Option.map(Arr.last(group.rows), (newest) => {
    const working = group.rows.filter((row) => WORKING.includes(row.state))
    const held = group.rows.filter((row) => row.state === "latched")
    const lead = Option.getOrElse(Option.orElse(Arr.last(working), () => Arr.last(held)), () => newest)
    const active = working.length + held.length > 0
    const ended = Math.max(0, ...group.rows.map((row) => Option.getOrElse(Option.fromUndefinedOr(row.ended), () => 0)))
    const landed = Option.filter(landedAt(lands, group.name, group.lane), (at) => !active && at >= ended)
    const stage = Option.match(landed, {
      onSome: (): Stage => "landed",
      onNone: () => {
        if (working.length === 0 && held.length > 0) return "new"
        return stageOfRole(namedOf(lead).role)
      },
    })
    const heard = Option.map(Arr.match([...group.rows.flatMap(lastOf), ...Option.toArray(landed)], { onEmpty: () => Option.none<ReadonlyArray<number>>(), onNonEmpty: Option.some }), (times) => Math.max(...times))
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
      rank: rankOf(group.rows),
      heard,
    }
  })

/** The list's order: the livelier first, then the newest activity first; a unit whose activity is not known last among its rank. */
const byLiveness = Order.combine(
  Order.mapInput(Order.Number, (unit: Unit) => unit.rank),
  Order.mapInput(Order.flip(Order.Number), (unit: Unit) => Option.getOrElse(unit.heard, () => Number.NEGATIVE_INFINITY)),
)

/** Every unit `rows` (all of a family's subagents, live or not, in the order they started) work, the liveliest first. */
export function unitsOf(rows: ReadonlyArray<Row>, lands: ReadonlyArray<Land>, now: number): ReadonlyArray<Unit> {
  return Arr.sort(
    groupsOf(rows).flatMap((group) => Option.toArray(unitOf(group, lands, now))),
    byLiveness,
  )
}

/** Whether a unit hides until asked (ctrl+o): no agent of it is live (it landed, it is done, or it ended unlanded). */
export const hidden = (unit: Pick<Unit, "active">): boolean => !unit.active

/** The units the list shows: the ones with no live agent only when asked (ctrl+o). */
export const shownUnits = (units: ReadonlyArray<Unit>, all: boolean): ReadonlyArray<Unit> => units.filter((unit) => all || !hidden(unit))

// ── The row ──

export type UnitKind = "mark" | "name" | "done" | "now" | "ahead" | "rail" | "stage" | "count" | "update" | "time" | "faint"
export type UnitSegment = { readonly text: string; readonly kind: UnitKind }

/** The track's marks: a stage behind the unit, its own, one ahead, and the rail between two. Each mark one cell. */
export const MARKS = { done: "●", now: "◆", ahead: "○", rail: "──" } as const
/** The track's cells: four marks and three rails. */
export const TRACK_WIDTH = STAGES.length + (STAGES.length - 1) * MARKS.rail.length
/** The widest unit name a list gives room to; a longer one is cut. */
export const NAME_MAX = 24
/** The stage word's cells: the longest, `landed`, `verify`. */
const STAGE_WIDTH = 6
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
  return { name: Math.min(NAME_MAX, widest(units.map((unit) => unit.name))), count: widest(units.map(countOf)) }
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
    { text: fit(unit.name, cols.name).padEnd(cols.name), kind: "name" },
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
