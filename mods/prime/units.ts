// The dock's subagent list as units on a track (tui/live.tsx draws it), as
// plain values. An orchestrate unit is the work its agents share: their call's
// description names it in the skill's form, `<role> <unit> r<N> — <purpose>
// (lane: <path>)`, and an agent whose description does not is a unit of its own,
// named by its description. Each unit is one row, in columns every row of the
// list shares, a column left blank on a row that has nothing for it:
//
//   dock-plan           ◆──○──○  plan          opus high         3m  reading the spec
//   dock-routes         ●──◆──○  implement ×2  opus high        12m  running bun test mods/prime
//   batch-main-3a15881  ●──●──◆  verify        fable medium  1h 26m  editing
//
// its name, its track (a mark per role's stage: plan, implement, verify; the
// stages behind it done, its own a diamond, the ones ahead open), its stage's
// word (`landed` or `done` once finished, every mark through its own done),
// how many of its
// agents work it now when more than one, the model its agent runs on (its
// family's name and effort), how long since, then its status: what its newest
// agent last said or did. A unit no agent works while one is live (waiting,
// blocked or held) has what it waits on as its status, from the row's `wait`:
//
//   handle-cleanup  ●──◆──○  implement  opus high     10m  waits on you: Drop the old handles?
//   └─ wake-scan    ●──◆──○  implement  neon       2m 00s  held: rate limit · 7m left
//   dock-waits      ●──◆──○  implement  opus high  5m 00s  waits on scan-rows
//   ├─ probe-tree   ●──◆──○  implement             4m 00s  waits on its shell
//   └─ scan-rows    ●──◆──○  implement  neon       1m 00s  reading mods/prime/units.ts
//
// A unit started by another unit's agent sits under it, its tree lines one
// level per parent (`planted`); on a phone a cell a level, past three levels its
// depth (`4›`), and a nested row keeps its name's room. A unit with no live
// agent that a live one sits under stays, dimmed, while any does. Only the subagent tree is drawn: which unit
// waits for another's land is not in the dock's data.
//
// The stage is read from the dock's own data, never guessed: plan while a
// planner of the unit works or is held, implement while an
// implementor, worker or other agent does, verify while
// a verifier does. One live agent is one row: a candidate batch's verifier, while it
// works two or more units (the root's verify call named them in its metadata), is
// one row named for the batch, with their count (`4 units`), and ctrl+o lists the
// units' names under it; a unit has its own row when an agent of its own works it.
// Once the verifier ended, each unit has its verdict on its own row. A batch of one
// unit is that unit's row; one that names none, such as main's, is its own. No data says a unit has a planner, so a unit
// whose first agent is an implementor shows plan behind it, done. Landing is no
// stage and has no mark: a unit is `landed` once a land (the root's orchestrate
// or work land call, whose metadata names each workspace it pushed) took its lane
// after its last agent ended, every mark of its track done and its word
// `landed`. A unit with no live agent that has not landed keeps its last
// agent's stage, dimmed (`active` false). Nothing reads a land under way: no
// data says a land is under way for one unit.
//
// The list keeps the order the units first started in, the newest first: a
// new one comes in at the top, and no activity, state or status moves a row.
// Only a unit with a live agent (working, waiting, blocked or held) shows;
// every other one, landed, done or ended unlanded, hides until ctrl+o, which
// lists them after the live ones.
//
// As the width shrinks, for the whole list at once (`unitColumns`), the
// model's effort drops first, then the model, then the track, then the name
// gives up its width; a row's update drops before its age, and the line is cut
// where the width ends.
//
// A root starts thousands of subagents in its life and works a few dozen at a time, so the units are kept
// (`keptUnits`), not worked out again: an agent's description is parsed once, and only an agent whose row changed
// is placed again. A unit is read (its state, age and wait) only while it shows: the live ones, and the ones they
// hang under. The finished ones are read when they are listed (ctrl+o).
import { duration, fit } from "@dotfiles/opencode-subagents/line"
import { modelID } from "@dotfiles/opencode-subagents/model"
import { live, type Row, type State, type Wait } from "@dotfiles/opencode-subagents/subagent-row"
import { Array as Arr, Equal, Match, Option } from "effect"
import { heldWords } from "./held.ts"

/** The work a unit goes through, one stage per role, in order: a planner's, an implementor's, a verifier's. */
export const STAGES = ["plan", "implement", "verify"] as const
export type Stage = (typeof STAGES)[number]

/** The words a description may start with that name the agent's role, ahead of its unit. */
const ROLE_WORDS: ReadonlyArray<string> = ["planner", "implementor", "verifier", "worker"]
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
    Match.when("planner", (): Stage => "plan"),
    Match.when("verifier", (): Stage => "verify"),
    Match.orElse((): Stage => "implement"),
  )

/** A workspace a land pushed, and when the land ended. */
export type Land = { readonly path: string; readonly at: number }

