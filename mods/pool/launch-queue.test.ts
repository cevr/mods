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

/** One run: `n` starts held at `reopen`, each waking at its time plus a jitter; the admissions, in order. */
const run = (seed: number) => {
  const random = generator(seed)
  const n = 2 + Math.floor(random() * 40)
  const start = 1_000_000
  const reopen = start + 60_000
  let queue: LaunchQueue = EMPTY
  let waiting: Array<{ readonly id: number; readonly at: number }> = []
  for (const id of Arr.range(0, n - 1)) {
    const [answer, next] = hold(queue, heldUntil(reopen, start), start)
    queue = next
    waiting.push(...Option.toArray(Option.map(retryOf(answer), (at) => ({ id, at: at + Math.floor(random() * 400) - 150 }))))
  }
  const admitted: Array<{ readonly id: number; readonly at: number }> = []
  let steps = 0
  while (waiting.length > 0 && steps < 10_000) {
    steps += 1
    const [next, ...rest] = waiting.toSorted((a, b) => a.at - b.at)
    const now = next.at
    // A wake before the reopening is held again by the pace; after it, the queue decides.
    const turn = Option.orElse(Option.liftPredicate(now, (at) => at < reopen).pipe(Option.map(() => -1)), () => turnAt(queue, now))
    const decided = Option.match(turn, {
      onSome: (at) => Option.match(Option.liftPredicate(at, (value) => value >= 0), {
        onSome: (slot): readonly [Option.Option<number>, LaunchQueue] => [Option.some(slot), take(queue, slot)],
        onNone: (): readonly [Option.Option<number>, LaunchQueue] => {
          const [answer, after] = hold(queue, heldUntil(reopen, now), now)
          return [retryOf(answer), after]
        },
      }),
      onNone: (): readonly [Option.Option<number>, LaunchQueue] => [Option.none(), settle(queue, ok, now)[1]],
    })
    queue = decided[1]
    waiting = [...rest, ...Option.toArray(Option.map(decided[0], (at) => ({ id: next.id, at: at + Math.floor(random() * 400) - 150 })))]
    if (Option.isNone(decided[0])) admitted.push({ id: next.id, at: now })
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

  test("a held start's slot is a spacing after the last slot handed out", () => {
    const now = 0
    const [first, queue] = hold(EMPTY, heldUntil(5_000, now), now)
    const [second] = hold(queue, heldUntil(5_000, now), now)
    expect(Option.getOrThrow(retryOf(second)) - Option.getOrThrow(retryOf(first))).toBe(LAUNCH_SPACING_MS)
    expect(hold(queue, ok, now)).toEqual([ok, queue])
  })
})
