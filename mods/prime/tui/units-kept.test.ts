// The dock's units kept from one change to the next (units.ts `keptUnits`): over any history of a family they are the
// units a whole recomputation gives (units-whole.fixture.ts), and what a change or a clock step reads is the live
// units and the finished ones they hang under, however many the root ever started. Reads are counted, never timed.
import { describe, expect, test } from "bun:test"
import type { Message, Session, StepShown } from "@dotfiles/opencode-subagents/family"
import { stepped, live, subagents, type Row } from "@dotfiles/opencode-subagents/subagent-row"
import { keptFamily } from "@dotfiles/opencode-subagents/kept-family"
import { Array as Arr, Option } from "effect"
import fc from "fast-check"
import { keptUnits, shownUnits, textOf, unitColumns, unitLine, unitsOf, type Batch, type Land, type Unit } from "../units.ts"
import { dockUnits } from "./dock-units.ts"
import { wholeShown, wholeUnits } from "../units-whole.fixture.ts"

const NOW = 10_000_000
const LANE = "/w/.work/mods"
const MOST_LIVE = 60

const STATES = ["done", "failed", "cancelled", "idle", "undetermined"] as const
const ROLES = ["implementor", "planner", "verifier", "worker"] as const

/** One thing that happens in a family; its numbers pick among what is there, wrapped to its size. */
const step = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constant("start" as const), under: fc.nat(), unit: fc.nat(12), role: fc.nat(3), lane: fc.boolean() }) },
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("says" as const), who: fc.nat() }) },
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("ends" as const), who: fc.nat(), as: fc.constantFrom(...STATES) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constantFrom("asks" as const, "shell" as const, "hold" as const, "renamed" as const, "again" as const, "gone" as const), who: fc.nat() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("placed" as const), who: fc.nat() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constantFrom("read" as const, "clock" as const, "pane" as const, "paneEnds" as const, "paneGone" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constantFrom("land" as const, "verify" as const), unit: fc.nat(12), other: fc.nat(12) }) },
  // A batch of one to eight units and its verifier, started by the root as a verify does.
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("batch" as const), first: fc.nat(12), size: fc.integer({ min: 1, max: 8 }) }) },
)
type Step = typeof step extends fc.Arbitrary<infer A> ? A : never

const session = (id: string, created: number, extra: Partial<Session> = {}): Session => ({
  id, time: { created, busy: NOW + created }, running: true, shells: [], shellsRead: true, permissions: [], questions: [], messages: [], ...extra,
})
const calls = (child: string, description: string): Message => ({
  type: "assistant",
  parts: [{ type: "call", tool: "subagent", status: "completed", input: { description, agent: "worker" }, metadata: { sessionID: child } }],
})

