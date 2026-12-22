// The dock's units kept from one change to the next (units.ts `keptUnits`): over any history of a family they are the
// units a whole recomputation gives (units-whole.fixture.ts), and what a change or a clock step reads is the live
// units and the finished ones they hang under, however many the root ever started. Reads are counted, never timed.
import { describe, expect, test } from "bun:test"
import type { Message, Session } from "@dotfiles/opencode-subagents/family"
import { live, subagents, type Row } from "@dotfiles/opencode-subagents/subagent-row"
import { Array as Arr, Option } from "effect"
import fc from "fast-check"
import { keptUnits, shownUnits, type Batch, type Land } from "../units.ts"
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
    if (each.kind === "pane") panes = [...panes, { id: `pane_${count++}`, depth: 0, role: "worker", tone: "worker", unit: `worker pane-${count} r1`, state: "working", update: "types", since: now }]
    if (each.kind === "paneEnds") panes = panes.map((row, at) => Option.getOrElse(Option.map(Option.liftPredicate(row, () => at === 0), (first): Row => ({ ...first, state: "done", ended: now })), () => row))
    if (each.kind === "paneGone") panes = panes.slice(1)
  }
  const family = (each: ReadonlyArray<Session>) => ({ root: "root", sessions: [root, ...each] })
  return {
    act,
    look: () => ({ now, lands, batches, ids: sessions.map((each) => each.id), rows: [...subagents(family(sessions), "root"), ...panes] }),
    /** The rows with nothing kept: every session another object. */
    afresh: () => [...subagents(family(sessions.map((each) => ({ ...each }))), "root"), ...panes],
  }
}

describe("the units kept are the units worked out whole", () => {
  const holds = (finished: number, runs: number, steps: number) =>
    fc.assert(
      fc.property(fc.array(step, { minLength: Math.floor(steps / 2), maxLength: steps }), (history) => {
        const at = world(finished)
        const take = keptUnits()
        const check = (deep: boolean) => {
          const { rows, now, lands, batches, ids } = at.look()
          const units = take(rows, lands, batches)
          const afresh = at.afresh()
          const whole = wholeUnits(afresh, lands, now, batches)
          expect(rows).toEqual(afresh)
          expect(units.front(now)).toEqual(wholeShown(whole, false))
          expect(units.size).toBe(whole.length)
          expect(units.working).toEqual(whole.filter((unit) => unit.active).map((unit) => unit.name).toSorted())
          if (!deep) return
          expect(units.every(now)).toEqual(whole)
          expect(shownUnits(units.every(now), true)).toEqual(wholeShown(whole, true))
          for (const id of ids.slice(-5)) expect(units.holding(id, now)).toEqual(whole.filter((unit) => unit.ids.includes(id)))
        }
        check(true)
        history.forEach((each, index) => {
          at.act(each)
          check(index % 10 === 9)
        })
      }),
      { numRuns: runs, seed: 1221 },
    )
  test("after every step of a young family", () => holds(0, 60, 60))
  test("after every step of a family with a hundred behind it", () => holds(100, 12, 60))
  test("after every step of a family with 2,900 behind it", () => holds(2_900, 1, 80), 60_000)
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