/** A candidate batch a verify built, and the units it covers. */
export type Batch = { readonly batch: string; readonly units: ReadonlyArray<string> }

/** A path without its trailing slashes. */
const bare = (path: string) => path.replace(/\/+$/, "")
/** A path's last folder. */
const folderOf = (path: string) => Option.getOrElse(Arr.last(bare(path).split("/")), () => "")

/** When each workspace last landed, by its path and by its last folder. */
type Landed = { readonly byPath: ReadonlyMap<string, number>; readonly byFolder: ReadonlyMap<string, number> }

const landedOf = (lands: ReadonlyArray<Land>): Landed => {
  const byPath = new Map<string, number>()
  const byFolder = new Map<string, number>()
  const later = (times: Map<string, number>, key: string, at: number) =>
    times.set(key, Math.max(at, Option.getOrElse(Option.fromUndefinedOr(times.get(key)), () => at)))
  for (const land of lands) {
    later(byPath, bare(land.path), land.at)
    later(byFolder, folderOf(land.path), land.at)
  }
  return { byPath, byFolder }
}

/** When `lane` (else a workspace named `name`) last landed. */
const landedAt = (lands: Landed, name: string, lane: Option.Option<string>): Option.Option<number> =>
  Option.fromUndefinedOr(
    Option.match(lane, {
      onNone: () => lands.byFolder.get(name),
      onSome: (path) => lands.byPath.get(bare(path)),
    }),
  )

/** The states an agent works a unit in now. */
const WORKING: ReadonlyArray<State> = ["working", "waiting", "blocked"]
/** One unit as its row reads it. */
export type Unit = {
  readonly name: string
  /** The units its live batch verifier works, two or more, which its row counts (`4 units`); none on any other row. */
  readonly covers: ReadonlyArray<string>
  /** The session its row opens: its newest working agent, else its newest. */
  readonly id: string
  /** Every agent's session, in the order they started. */
  readonly ids: ReadonlyArray<string>
  readonly stage: Stage
  /** Whether a land took its lane after its last agent ended: every mark of its track is done and its word reads `landed`. */
  readonly landed: boolean
  /** Whether any agent of it is live (working, waiting, blocked or a held start); a unit that is not is dimmed. */
  readonly active: boolean
  /**
   * Whether it is finished: every agent ended, no lane named (a worker, a verifier batch, a free-form subagent), so
   * nothing is left to land: its track's marks through its stage are done and its stage word reads `done`.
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
  /** While no agent of it works but one is live: what it waits on, in a few words (`waits on its shell`). */
  readonly wait: Option.Option<string>
  /** The unit whose agent started its newest agent, when that is not the root. */
  readonly parent: Option.Option<string>
  /** Its tree lines in the list: one level per parent (`├─ `), none at the top (`shownUnits`). */
  readonly branch: string
  /** The model its row's agent runs on, by its family's name (`opus`, `neon`), else empty (`modelID`). */
  readonly model: string
  /** The effort that model runs at, else empty. */
  readonly effort: string
}

/**
 * The groups an agent is in: every one (`names`), the ones whose row draws it (`works`), and the units a live batch
 * verifier has under its batch's one row (`covers`).
 */
type Placed = { readonly names: ReadonlyArray<string>; readonly works: ReadonlyArray<string>; readonly covers: ReadonlyArray<string> }

/** An agent as it is kept: its row, what its description names, the groups it is in, and its place among the rows. */
type Agent = { row: Row; named: Named; placed: Placed; at: number }

/** The agents of one unit, in the order they started; the lane is the newest one said. */
type Group = { readonly name: string; agents: ReadonlyArray<Agent>; lane: Option.Option<string> }

/**
 * The units a row works: its description's unit, or, for a verifier named for a candidate batch whose units a verify
 * named (`batches`), each of those units, once.
 */
const coveredOf = (named: Named, batches: ReadonlyArray<Batch>): ReadonlyArray<string> =>
  Option.getOrElse(
    Option.filter(
      Option.map(
        Arr.findLast(batches, (batch) => named.role === "verifier" && batch.batch === named.name),
        (batch) => Arr.dedupe(batch.units),
      ),
      Arr.isReadonlyArrayNonEmpty,
    ),
    () => [named.name],
  )

/**
 * Where `row` is drawn. One live agent is one row: while a batch's verifier works two or more units it is on its
 * batch's row alone, and in each unit's group only as what verifies it. Once it ends, each unit has its verdict.
 */
const placedOf = (row: Row, named: Named, batches: ReadonlyArray<Batch>): Placed => {
  const units = coveredOf(named, batches)
  if (units.length < 2 || !live(row.state)) return { names: units, works: units, covers: [] }
  return { names: Arr.dedupe([named.name, ...units]), works: [named.name], covers: units }
}