/** A family with `finished` subagents behind it, and the steps that change it. */
function world(finished: number) {
  let sessions: ReadonlyArray<Session> = []
  let root = session("root", 0)
  let lands: ReadonlyArray<Land> = []
  let batches: ReadonlyArray<Batch> = []
  let panes: ReadonlyArray<Row> = []
  let now = NOW
  let count = 0
  const set = (id: string, change: (was: Session) => Session) => {
    sessions = sessions.map((each) => Option.getOrElse(Option.map(Option.liftPredicate(each, () => each.id === id), change), () => each))
    if (id === "root") root = change(root)
  }
  const pick = <A>(from: ReadonlyArray<A>, at: number) => Arr.get(from, at % Math.max(1, from.length))
  const running = () => sessions.filter((each) => each.running || each.shells.length > 0 || each.questions.length > 0)
  const start = (parent: string, description: string, extra: Partial<Session> = {}) => {
    count++
    const id = `ses_${count}`
    sessions = [...sessions, session(id, count, { parentID: parent, agent: "worker", model: "claude-opus-5-5:high", ...extra })]
    set(parent, (was) => ({ ...was, messages: [...was.messages, calls(id, description)] }))
  }
  const stopped = (as: (typeof STATES)[number]): Partial<Session> => {
    const at = { running: false, shells: [], questions: [] }
    if (as === "done") return { ...at, outcome: "succeeded" }
    if (as === "failed") return { ...at, outcome: "failed" }
    if (as === "cancelled") return { ...at, outcome: "interrupted" }
    if (as === "undetermined") return { ...at, execution: { kind: "undetermined", at: now } }
    return at
  }
  const ended = (was: Session, as: (typeof STATES)[number]): Session => ({ ...was, ...stopped(as), time: { ...was.time, idle: now } })
  const past = Array.from({ length: finished }, (_, at) => ({ id: `old_${at}`, unit: `old-${Math.floor(at / 2)}` }))
  sessions = past.map(({ id }, at) => {
    // Every seventh sits under the one before it.
    const parentID = Option.getOrElse(Option.map(Option.filter(Arr.get(past, at - 1), () => at % 7 === 0), (above) => above.id), () => "root")
    return ended(session(id, at - finished, { parentID, agent: "worker" }), "done")
  })
  root = { ...root, messages: past.map(({ id, unit }, at) => calls(id, `implementor ${unit} r${at % 2 + 1} — old work (lane: ${LANE}/${unit})`)) }
  const act = (each: Step) => {
    now += 700
    if (each.kind === "start") {
      if (running().length >= MOST_LIVE) Option.map(pick(running(), each.under), (one) => set(one.id, (was) => ended(was, "done")))
      const parent = Option.match(Option.filter(pick(sessions, each.under), () => each.under % 3 !== 0), { onNone: () => "root", onSome: (one) => one.id })
      const lane = [` — work (lane: ${LANE}/unit-${each.unit})`].filter(() => each.lane).join("")
      return start(parent, `${ROLES[each.role]} unit-${each.unit} r1${lane}`)
    }
    if (each.kind === "says")
      return Option.map(pick(running(), each.who), (one) => set(one.id, (was) => ({ ...was, messages: [...was.messages, { type: "assistant", parts: [{ type: "words", text: `Now at ${now}.`, at: now }] }] })))
    if (each.kind === "ends") return Option.map(pick(running(), each.who), (one) => set(one.id, (was) => ended(was, each.as)))
    if (each.kind === "asks") return Option.map(pick(running(), each.who), (one) => set(one.id, (was) => ({ ...was, questions: ["Which one?"] })))
    if (each.kind === "shell") return Option.map(pick(running(), each.who), (one) => set(one.id, (was) => ({ ...was, running: false, shells: [{ id: "sh_1", command: "bun test" }] })))
    if (each.kind === "hold")
      return start("root", "implementor held r1", { running: false, time: { created: count + 1 }, latch: { hold: "pace", reason: "rate limit", opensAt: now + 60_000, at: now } })
    if (each.kind === "renamed")
      return Option.map(pick(sessions, each.who), (one) => {
        const message = calls(one.id, `verifier renamed-${each.who % 5} r2`)
        set(Option.getOrElse(Option.fromUndefinedOr(one.parentID), () => "root"), (was) => ({ ...was, messages: [...was.messages, message] }))
      })
    if (each.kind === "again") return Option.map(pick(sessions, each.who), (one) => set(one.id, () => session(one.id, one.time.created, { parentID: one.parentID, agent: "worker", messages: one.messages })))
    // Under another parent, as the newest there: its row, and those under it, take another place.
    if (each.kind === "placed") return Option.map(pick(sessions, each.who), (one) => set(one.id, (was) => ({ ...was, parentID: "root", time: { ...was.time, created: ++count } })))
    if (each.kind === "gone") {
      return Option.map(pick(sessions, each.who), (one) => {
        sessions = sessions.filter((other) => other.id !== one.id)
      })
    }
    if (each.kind === "read") {
      // Read again whole, as after a reconnect: every session another object that says the same.
      sessions = sessions.map((one) => ({ ...one }))
      return
    }
    if (each.kind === "land") {
      lands = [...lands, { path: `${LANE}/unit-${each.unit}/`, at: now }, { path: `${LANE}/old-${each.other}`, at: now }]
      return
    }
    if (each.kind === "verify") {
      batches = [...batches, { batch: `unit-${each.unit}`, units: [`unit-${each.other}`, `batch-${each.unit}`] }]
      return
    }
    if (each.kind === "batch") {
      const batch = `cand-${batches.length}`
      batches = [...batches, { batch, units: Array.from({ length: each.size }, (_, at) => `unit-${(each.first + at) % 13}`) }]
      return start("root", `verifier ${batch} r1`)
    }
    if (each.kind === "pane") panes = [...panes, { id: `pane_${count++}`, depth: 0, role: "worker", tone: "worker", unit: `worker pane-${count} r1`, state: "working", update: "types", since: now }]
    if (each.kind === "paneEnds") panes = panes.map((row, at) => Option.getOrElse(Option.map(Option.liftPredicate(row, () => at === 0), (first): Row => ({ ...first, state: "done", ended: now })), () => row))
    if (each.kind === "paneGone") panes = panes.slice(1)
  }
  const family = (each: ReadonlyArray<Session>) => ({ root: "root", sessions: [root, ...each] })
  return {
    act,
    /** The family's sessions and the panes' rows apart, as the dock takes them. */
    parts: () => ({ sessions: family(sessions).sessions, panes }),
    look: () => ({ now, lands, batches, ids: sessions.map((each) => each.id), rows: [...subagents(family(sessions), "root"), ...panes] }),
    /** The rows with nothing kept: every session another object. */
    afresh: () => [...subagents(family(sessions.map((each) => ({ ...each }))), "root"), ...panes],
  }
}

