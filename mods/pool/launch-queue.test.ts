// The launch queue as a property: any number of starts held at one reopening, whatever order and however late or early
// their latches wake, are each admitted once, never two within MIN_GAP_MS, and none before its own slot's turn.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Option } from "effect"
import { EMPTY, hold, LAUNCH_SPACING_MS, type LaunchQueue, MIN_GAP_MS, settle, take, turnAt } from "./launch-queue.ts"
import { nextRetryAt, type Pace } from "./pace.ts"

const ok: Pace = { ok: true, measured: true, reason: "room", admission: "ordinary", eligible: ["cred"] }
const heldUntil = (at: number, now: number): Pace => ({
  ok: false, measured: true, admission: "held", eligible: [], reasonCode: "quota-limit", reason: "limited", retryAt: nextRetryAt(now, [at]),
})
const retryOf = (pace: Pace): Option.Option<number> => Option.flatMap(Option.liftPredicate(pace, (each) => !each.ok), (each) => Option.fromUndefinedOr(each.retryAt))

const generator = (seed: number) => {
  let state = Math.max(seed >>> 0, 1)
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 4294967296
  }
}

/**
 * One run: `n` starts held at `reopen` by their pace; each latch wakes at its time plus a jitter, asks the pace (which
 * admits from the reopening on) and reserves its launch, which the queue admits or gives a turn. The admissions, in order.
 */
const run = (seed: number) => {
  const random = generator(seed)
  const jitter = () => Math.floor(random() * 400) - 150
  const n = 2 + Math.floor(random() * 40)
  const start = 1_000_000
  const reopen = start + 60_000
  let queue: LaunchQueue = EMPTY
  for (const _ of Arr.range(1, n)) queue = hold(queue, heldUntil(reopen, start), start)
  let waiting: Array<{ readonly id: number; readonly at: number }> = Arr.range(0, n - 1).map((id) => ({ id, at: reopen + jitter() }))
  const admitted: Array<{ readonly id: number; readonly at: number }> = []
  let steps = 0
  while (waiting.length > 0 && steps < 10_000) {
    steps += 1
    const [next, ...rest] = waiting.toSorted((a, b) => a.at - b.at)
    const now = next.at
    // Before the reopening the pace holds it again, to the reopening; after it, the launch queue decides.
    const turn = Option.orElse(Option.map(Option.liftPredicate(now, (at) => at < reopen), () => reopen), () => turnAt(queue, now))
    Option.match(turn, {
      onSome: (at) => {
        queue = Option.match(Option.liftPredicate(at, (value) => value !== reopen || now >= reopen), {
          onSome: (slot) => take(queue, slot, now),
          onNone: () => hold(queue, heldUntil(reopen, now), now),
        })
        rest.push({ id: next.id, at: at + jitter() })
      },
      onNone: () => {
        queue = settle(queue, ok, now)[1]
        admitted.push({ id: next.id, at: now })
      },
    })
    waiting = rest
  }
  return { n, reopen, admitted }
}

describe("the launch queue at a reopening", () => {
  test("every held start is admitted once, after the reopening, never two within half a spacing, over 300 seeds", () => {
    for (const seed of Arr.range(1, 300)) {
      const { n, reopen, admitted } = run(seed)
      expect(admitted.map((each) => each.id).toSorted((a, b) => a - b), `seed ${seed}`).toEqual(Arr.range(0, n - 1))
      expect(admitted.every((each) => each.at >= reopen), `seed ${seed}`).toBe(true)
      const gaps = admitted.slice(1).map((each, i) => each.at - admitted[i].at)
      expect(gaps.every((gap) => gap >= MIN_GAP_MS), `seed ${seed}: gaps ${gaps.join(",")}`).toBe(true)
      // Spread a spacing apart on the whole: n starts take about n spacings, not one instant.
      expect(admitted[admitted.length - 1].at - admitted[0].at, `seed ${seed}`).toBeGreaterThanOrEqual((n - 1) * MIN_GAP_MS)
    }
  })

  test("a held reservation's slot is a spacing after the last at its reopening; a later one keeps no earlier slot; a pool that held nothing spaces nothing", () => {
    const now = 0
    const [first, queue] = settle(EMPTY, heldUntil(5_000, now), now)
    const [second, after] = settle(queue, heldUntil(5_000, now), now)
    expect(Option.getOrThrow(retryOf(second)) - Option.getOrThrow(retryOf(first))).toBe(LAUNCH_SPACING_MS)
    const [late, withLate] = settle(after, heldUntil(600_000, now), now)
    expect(Option.getOrThrow(retryOf(late))).toBe(600_000)
    const [soon] = settle(withLate, heldUntil(30_000, now), now)
    expect(Option.getOrThrow(retryOf(soon))).toBe(30_000)
    // A start's pace held again changes no answer: the pool notes its reopening once.
    expect(hold(hold(EMPTY, heldUntil(5_000, now), now), heldUntil(5_000, now), now).reopenings).toEqual([5_000])
    const burst = settle(EMPTY, ok, 10)[1]
    expect(turnAt(burst, 20)).toEqual(Option.none())
  })
})
