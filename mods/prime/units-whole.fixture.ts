// The dock's units worked out whole: every row of the family on every call, as the dock did before it kept them
// (units.ts `keptUnits`). The oracle of units-kept.test.ts; nothing the dock draws reads it.
import { modelID } from "@dotfiles/opencode-subagents/model"
import { live, type Row, type State, type Wait } from "@dotfiles/opencode-subagents/subagent-row"
import { Array as Arr, Match, Option } from "effect"
import { heldWords } from "./held.ts"
import { hidden, namedOf, stageOfRole, type Batch, type Land, type Named, type Unit } from "./units.ts"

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
/** A live verifier of two or more units, drawn on its batch's row. */
type Verifies = { readonly row: Row; readonly batch: string; readonly units: ReadonlyArray<string> }
/** The agents one unit's row draws, in the order they started, and the batch verifiers that work it from their own row. */
type Group = { readonly name: string; readonly rows: ReadonlyArray<Row>; readonly verifies: ReadonlyArray<Verifies>; readonly lane: Option.Option<string> }

/** A unit's agents as they are gathered, in the order they started. */
type Gathering = { readonly rows: Array<Row>; readonly verifies: Array<Verifies>; lane: Option.Option<string> }

/**
 * The units a row works: its description's unit, or, for a verifier named for a candidate batch whose units a verify
 * named (`batches`), each of those units, once.
 */
const coveredOf = (named: Named, batches: ReadonlyArray<Batch>): ReadonlyArray<string> =>
  Option.getOrElse(
    Option.filter(
      Option.map(
        Arr.findLast(batches, (batch) => named.role === "verifier" && batch.batch === named.name),
        (batch) => [...new Set(batch.units)],
      ),
      Arr.isReadonlyArrayNonEmpty,
    ),
    () => [named.name],
  )

const groupsOf = (rows: ReadonlyArray<Row>, batches: ReadonlyArray<Batch>): ReadonlyArray<Group> => {
  const byName = new Map<string, Gathering>()
  const gathered = (name: string, named: Named) => {
    const group = Option.getOrElse(Option.fromUndefinedOr(byName.get(name)), (): Gathering => ({ rows: [], verifies: [], lane: Option.none() }))
    group.lane = Option.orElse(named.lane, () => group.lane)
    byName.set(name, group)
    return group
  }
  rows.forEach((row) => {
    const named = namedOf(row)
    const units = coveredOf(named, batches)
    if (units.length < 2 || !live(row.state)) return units.forEach((name) => gathered(name, named).rows.push(row))
    // One live agent, one row: its batch's, which counts the units it verifies.
    const verifies: Verifies = { row, batch: named.name, units }
    gathered(named.name, named).rows.push(row)
    for (const name of [named.name, ...units.filter((unit) => unit !== named.name)]) gathered(name, named).verifies.push(verifies)
  })
  return [...byName].map(([name, group]) => ({ name, ...group }))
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
    Match.when({ on: "held" }, (held) => heldWords(held, now)),
    Match.when({ on: "shell" }, () => "waits on its shell"),
    Match.when({ on: "child" }, (child) => `waits on ${Option.getOrElse(Option.fromUndefinedOr(units.get(child.id)), () => "its subagent")}`),
    Match.when({ on: "you" }, (you) => `waits on you: ${you.what}`),
    Match.when({ on: "host" }, () => "waits on the host"),
    Match.exhaustive,
  )

/** A unit only a batch's verifier works now: its name at verify, under the batch's row. */
const verifiedOf = (group: Group, { row, batch }: Verifies): Unit => ({
  name: group.name, covers: [], id: Option.getOrElse(Arr.last(group.rows), () => row).id, ids: group.rows.map((own) => own.id), stage: "verify",
  landed: false, active: false, done: false, working: 0, update: "", state: row.state, age: Option.none(), wait: Option.none(), parent: Option.some(batch),
  branch: "", model: "", effort: "",
})

/** The verifier that shows `group` under its batch: none once the unit has a live agent of its own, or landed since. */
const underOf = (group: Group, lands: ReadonlyArray<Land>): Option.Option<Verifies> =>
  Option.filter(Arr.last(group.verifies), ({ row, batch }) => {
    if (batch === group.name || group.rows.some((own) => live(own.state))) return false
    const from = Math.max(0, row.since ?? 0, ...group.rows.map((own) => own.ended ?? 0))
    return group.rows.length === 0 || !Option.exists(landedAt(lands, group.name, group.lane), (at) => at >= from)
  })