/**
 * One live agent is one row: every live session is on exactly one row that has a live agent. Two agents of one unit
 * share its row, which says how many (`×2`), so with those counted the rows are as many as the live sessions.
 */
const oneRowEach = (rows: ReadonlyArray<Row>, shown: ReadonlyArray<Unit>) => {
  const alive = rows.flatMap((row) => Arr.filter([row.id], () => live(row.state)))
  const on = shown.flatMap((unit) => Arr.filter([unit.ids.filter((id) => alive.includes(id))], () => unit.active))
  expect(on.flat().toSorted()).toEqual(alive.toSorted())
  const shared = on.reduce((sum, ids) => sum + ids.length - 1, 0)
  expect(on.length).toBe(alive.length - shared)
  expect(on.every((ids) => ids.length > 0)).toBe(true)
}

describe("the units kept are the units worked out whole", () => {
  /** The dock's own take (dock-units.ts), handed the rows that changed alone, with ledger steps that come now and then. */
  const dock = () => {
    const kept = keptFamily("root")
    const take = dockUnits()
    let held = new Map<string, Session>()
    let ids: ReadonlyArray<string> = []
    let steps: ReadonlyMap<string, StepShown> = new Map()
    return ({ look, parts }: ReturnType<typeof world>, turn: number) => {
      const { sessions, panes } = parts()
      const { now, lands, batches } = look()
      const names = sessions.map((each) => each.id)
      if (names.join() !== ids.join()) ids = names
      kept.take(ids, new Map(sessions.filter((each) => held.get(each.id) !== each).map((each) => [each.id, each])))
      held = new Map(sessions.map((each) => [each.id, each]))
      if (turn % 7 === 6) steps = new Map(names.slice(-3).map((id) => [id, { role: "verifier", unit: `unit-${turn % 13}`, round: 2 }]))
      const units = take(kept.change(), steps, panes, lands, batches)
      const afresh = { root: "root", sessions: sessions.map((each) => ({ ...each })) }
      const whole = wholeUnits([...stepped(afresh, subagents(afresh, "root"), steps), ...panes], lands, now, batches)
      expect(units.front(now)).toEqual(wholeShown(whole, false))
      expect(units.every(now)).toEqual(whole)
    }
  }
  const holds = (finished: number, runs: number, steps: number) =>
    fc.assert(
      fc.property(fc.array(step, { minLength: Math.floor(steps / 2), maxLength: steps }), (history) => {
        const at = world(finished)
        const take = keptUnits()
        const docked = dock()
        const check = (deep: boolean) => {
          const { rows, now, lands, batches, ids } = at.look()
          const units = take(rows, lands, batches)
          const afresh = at.afresh()
          const whole = wholeUnits(afresh, lands, now, batches)
          expect(rows).toEqual(afresh)
          expect(units.front(now)).toEqual(wholeShown(whole, false))
          oneRowEach(rows, units.front(now))
          expect(units.size).toBe(whole.length)
          expect(units.working).toEqual(whole.filter((unit) => unit.active).map((unit) => unit.name).toSorted())
          if (!deep) return
          expect(units.every(now)).toEqual(whole)
          expect(shownUnits(units.every(now), true)).toEqual(wholeShown(whole, true))
          for (const id of ids.slice(-5)) expect(units.holding(id, now)).toEqual(whole.filter((unit) => unit.ids.includes(id)))
        }
        check(true)
        docked(at, 0)
        history.forEach((each, index) => {
          at.act(each)
          // Some steps reach the dock together, as one update of the host's data can.
          if (index % 3 !== 1) docked(at, index)
          check(index % 10 === 9)
        })
      }),
      { numRuns: runs, seed: 1221 },
    )
  test("after every step of a young family", () => holds(0, 60, 60))
  test("after every step of a family with a hundred behind it", () => holds(100, 12, 60))
  test("after every step of a family with 2,900 behind it", () => holds(2_900, 1, 80), 60_000)
})

test("a pane worker that takes another's place in one change is the one the dock shows", () => {
  const { change } = keptFamily("root")
  const take = dockUnits()
  const none = { steps: new Map(), lands: [], batches: [] }
  const pane = (id: string): Row => ({ id, depth: 0, role: "worker", tone: "worker", unit: `worker ${id} r1`, state: "working", update: "types", since: NOW })
  const shown = (id: string) => take(change(), none.steps, [pane(id)], none.lands, none.batches).front(NOW).flatMap((unit) => unit.ids)
  expect(shown("first")).toEqual(["first"])
  expect(shown("second")).toEqual(["second"])
})