/** The order units first started in: by their first agent, then as that agent's batch names them. */
const byStart = (a: Group, b: Group): number => {
  const placeOf = (group: Group) =>
    Option.match(Arr.head(group.agents), { onNone: () => [0, 0] as const, onSome: (first) => [first.at, first.placed.names.indexOf(group.name)] as const })
  const [at, within] = placeOf(a)
  const [otherAt, otherWithin] = placeOf(b)
  return at - otherAt || within - otherWithin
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

/** The unit whose row draws a session, by its name. */
type NameOf = (id: string) => Option.Option<string>

/** What `wait` reads as on the row: the subagent waited on by its unit's name. */
const waitText = (wait: Wait, nameOf: NameOf, now: number): string =>
  Match.value(wait).pipe(
    Match.when({ on: "held" }, (held) => heldWords(held, now)),
    Match.when({ on: "shell" }, () => "waits on its shell"),
    Match.when({ on: "child" }, (child) => `waits on ${Option.getOrElse(nameOf(child.id), () => "its subagent")}`),
    Match.when({ on: "you" }, (you) => `waits on you: ${you.what}`),
    Match.when({ on: "host" }, () => "waits on the host"),
    Match.exhaustive,
  )

/**
 * The unit `group` while `verifier`, on its batch's row, verifies it and no agent of its own (`own`) works it: its name
 * at verify under that row (ctrl+o lists it), with no model, time or words, which are the verifier's and said there.
 */
const verifiedOf = (group: Group, own: ReadonlyArray<Row>, verifier: Agent): Unit => ({
  ...BLANK,
  name: group.name,
  id: Option.getOrElse(Arr.last(own), () => verifier.row).id,
  ids: own.map((row) => row.id),
  stage: "verify",
  state: verifier.row.state,
  parent: Arr.head(verifier.placed.works),
})

/** The model and effort each row's agent runs on, read from its name once per row: the units are read again each tick. */
const models = new WeakMap<Row, Pick<Unit, "model" | "effort">>()
const modelOf = (row: Row): Pick<Unit, "model" | "effort"> =>
  Option.getOrElse(Option.fromUndefinedOr(models.get(row)), () => {
    const read = Option.match(Option.fromUndefinedOr(row.modelID), {
      onNone: () => ({ model: "", effort: "" }),
      onSome: (id) => {
        const { name, effort } = modelID(id)
        return { model: name, effort }
      },
    })
    models.set(row, read)
    return read
  })

const unitOf = (group: Group, lands: Landed, now: number, nameOf: NameOf): Option.Option<Unit> => {
  const own = group.agents.filter((agent) => agent.placed.works.includes(group.name))
  const verifiers = group.agents.filter((agent) => !own.includes(agent))
  const rows = own.map((agent) => agent.row)
  // The verifier on its batch's row, unless the unit has a row of its own to show: a live agent, or a land since.
  const verifier = Option.filter(Arr.last(verifiers), (agent) => {
    const from = Math.max(0, agent.row.since ?? 0, ...rows.map((row) => row.ended ?? 0))
    const landed = Option.exists(landedAt(lands, group.name, group.lane), (at) => at >= from)
    return rows.length === 0 || (!landed && !rows.some((row) => live(row.state)))
  })
  if (Option.isSome(verifier)) return Option.some(verifiedOf(group, rows, verifier.value))
  return Option.map(Arr.last(rows), (newest) => {
    const working = rows.filter((row) => WORKING.includes(row.state))
    const held = rows.filter((row) => row.state === "latched")
    const lead = leadOf(rows, newest)
    const active = working.length + held.length > 0
    const ended = Math.max(0, ...rows.map((row) => Option.getOrElse(Option.fromUndefinedOr(row.ended), () => 0)))
    const landed = Option.filter(landedAt(lands, group.name, group.lane), (at) => !active && at >= ended)
    const stage = stageOfRole(namedOf(lead).role)
    const age = Option.match(landed, {
      onSome: (at) => since(now, Option.some(at)),
      onNone: () =>
        Option.orElse(since(now, Option.filter(Option.fromUndefinedOr(lead.since), () => active)), () => since(now, Option.fromUndefinedOr(lead.ended))),
    })
    return {
      name: group.name,
      covers: Arr.dedupe(own.flatMap((agent) => agent.placed.covers)),
      id: lead.id,
      ids: rows.map((row) => row.id),
      stage,
      landed: Option.isSome(landed),
      active,
      done: !active && Option.isNone(landed) && Option.isNone(group.lane),
      working: working.length,
      update: lead.update,
      state: lead.state,
      age,
      wait: Option.map(
        Option.filter(Option.fromUndefinedOr(lead.wait), () => lead.state !== "working" && live(lead.state)),
        (wait) => waitText(wait, nameOf, now),
      ),
      parent: Option.filter(
        Option.flatMap(Option.fromUndefinedOr(lead.parent), nameOf),
        (name) => name !== group.name,
      ),
      branch: "",
      ...modelOf(lead),
    }
  })
}

/** A family's units as `keptUnits` last took them. */
export type Units = {
  /** How many units there are, live or not. */
  readonly size: number
  /** The units with a live agent, their names sorted. */
  readonly working: ReadonlyArray<string>
  /** The units the list shows unasked, as trees (`shownUnits` without the finished ones): none other is read. */
  readonly front: (now: number) => ReadonlyArray<Unit>
  /** Every unit, by when each first started, the newest first: no activity, state or status moves one. */
  readonly every: (now: number) => ReadonlyArray<Unit>
  /** The units whose rows draw the session `id`, in the same order: a live batch verifier's is its batch. */
  readonly holding: (id: string, now: number) => ReadonlyArray<Unit>
}

/** Lands as read, and what they landed. */
type Ground = { readonly lands: ReadonlyArray<Land>; readonly landed: ReturnType<typeof landedOf> }

/** Takes a family's rows (all of its subagents, live or not, in the order they started), its lands and its batches. */
export type TakeUnits = {
  (rows: ReadonlyArray<Row>, lands: ReadonlyArray<Land>, batches: ReadonlyArray<Batch>): Units
  /** Takes only the rows that are another object since the last take: no row started, left or moved. */
  readonly changed: (rows: ReadonlyArray<Row>, lands: ReadonlyArray<Land>, batches: ReadonlyArray<Batch>) => Units
}

/**
 * A family's units, kept from one take to the next. A row that is the same object as at the last take is not looked
 * at (subagent-row.ts keeps a row whose session did not change), so a take reads the rows that changed and the units
 * they work, however many finished before. Only rows in another order, or other batches, group everything again.
 */
export function keptUnits(): TakeUnits {
  let agents: ReadonlyArray<Agent> = []
  let batched: ReadonlyArray<Batch> = []
  const byRow = new Map<Row, Agent>()
  const byID = new Map<string, Agent>()
  const groups = new Map<string, Group>()
  /** The units with a live agent. */
  const working = new Set<string>()
  /** The units whose agents changed in this take. */
  const touched = new Set<string>()

  const groupOf = (name: string) => Option.fromUndefinedOr(groups.get(name))
  const leave = (agent: Agent) => {
    for (const name of agent.placed.names) {
      touched.add(name)
      Option.map(groupOf(name), (group) => {
        group.agents = group.agents.filter((each) => each !== agent)
      })
    }
  }
  const join = (agent: Agent) => {
    for (const name of agent.placed.names) {
      touched.add(name)
      const group = Option.getOrElse(groupOf(name), (): Group => ({ name, agents: [], lane: Option.none() }))
      group.agents = [...group.agents, agent]
      groups.set(name, group)
    }
  }
  const index = (agent: Agent) => {
    byRow.set(agent.row, agent)
    byID.set(agent.row.id, agent)
  }
  const add = (row: Row, at: number): Agent => {
    const named = namedOf(row)
    const agent: Agent = { row, named, placed: placedOf(row, named, batched), at }
    index(agent)
    join(agent)
    return agent
  }
  const renew = (agent: Agent, row: Row) => {
    leave(agent)
    byRow.delete(agent.row)
    agent.row = row
    agent.named = namedOf(row)
    agent.placed = placedOf(row, agent.named, batched)
    index(agent)
    join(agent)
  }
  const remove = (agent: Agent) => {
    leave(agent)
    byRow.delete(agent.row)
    byID.delete(agent.row.id)
  }
  const regroup = (rows: ReadonlyArray<Row>) => {
    for (const kept of [byRow, byID, groups, working, touched]) kept.clear()
    agents = rows.map(add)
  }
  /** The agent `row` was at the last take, by its object, else by its session. */
  const known = (row: Row) => Option.orElse(Option.fromUndefinedOr(byRow.get(row)), () => Option.fromUndefinedOr(byID.get(row.id)))

  /** Rows as many as before and each of the same session: the ones that are another object are placed again. */
  const inPlace = (rows: ReadonlyArray<Row>): boolean => {
    if (rows.length !== agents.length) return false
    const changed = agents.filter((agent) => agent.row !== rows[agent.at])
    const pairs = changed.flatMap((agent) => Option.toArray(Option.map(Arr.get(rows, agent.at), (row) => ({ agent, row }))))
    if (pairs.some(({ agent, row }) => agent.row.id !== row.id)) return false
    pairs.forEach(({ agent, row }) => renew(agent, row))
    return true
  }
  /** Rows that started or left: every agent takes its new place, and only the ones that came, changed or left are read. */
  const moved = (rows: ReadonlyArray<Row>) => {
    const was = agents
    let last = -1
    let ordered = true
    const next = rows.map((row, at) =>
      Option.match(known(row), {
        onNone: () => add(row, at),
        onSome: (agent) => {
          ordered = ordered && agent.at > last
          last = agent.at
          agent.at = at
          if (agent.row !== row) renew(agent, row)
          return agent
        },
      }),
    )
    if (!ordered) return regroup(rows)
    was.filter((agent) => next[agent.at] !== agent).forEach(remove)
    agents = next
  }
  /** Puts a touched unit's agents in order again, with its lane and whether it is live; one with no agent left goes. */
  const settle = (name: string) => {
    working.delete(name)
    Option.map(groupOf(name), (group) => {
      if (group.agents.length === 0) return groups.delete(name)
      group.agents = group.agents.toSorted((a, b) => a.at - b.at)
      group.lane = Option.flatMap(Arr.findLast(group.agents, (agent) => Option.isSome(agent.named.lane)), (agent) => agent.named.lane)
      return group.agents.some((agent) => live(agent.row.state) && agent.placed.works.includes(name)) && working.add(name)
    })
  }
  /** The unit `id` works; the last to start of several. */
  const nameOf: NameOf = (id) =>
    Option.flatMap(Option.fromUndefinedOr(byID.get(id)), (agent) => {
      if (agent.placed.works.length === 1) return Arr.head(agent.placed.works)
      return Option.map(Arr.last(agent.placed.works.flatMap((name) => Option.toArray(groupOf(name))).toSorted(byStart)), (group) => group.name)
    })

  /** The lands as last read: a root lands for as long as it lives, and most takes bring no land. */
  let ground: Ground = { lands: [], landed: landedOf([]) }

  const settled = (lands: ReadonlyArray<Land>): Units => {
    touched.forEach(settle)
    touched.clear()
    if (ground.lands !== lands) ground = { lands, landed: landedOf(lands) }
    const { landed } = ground
    const read = (names: Iterable<string>, now: number): ReadonlyArray<Unit> =>
      Array.from(new Set(names))
        .flatMap((name) => Option.toArray(groupOf(name)))
        .toSorted((a, b) => byStart(b, a))
        .flatMap((group) => Option.toArray(unitOf(group, landed, now, nameOf)))
    return {
      size: groups.size,
      working: [...working].toSorted(),
      front: (now) => {
        const shown = read(working, now)
        const above = keptParents(shown, (name) => Option.flatMap(groupOf(name), (group) => unitOf(group, landed, now, nameOf)))
        if (above.size === 0) return planted(shown)
        return planted(read([...working, ...above], now))
      },
      every: (now) => read(groups.keys(), now),
      holding: (id, now) => read(Option.match(Option.fromUndefinedOr(byID.get(id)), { onNone: () => [], onSome: (agent) => agent.placed.works }), now),
    }
  }

  const take = (rows: ReadonlyArray<Row>, lands: ReadonlyArray<Land>, batches: ReadonlyArray<Batch>) => {
    const same = Equal.equals(batches, batched)
    batched = batches
    if (!same) regroup(rows)
    else if (!inPlace(rows)) moved(rows)
    return settled(lands)
  }
  const changed: TakeUnits["changed"] = (rows, lands, batches) => {
    for (const row of rows) Option.map(Option.filter(known(row), (agent) => agent.row !== row), (agent) => renew(agent, row))
    if (Equal.equals(batches, batched)) return settled(lands)
    batched = batches
    regroup(agents.map((agent) => agent.row))
    return settled(lands)
  }
  return Object.assign(take, { changed })
}

/** Every unit `rows` work, read once (`Units.every`). */
export const unitsOf = (rows: ReadonlyArray<Row>, lands: ReadonlyArray<Land>, now: number, batches: ReadonlyArray<Batch> = []): ReadonlyArray<Unit> =>
  keptUnits()(rows, lands, batches).every(now)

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
  const children = Map.groupBy(units, (unit) => key(parentOf(unit)))
  const under = (name: Option.Option<string>) => Option.getOrElse(Option.fromUndefinedOr(children.get(key(name))), (): Array<Unit> => [])
  const walk = (name: Option.Option<string>, lines: string, seen: ReadonlySet<string>): ReadonlyArray<Unit> => {
    const below = under(name).filter((unit) => !seen.has(unit.name))
    return below.flatMap((unit, at) => {
      const last = at === below.length - 1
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

/**
 * The units with no live agent that a live unit sits under, at any depth: each stays, dimmed, as the line its live
 * descendants hang from, so none is drawn under nothing. Once its last live descendant leaves, so does it. `find`
 * gives a unit by its name.
 */
const keptParents = (units: ReadonlyArray<Unit>, find: (name: string) => Option.Option<Unit>): ReadonlySet<string> => {
  const kept = new Set<string>()
  for (const unit of units.filter((each) => !hidden(each))) {
    let above = Option.flatMap(unit.parent, find)
    // Up while the parents have no live agent; a live one stands on its own, and a loop stops at a parent kept already.
    while (Option.isSome(above) && hidden(above.value) && !kept.has(above.value.name)) {
      kept.add(above.value.name)
      above = Option.flatMap(above.value.parent, find)
    }
  }
  return kept
}

/**
 * The units the list shows, as trees (`planted`): the ones with no live agent only when asked (ctrl+o), after the live
 * ones; but a unit with none that a live unit sits under shows with the live ones, dimmed (`keptParents`).
 */
export const shownUnits = (units: ReadonlyArray<Unit>, all: boolean): ReadonlyArray<Unit> => {
  const byName = new Map(units.map((unit) => [unit.name, unit] as const))
  const kept = keptParents(units, (name) => Option.fromUndefinedOr(byName.get(name)))
  const first = (unit: Unit) => !hidden(unit) || kept.has(unit.name)
  return planted([...units.filter(first), ...units.filter((unit) => all && !first(unit))])
}

/** The cells a wide row's tree lines take a level (`├─ `). */
const LEVEL = Array.from(TREE.mid).length
/** A unit's depth in the list: how many parents it is drawn under (`planted`). */
export const depthOf = (unit: Pick<Unit, "branch">): number => Math.floor(cells(unit.branch) / LEVEL)
/** The levels a phone's row indents, a cell each; deeper, a depth mark (`4›`) as wide says how deep. */
export const NARROW_DEPTH_CAP = 3

/**
 * A row's tree lines on a phone (`branch`, a wide row's): a cell a level and a space before the name, so nesting
 * takes a phone's name little room; past `NARROW_DEPTH_CAP` levels the depth itself (`  5› `), as wide as the cap's.
 */
export function twigOf(branch: string): string {
  const depth = depthOf({ branch })
  if (depth === 0) return ""
  if (depth > NARROW_DEPTH_CAP) return `${`${depth}›`.padStart(NARROW_DEPTH_CAP)} `
  // A level on a phone is one cell, the wide level's first: `├`, `└`, `│` or a space.
  const levels = Array.from({ length: depth }, (_, at) => branch.slice(at * LEVEL, (at + 1) * LEVEL))
  return `${levels.map((level) => level.slice(0, 1)).join("")} `
}

/** A unit as a phone's row draws it: its tree lines a cell a level (`twigOf`). */
const narrowed = (unit: Unit): Unit => ({ ...unit, branch: twigOf(unit.branch) })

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

export type UnitKind = "mark" | "branch" | "name" | "wait" | "done" | "now" | "ahead" | "rail" | "stage" | "count" | "model" | "update" | "time" | "faint"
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

const cells = (text: string) => Array.from(text).length

/** `×N` while N agents work the unit, N above one, and `N units` while a batch's verifier works N; else nothing. */
export const countOf = (unit: Pick<Unit, "working" | "covers">): string =>
  [...[`×${unit.working}`].filter(() => unit.working > 1), ...[`${unit.covers.length} units`].filter(() => unit.covers.length > 0)].join(" ")

/** The widest the model column grows; a longer name is cut. */
const MODEL_MAX = 16
/** The least room a row's status keeps before a column gives way. */
const STATUS_MIN = 12
/** The time column's least width: `1h 08m`. */
const TIME_MIN = 6

/**
 * The columns every row of one list shares, so each starts at one x on every row: the name's width (the tree lines
 * inside it), whether the track shows, whether the stage word does, the count's and the model's widths (0: none), and whether the model column
 * shows the effort, and the time column's width.
 */
export type UnitColumns = {
  readonly name: number
  readonly track: boolean
  /** Whether the stage word shows: the first column to give way. */
  readonly stage: boolean
  readonly count: number
  readonly model: number
  readonly effort: boolean
  /** The time column's width, before the status. */
  readonly time: number
}

/** A unit's model as its column reads it: its name, the effort after it when `effort`. */
const modelText = (unit: Pick<Unit, "model" | "effort">, effort: boolean) =>
  [unit.model, ...Arr.filter([unit.effort], (said) => effort && said !== "" && unit.model !== "")].join(" ")

/** Cells a row takes before its status, in `cols`. */
const columnsWidth = (cols: UnitColumns) => cells(textOf(columnsOf(BLANK, cols, Option.none())))

/**
 * The columns of `units` on rows `width` cells wide, each wide enough for its widest entry. While the status cannot
 * keep its least room the stage word goes first (the track says the stage), then the model's effort, then the model,
 * then the track, then the name gives up its width down to `NAME_MIN`; the time column stays.
 */
export function unitColumns(units: ReadonlyArray<Unit>, width: number): UnitColumns {
  const widest = (texts: ReadonlyArray<string>) => Math.max(0, ...texts.map(cells))
  const name = Math.min(NAME_MAX, widest(units.map((unit) => `${unit.branch}${unit.name}`)))
  const count = widest(units.map(countOf))
  const time = Math.max(TIME_MIN, widest(units.flatMap((unit) => Option.toArray(Option.map(unit.age, duration)))))
  const model = (effort: boolean) => Math.min(MODEL_MAX, widest(units.map((unit) => modelText(unit, effort))))
  const options: ReadonlyArray<UnitColumns> = [
    { name, track: true, stage: true, count, model: model(true), effort: true, time },
    { name, track: true, stage: false, count, model: model(true), effort: true, time },
    { name, track: true, stage: false, count, model: model(false), effort: false, time },
    { name, track: true, stage: false, count, model: 0, effort: false, time },
    { name, track: false, stage: false, count, model: 0, effort: false, time },
  ]
  const fits = (cols: UnitColumns) => columnsWidth(cols) + STATUS_MIN <= width
  return Option.getOrElse(Arr.findFirst(options, fits), () => {
    const bare: UnitColumns = { name: 0, track: false, stage: false, count, model: 0, effort: false, time }
    return { ...bare, name: Math.max(Math.min(name, NAME_MIN), Math.min(name, width - columnsWidth(bare) - STATUS_MIN)) }
  })
}

/** The unit's stage word: `landed` once it landed, `done` once it is done, else its stage. */
const wordOf = (unit: Place): string => either(unit.landed, "landed", either(unit.done, "done", unit.stage))

/** A track mark's glyph. */
const glyphOf = (kind: UnitKind): string => {
  if (kind === "done") return MARKS.done
  if (kind === "now") return MARKS.now
  return MARKS.ahead
}

/** Where a unit is on its track: its stage, and whether it is done (every mark through its stage filled) or landed (every mark filled). */
type Place = Pick<Unit, "stage" | "done" | "landed">

const markKind = (at: number, place: Place): UnitKind => {
  const stage = STAGES.indexOf(place.stage)
  if (place.landed || at < stage || (place.done && at === stage)) return "done"
  if (at === stage) return "now"
  return "ahead"
}

/**
 * The unit's track: a mark per stage, the rail between, the stage's own mark a diamond; once the unit is done its mark
 * is filled, once it landed every mark is.
 */
export const track = (place: Place): ReadonlyArray<UnitSegment> =>
  STAGES.flatMap((_, at) => {
    const kind = markKind(at, place)
    const rail: UnitSegment = { text: MARKS.rail, kind: "rail" }
    return [...Arr.filter([rail], () => at > 0), { text: glyphOf(kind), kind }]
  })

/**
 * One unit as one line of at most `width` cells, in the list's shared columns (`unitColumns`): its name, its track,
 * its stage, its count, its model and how long since its newest agent entered its state (right-aligned), each in its
 * column and blank where the unit has none, then its status, which starts at one x on every row and runs to the row's
 * end: what it waits on, else what it last said or did. `mark` leads
 * inside a subagent's view with the mark column (`true` for the unit of the session shown).
 */
export function unitLine(unit: Unit, width: number, cols: UnitColumns, mark: Option.Option<boolean>): ReadonlyArray<UnitSegment> {
  const columns = columnsOf(unit, cols, mark)
  // The status runs to the row's end, the one cell whose length varies.
  const room = Math.max(0, width - columns.reduce((sum, segment) => sum + cells(segment.text), 0))
  const status = Option.match(unit.wait, {
    onSome: (wait): ReadonlyArray<UnitSegment> => [{ text: fit(wait, room), kind: "wait" }],
    onNone: () => Arr.filter([{ text: fit(unit.update, room), kind: "update" as const }], () => unit.update !== "" && room >= Math.min(UPDATE_MIN, cells(unit.update))),
  })
  return cut([...columns, ...status], width)
}

/** A unit with nothing in any column, to measure the columns by. */
const BLANK: Unit = {
  name: "", covers: [], id: "", ids: [], stage: "plan", landed: false, active: false, done: false, working: 0, update: "", state: "working",
  age: Option.none(), wait: Option.none(), parent: Option.none(), branch: "", model: "", effort: "",
}

/** The row's lead: the mark column inside a subagent's view, its name, and its track; what stays put on a phone. */
const rowLead = (unit: Unit, cols: UnitColumns, mark: Option.Option<boolean>): ReadonlyArray<UnitSegment> => {
  const gap: UnitSegment = { text: GAP, kind: "faint" }
  return [
    ...Option.match(mark, {
      onNone: (): ReadonlyArray<UnitSegment> => [],
      onSome: (marked): ReadonlyArray<UnitSegment> => [{ text: either(marked, "› ", "  "), kind: "mark" }],
    }),
    ...named(unit, cols.name),
    gap,
    ...Arr.filter([...track(unit), gap], () => cols.track),
  ]
}

/** The row's columns after its lead and before its status: its stage, its count, its model and how long. */
const restOf = (unit: Unit, cols: UnitColumns): ReadonlyArray<UnitSegment> => {
  const gap: UnitSegment = { text: GAP, kind: "faint" }
  const model: ReadonlyArray<UnitSegment> = [{ text: fit(modelText(unit, cols.effort), cols.model).padEnd(cols.model), kind: "model" }]
  // How long, right-aligned in its column, so its digits changing moves no other cell.
  const time: UnitSegment = { text: Option.getOrElse(Option.map(unit.age, duration), () => "").padStart(cols.time), kind: "time" }
  if (cols.stage)
    return [
      { text: wordOf(unit).padEnd(STAGE_WIDTH), kind: "stage" },
      ...Arr.filter([{ text: ` ${countOf(unit).padEnd(cols.count)}`, kind: "count" as const }], () => cols.count > 0),
      ...Arr.filter([gap, ...model], () => cols.model > 0),
      gap,
      time,
      gap,
    ]
  // With no stage word, each column is followed by its gap.
  return [
    ...Arr.filter([{ text: countOf(unit).padEnd(cols.count), kind: "count" as const }, gap], () => cols.count > 0),
    ...Arr.filter([...model, gap], () => cols.model > 0),
    time,
    gap,
  ]
}

/** The row's columns before its status, in `cols`. */
const columnsOf = (unit: Unit, cols: UnitColumns, mark: Option.Option<boolean>): ReadonlyArray<UnitSegment> => [...rowLead(unit, cols, mark), ...restOf(unit, cols)]

/** The least room a phone's row keeps for the part that moves after its lead. */
export const MOVING_MIN = 16
/** The least of its name a nested phone's row keeps (the name's own cells when fewer), even at depth `NARROW_DEPTH_CAP` on 40 cells. */
export const NESTED_NAME_MIN = 16
/**
 * The least room a phone's row keeps after its lead while a nested row keeps `NESTED_NAME_MIN` of its name: what a
 * 40-cell terminal's row (rows.ts `rowWidth`) leaves at depth `NARROW_DEPTH_CAP` inside a subagent's view, its mark
 * column taken: 38 - 2 - (4 + 16) - 2 - 7 - 2. The marquee moves the rest through it.
 */
const NESTED_MOVING_MIN = 5

/**
 * The columns of `units` on a phone's rows `width` cells wide (`lead` cells of mark column before them), whose
 * rows move rather than drop a column: no stage word (the track says it), the track, the model with its effort, the
 * count and the time. The name gives up its width, down to `NAME_MIN`, so the part that moves keeps `MOVING_MIN`.
 */
export function narrowColumns(all: ReadonlyArray<Unit>, width: number, lead = 0): UnitColumns {
  const units = all.map(narrowed)
  const widest = (texts: ReadonlyArray<string>) => Math.max(0, ...texts.map(cells))
  const full = Math.min(NAME_MAX, widest(units.map((unit) => `${unit.branch}${unit.name}`)))
  const around = lead + cells(GAP) + TRACK_WIDTH + cells(GAP)
  const name = Math.max(Math.min(full, NAME_MIN), Math.min(full, width - around - MOVING_MIN))
  // A nested row's tree lines take no name's room: the column widens for them, the part that moves giving way.
  const nested = widest(units.flatMap((unit) => Arr.filter([`${unit.branch}${fit(unit.name, NESTED_NAME_MIN)}`], () => unit.branch !== "")))
  return {
    name: Math.max(name, Math.min(nested, width - around - NESTED_MOVING_MIN)),
    track: true,
    stage: false,
    count: widest(units.map(countOf)),
    model: Math.min(MODEL_MAX, widest(units.map((unit) => modelText(unit, true)))),
    effort: true,
    time: Math.max(TIME_MIN, widest(units.flatMap((unit) => Option.toArray(Option.map(unit.age, duration))))),
  }
}

/** A phone's row in two parts: its lead, which stays put, and the rest, whole, which moves (marquee.ts). */
export type UnitParts = { readonly lead: ReadonlyArray<UnitSegment>; readonly rest: ReadonlyArray<UnitSegment> }

/** One unit as a phone draws it, in `cols` (`narrowColumns`): its lead, and the rest with its status whole, uncut. */
export function unitParts(unit: Unit, cols: UnitColumns, mark: Option.Option<boolean>): UnitParts {
  const status = Option.match(unit.wait, {
    onSome: (wait): ReadonlyArray<UnitSegment> => [{ text: wait, kind: "wait" }],
    onNone: () => Arr.filter([{ text: unit.update, kind: "update" as const }], () => unit.update !== ""),
  })
  const rest = [...restOf(unit, cols), ...status]
  // No padding at the row's end: a row whose status is blank ends at its last word.
  return { lead: rowLead(narrowed(unit), cols, mark), rest: cut(rest, cells(textOf(rest))) }
}

/** The least a name keeps of its column while the row makes room for its status. */
const NAME_MIN = 8

/** Its tree lines, then its name cut to the column's `room`, padded to it. */
const named = (unit: Unit, room: number): ReadonlyArray<UnitSegment> => {
  const branch = fit(unit.branch, room)
  const left = room - cells(branch)
  return [...Arr.filter([{ text: branch, kind: "branch" as const }], () => branch !== ""), { text: fit(unit.name, left).padEnd(left), kind: "name" }]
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