const unitOf = (group: Group, lands: ReadonlyArray<Land>, now: number, units: ReadonlyMap<string, string>): Option.Option<Unit> =>
  Option.orElse(Option.map(underOf(group, lands), (verifies) => verifiedOf(group, verifies)), () => ownOf(group, lands, now, units))

const ownOf = (group: Group, lands: ReadonlyArray<Land>, now: number, units: ReadonlyMap<string, string>): Option.Option<Unit> =>
  Option.map(Arr.last(group.rows), (newest) => {
    const working = group.rows.filter((row) => WORKING.includes(row.state))
    const held = group.rows.filter((row) => row.state === "latched")
    const lead = leadOf(group.rows, newest)
    const active = working.length + held.length > 0
    const ended = Math.max(0, ...group.rows.map((row) => Option.getOrElse(Option.fromUndefinedOr(row.ended), () => 0)))
    const landed = Option.filter(landedAt(lands, group.name, group.lane), (at) => !active && at >= ended)
    const stage = stageOfRole(namedOf(lead).role)
    const age = Option.match(landed, {
      onSome: (at) => since(now, Option.some(at)),
      onNone: () =>
        Option.orElse(since(now, Option.filter(Option.fromUndefinedOr(lead.since), () => active)), () => since(now, Option.fromUndefinedOr(lead.ended))),
    })
    return {
      name: group.name,
      covers: [...new Set(group.verifies.flatMap((verifies) => Arr.filter(verifies.units, () => verifies.batch === group.name)))],
      id: lead.id,
      ids: group.rows.map((row) => row.id),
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
        (wait) => waitText(wait, Option.fromUndefinedOr(lead.since), units, now),
      ),
      parent: Option.filter(
        Option.flatMap(Option.fromUndefinedOr(lead.parent), (id) => Option.fromUndefinedOr(units.get(id))),
        (name) => name !== group.name,
      ),
      branch: "",
      ...Option.match(Option.fromUndefinedOr(lead.modelID), { onNone: () => ({ model: "", effort: "" }), onSome: (id) => ({ model: modelID(id).name, effort: modelID(id).effort }) }),
    }
  })

/**
 * Every unit `rows` (all of a family's subagents, live or not, in the order they started) work, by when each first
 * started, the newest first: a new unit comes first, and no activity, state or status moves one.
 */
export function wholeUnits(rows: ReadonlyArray<Row>, lands: ReadonlyArray<Land>, now: number, batches: ReadonlyArray<Batch> = []): ReadonlyArray<Unit> {
  const groups = groupsOf(rows, batches)
  const units = new Map(groups.flatMap((group) => group.rows.map((row) => [row.id, group.name] as const)))
  return groups.flatMap((group) => Option.toArray(unitOf(group, lands, now, units))).toReversed()
}

/** A child's tree lines: its parents' (a rail while they have a later sibling), then its own branch. */
const TREE = { mid: "├─ ", last: "└─ ", rail: "│  ", none: "   " } as const

/**
 * `units` (in the list's order) as trees: each under the unit that started it, one level per parent, its siblings in
 * the list's order; a unit whose parent is not among them at the top. Each takes its tree lines as its `branch`.
 */
function planted(units: ReadonlyArray<Unit>): ReadonlyArray<Unit> {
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

/**
 * The units with no live agent that a live unit sits under, at any depth: each stays, dimmed, as the line its live
 * descendants hang from, so none is drawn under nothing. Once its last live descendant leaves, so does it.
 */
const keptParents = (units: ReadonlyArray<Unit>): ReadonlySet<string> => {
  const byName = new Map(units.map((unit) => [unit.name, unit] as const))
  const kept = new Set<string>()
  for (const unit of units.filter((each) => !hidden(each))) {
    let above = Option.flatMap(unit.parent, (name) => Option.fromUndefinedOr(byName.get(name)))
    // Up while the parents have no live agent; a live one stands on its own, and a loop stops at a parent kept already.
    while (Option.isSome(above) && hidden(above.value) && !kept.has(above.value.name)) {
      kept.add(above.value.name)
      above = Option.flatMap(above.value.parent, (name) => Option.fromUndefinedOr(byName.get(name)))
    }
  }
  return kept
}

/**
 * The units the list shows, as trees (`planted`): the ones with no live agent only when asked (ctrl+o), after the live
 * ones; but a unit with none that a live unit sits under shows with the live ones, dimmed (`keptParents`).
 */
export const wholeShown = (units: ReadonlyArray<Unit>, all: boolean): ReadonlyArray<Unit> => {
  const kept = keptParents(units)
  const first = (unit: Unit) => !hidden(unit) || kept.has(unit.name)
  return planted([...units.filter(first), ...units.filter((unit) => all && !first(unit))])
}