const LIVE = 40
/** `finished` ended units, one more that a live one sits under, then `LIVE` live ones, one agent each. */
const familyOf = (finished: number): ReadonlyArray<Row> => {
  const row = (id: string, state: Row["state"], extra: Partial<Row> = {}): Row => ({
    id, depth: 0, role: "implementor", tone: "implementor", unit: `implementor ${id} r1`, state, update: `${id} says`, modelID: "claude-opus-5-5:high", ...extra,
  })
  return [
    ...Array.from({ length: finished }, (_, at) => row(`old_${at}`, "done", { ended: NOW - 1_000 })),
    row("above", "done", { ended: NOW - 1_000 }),
    ...Array.from({ length: LIVE }, (_, at) => row(`live_${at}`, "working", { since: NOW - 1_000, parent: "above" })),
  ]
}
/** Rows that note which of them are read. */
const watched = () => {
  const read = new Set<string>()
  const watch = (row: Row): Row => new Proxy(row, { get: (target, key: keyof Row) => { read.add(target.id); return target[key] } })
  const during = (run: () => void): ReadonlyArray<string> => {
    read.clear()
    run()
    return [...read].toSorted()
  }
  return { watch, during }
}

describe("what is read is the live units and the finished ones they hang under", () => {
  const bound = ["above", ...Array.from({ length: LIVE }, (_, at) => `live_${at}`)].toSorted()
  for (const finished of [100, 3_000]) {
    const opened = () => {
      const { watch, during } = watched()
      const rows = familyOf(finished).map(watch)
      const take = keptUnits()
      take(rows, [], []).front(NOW)
      return { watch, during, rows, take }
    }
    test(`one event of one live child, with ${finished} finished`, () => {
      const { watch, during, rows, take } = opened()
      const next = rows.with(-1, watch({ ...familyOf(finished).at(-1)!, update: "says more" }))
      expect(during(() => take(next, [], []))).toEqual([`live_${LIVE - 1}`])
      expect(during(() => take(next, [], []).front(NOW))).toEqual(bound)
      // The whole recomputation, as a control: it reads them all.
      expect(during(() => wholeShown(wholeUnits(next, [], NOW), false))).toHaveLength(finished + LIVE + 1)
    })
    test(`a clock step, with ${finished} finished`, () => {
      const { during, rows, take } = opened()
      const units = take(rows, [], [])
      expect(during(() => units.front(NOW + 1_000))).toEqual(bound)
    })
    test(`a start, an end and one gone, with ${finished} finished`, () => {
      const { watch, during, rows, take } = opened()
      const fresh = watch({ ...familyOf(0).at(-1)!, id: "fresh", unit: "implementor fresh r1" })
      const more = [...rows.slice(0, 50), fresh, ...rows.slice(50)]
      expect(during(() => take(more, [], []))).toEqual(["fresh"])
      expect(during(() => take(more, [], []).front(NOW))).toEqual([...bound, "fresh"].toSorted())
      const over = more.with(50, watch({ ...familyOf(0).at(-1)!, id: "fresh", unit: "implementor fresh r1", state: "done" }))
      expect(during(() => take(over, [], []).front(NOW))).toEqual([...bound, "fresh"].toSorted())
      expect(during(() => take(rows, [], []))).toEqual(["fresh"])
    })
    test(`the same rows again read none, with ${finished} finished`, () => {
      const { during, rows, take } = opened()
      expect(during(() => take([...rows], [], []))).toEqual([])
    })
  }
  test("the family has the live rows it says", () => expect(familyOf(100).filter((row) => live(row.state))).toHaveLength(LIVE))
})

