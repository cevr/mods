// RED (planner memory-compaction r1, row M1): the code spec of mods/orchestrate/owed.ts, which does not exist yet.
// An answer the owner owes cannot sit silently. An ask that work waits on is listed from the moment it is asked, comes
// due again after REASK_MS without an answer, is never due during the rest, and closes only by an answer or a
// withdrawal with a reason: the cap, a dismissal and a later ask do not close it. A thing that waits on the owner with
// no open ask is stranded, and listed. Pure: the clock and the rest come in as facts.
import { describe, expect, test } from "bun:test"
import { type Ask, Closing, closes, owedOf, REASK_MS, reasked, strandedOf, type Waiting } from "./owed.ts"

const T0 = 1_800_000_000_000
const HOUR = 3_600_000

/** A seeded generator: the same asks on every run. */
const seeded = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state / 4_294_967_296
  }
}

const ask = (id: string, fields: Partial<Ask> = {}): Ask => ({ id, prompt: "Start units 2-7?", assume: "wait", askedAt: T0, lastAskedAt: T0, asks: 1, blocks: ["units-2-7"], refs: ["host:ses_a/msg_1"], ...fields })

/** `value` when `chance` holds, else nothing. */
const when = <A>(chance: boolean, value: ReadonlyArray<A>): ReadonlyArray<A> => value.filter(() => chance)

const generated = (seed: number): ReadonlyArray<Ask> => {
  const next = seeded(seed)
  return Array.from({ length: 1 + Math.floor(next() * 12) }, (_, index) => {
    const askedAt = T0 - Math.floor(next() * 200) * HOUR
    return ask("q" + index, { askedAt, lastAskedAt: askedAt + Math.floor(next() * 48) * HOUR, blocks: when(next() < 0.6, ["c" + index]) })
  })
}

describe("owedOf", () => {
  test("every open ask that work waits on is listed at any time, the moment it is asked included", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const asks = generated(seed)
      const now = T0 + Math.floor(seeded(seed + 7)() * 400) * HOUR
      const listed = owedOf(asks, { now, resting: false }).map((each) => each.id)
      expect(listed).toEqual(asks.filter((each) => each.blocks.length > 0).map((each) => each.id).sort())
    }
    expect(owedOf([ask("q1")], { now: T0, resting: false }).map((each) => each.id)).toEqual(["q1"])
  })

  test("it is due again exactly when REASK_MS has passed since it was last put to the owner", () => {
    const [before] = owedOf([ask("q1")], { now: T0 + REASK_MS - 1, resting: false })
    const [at] = owedOf([ask("q1")], { now: T0 + REASK_MS, resting: false })
    expect([before?.due, at?.due]).toEqual([false, true])
    expect(at?.askAgainAt).toBe(T0 + REASK_MS)
    expect(at?.blocks).toEqual(["units-2-7"])
  })

  test("asking again moves the time it is next due and counts the ask; the first ask's time stays", () => {
    const again = reasked(ask("q1"), T0 + REASK_MS + HOUR)
    expect([again.askedAt, again.lastAskedAt, again.asks]).toEqual([T0, T0 + REASK_MS + HOUR, 2])
    expect(owedOf([again], { now: T0 + REASK_MS + 2 * HOUR, resting: false }).map((each) => each.due)).toEqual([false])
  })

  test("during the rest it stays listed and nothing is due", () => {
    expect(owedOf([ask("q1")], { now: T0 + 5 * REASK_MS, resting: true }).map((each) => [each.id, each.due])).toEqual([["q1", false]])
  })

  test("an ask no work waits on is not owed: its assumption lets the work go on", () => {
    expect(owedOf([ask("q1", { blocks: [] })], { now: T0 + 5 * REASK_MS, resting: false })).toEqual([])
  })
})

describe("closes", () => {
  const silent: ReadonlyArray<Closing> = [Closing.cases.capped.make({}), Closing.cases.dismissed.make({}), Closing.cases.superseded.make({ by: "q9" })]

  test("an ask that work waits on closes only by an answer or a withdrawal that says why", () => {
    for (const how of silent) expect(closes(ask("q1"), how)).toBe(false)
    expect(closes(ask("q1"), Closing.cases.withdrawn.make({ why: "" }))).toBe(false)
    expect(closes(ask("q1"), Closing.cases.withdrawn.make({ why: "the owner dropped the work, host:ses_a/msg_9" }))).toBe(true)
    expect(closes(ask("q1"), Closing.cases.answered.make({ answer: "go" }))).toBe(true)
  })

  test("an ask no work waits on closes any way it does today", () => {
    for (const how of silent) expect(closes(ask("q1", { blocks: [] }), how)).toBe(true)
  })
})

describe("strandedOf", () => {
  const waiting = (id: string, on: ReadonlyArray<string>): Waiting => ({ id, title: id, on })

  test("a thing that waits on the owner names an open ask, or it is listed as stranded", () => {
    const things = [waiting("units-2-7", ["q1"]), waiting("publish", []), waiting("audit", ["q7"])]
    expect(strandedOf(things, [ask("q1")]).map((each) => each.id)).toEqual(["audit", "publish"])
  })

  test("for any things and asks, none that waits is in neither list", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const asks = generated(seed)
      const next = seeded(seed + 31)
      const things = asks.flatMap((each) => each.blocks.map((id) => waiting(id, when(next() < 0.5, [each.id]))))
      const owed = new Set(owedOf(asks, { now: T0, resting: false }).flatMap((each) => each.blocks))
      const stranded = new Set(strandedOf(things, asks).map((each) => each.id))
      for (const thing of things) expect(owed.has(thing.id) || stranded.has(thing.id)).toBe(true)
    }
  })
})