describe("a batch's verifier is one row", () => {
  const BATCH = "cand-1234567"
  const row = (id: string, unit: string, state: Row["state"], extra: Partial<Row> = {}): Row => ({
    id, depth: 0, role: "implementor", tone: "implementor", unit, state, update: `${id} says`, modelID: "claude-opus-5-5:high", ...extra,
  })
  const verifier = (extra: Partial<Row> = {}) =>
    row("ver", `verifier ${BATCH} r2`, "working", { role: "verifier", tone: "verifier", modelID: "claude-opus-5-5:medium", since: NOW - 43_000, update: "Put the partial findings", ...extra })
  /** A verifier of `size` units (the first `built` with an implementor that ended) beside `others` implementors of other units. */
  const family = fc
    .record({ size: fc.integer({ min: 1, max: 8 }), built: fc.nat(8), others: fc.nat(6), state: fc.constantFrom("working" as const, "waiting" as const, "blocked" as const) })
    .map(({ size, built, others, state }) => {
      const units = Array.from({ length: size }, (_, at) => `part-${at}`)
      const before = [
        ...units.slice(0, built).map((unit) => row(`impl-${unit}`, `implementor ${unit} r1 — work (lane: ${LANE}/${unit})`, "done", { ended: NOW - 60_000 })),
        ...Array.from({ length: others }, (_, at) => row(`other-${at}`, `implementor other-${at} r1`, "working", { since: NOW - 5_000 })),
      ]
      return { size, others, units, batches: [{ batch: BATCH, units }], before, rows: [...before, verifier({ state })] }
    })
  const shownOf = (rows: ReadonlyArray<Row>, batches: ReadonlyArray<Batch>, all = false) => shownUnits(unitsOf(rows, [], NOW, batches), all)
  const drawn = (units: ReadonlyArray<Unit>) => {
    const cols = unitColumns(units, 160)
    return units.map((unit) => textOf(unitLine(unit, 160, cols, Option.none())))
  }

  test("named for the batch with its count of units, the rows as many as the live agents; the units' names under it on ctrl+o", () => {
    fc.assert(
      fc.property(family, ({ size, others, units, batches, rows }) => {
        const shown = shownOf(rows, batches)
        expect(shown).toHaveLength(others + 1)
        const lines = drawn(shown).filter((line) => line.includes("Put the partial findings"))
        expect(lines).toHaveLength(1)
        if (size === 1) expect(lines[0]).toStartWith("part-0 ")
        if (size === 1) return expect(lines[0]).not.toContain("unit")
        expect(lines[0]).toMatch(new RegExp(`^${BATCH} +●──●──◆  verify +${size} units  opus medium +43s  Put the partial findings$`))
        const under = shownOf(rows, batches, true).filter((unit) => Option.contains(unit.parent, BATCH))
        expect(under.map((unit) => unit.name).toSorted()).toEqual(units.toSorted())
        // The verifier's model, time and words are said once, on its own row.
        for (const line of drawn(under)) expect(line).toMatch(/^[├└]─ part-\d  ●──●──◆  verify$/)
      }),
      { seed: 1221 },
    )
  })

  test("a batch of one reads as its unit, to the character", () => {
    expect(drawn(shownOf([verifier()], [{ batch: BATCH, units: ["part-0"] }]))).toEqual(["part-0  ●──●──◆  verify     opus medium     43s  Put the partial findings"])
  })

  test("a unit has its own row again once an implementor of its own starts, beside its batch's", () => {
    fc.assert(
      fc.property(family.filter(({ size }) => size > 1), ({ others, batches, rows }) => {
        const shown = shownOf([...rows, row("fix", "implementor part-0 r2", "working", { since: NOW })], batches)
        expect(shown).toHaveLength(others + 2)
        const part = Arr.findFirst(shown, (unit) => unit.name === "part-0")
        expect(Option.getOrUndefined(Option.map(part, (unit) => [unit.id, unit.stage, unit.working]))).toEqual(["fix", "implement", 1])
      }),
      { seed: 1221 },
    )
  })

  test("a unit that landed while its verifier still runs reads landed on its own row", () => {
    const rows = [row("a", `implementor part-0 r1 (lane: ${LANE}/part-0)`, "done", { ended: NOW - 60_000 }), verifier()]
    const units = unitsOf(rows, [{ path: `${LANE}/part-0`, at: NOW }], NOW, [{ batch: BATCH, units: ["part-0", "part-1"] }])
    expect(units.map((unit) => [unit.name, unit.landed])).toEqual([["part-1", false], [BATCH, false], ["part-0", true]])
  })

  test("once the verifier ends, each unit has its verdict on its own row and the batch has none", () => {
    fc.assert(
      fc.property(family, fc.constantFrom("done" as const, "failed" as const), ({ others, units, batches, before }, state) => {
        const rows = [...before, verifier({ state, ended: NOW - 1_000, update: "verdict: approve" })]
        expect(shownOf(rows, batches)).toHaveLength(others)
        const ended = unitsOf(rows, [], NOW, batches).filter((unit) => !unit.active)
        expect(ended.map((unit) => [unit.name, unit.id, unit.stage, unit.state, unit.update]).toSorted()).toEqual(
          units.map((unit) => [unit, "ver", "verify", state, "verdict: approve"]).toSorted(),
        )
      }),
      { seed: 1221 },
    )
  })
})
