// A clock that stands still for the kernel under test, for the laws that run real workers. Every bound of the kernel's
// host (a cell's wait, a restore, a save, a compute limit, the idle stop) sleeps on it, so none runs out because the
// machine is slow: a bound ends when the test passes it, once the kernel sleeps on it. The workers are processes on
// the machine's own time, so a test waits for what they do by the state itself (`until`), with no deadline of its own.
import { Clock, Duration, Effect, Fiber, Option, Schedule } from "effect"

const LIVE = Clock.Clock.defaultValue()

/** On the machine's clock, whatever clock the kernel under test has. */
export const onLive = Effect.provideService(Clock.Clock, LIVE)

/** Ends once `done` holds, read every 10 ms. It has no deadline: the runner's own timeout ends a test that would hang. */
export const untilEffect = <E, R>(done: Effect.Effect<boolean, E, R>) =>
  Effect.asVoid(Effect.repeat(Effect.flatMap(done, (ok) => Effect.as(Effect.when(onLive(Effect.sleep(10)), Effect.succeed(!ok)), ok)), { until: (ok) => ok }))
export const until = (done: () => boolean) => untilEffect(Effect.sync(done))

/** Watches `ms` of the machine's time for what must not come: whether it stayed away. A slow machine only sees less. */
export const stayedAway = (came: () => boolean, ms = 300) =>
  Effect.repeat(Effect.sync(came), { schedule: Schedule.spaced(20), until: (ok) => ok }).pipe(Effect.timeoutOption(ms), Effect.map(Option.isNone), onLive)

/** Lets what is ready to run take its steps: turns of the scheduler, not time. */
const settled = Effect.repeat(Effect.yieldNow, { times: 20 })

export interface HeldClock {
  readonly clock: Clock.Clock
  /** The kernel's time now, in ms. */
  readonly now: () => number
  /** Whether the kernel sleeps on a bound of exactly `ms`. */
  readonly sleeps: (ms: number) => boolean
  /** Once the kernel sleeps on a bound of exactly `ms`, moves the time to its end: that bound is spent. None once `over` holds. */
  readonly spend: (ms: number, over?: () => boolean) => Effect.Effect<void>
  /** Spends the next bound of exactly `ms` as the kernel starts to sleep on it, whatever it bounds. */
  readonly spendNext: (ms: number) => void
  /** Moves the time by `ms` now. */
  readonly move: (ms: number) => Effect.Effect<void>
}

export const heldClock: Effect.Effect<HeldClock> = Effect.sync(() => {
  let now = 0
  let next = Option.none<number>()
  /** The sleeps not over, in the order they were asked for. */
  const sleeps: Array<{ readonly ms: number; readonly due: number; readonly wake: () => void }> = []
  const nanos = () => BigInt(Math.round(now * 1e6))
  const drop = (sleep: (typeof sleeps)[number]) => {
    const at = sleeps.indexOf(sleep)
    if (at >= 0) sleeps.splice(at, 1)
  }
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep: (duration) => {
      const ms = Duration.toMillis(duration)
      if (ms <= 0) return Effect.yieldNow
      return Effect.callback<void>((resume) => {
        if (Option.contains(next, ms)) {
          next = Option.none()
          now += ms
          return resume(Effect.void)
        }
        const sleep = { ms, due: now + ms, wake: () => resume(Effect.void) }
        sleeps.push(sleep)
        return Effect.sync(() => drop(sleep))
      })
    },
  }
  /** To `time`: each sleep due by then ends at its own time, the earliest first, what it wakes running before the next. */
  const moveTo = (time: number) =>
    Effect.gen(function* () {
      for (;;) {
        const due = sleeps.filter((sleep) => sleep.due <= time).toSorted((left, right) => left.due - right.due).slice(0, 1)
        if (due.length === 0) break
        for (const sleep of due) {
          now = Math.max(now, sleep.due)
          drop(sleep)
          sleep.wake()
        }
        yield* settled
      }
      now = Math.max(now, time)
    })
  const slept = (ms: number) => sleeps.filter((sleep) => sleep.ms === ms)
  return {
    clock,
    now: () => now,
    move: (ms) => Effect.suspend(() => moveTo(now + ms)),
    sleeps: (ms) => slept(ms).length > 0,
    spend: (ms, over = () => false) =>
      until(() => over() || slept(ms).length > 0).pipe(
        // A call's hold and its cell's wait start in one step, and end in one.
        Effect.andThen(settled),
        Effect.andThen(Effect.suspend(() => moveTo(Math.max(now, ...slept(ms).map((sleep) => sleep.due))))),
      ),
    spendNext: (ms) => void (next = Option.some(ms)),
  }
})

/** Whether a forked effect has ended. */
export const ended = <A, E>(running: Fiber.Fiber<A, E>) => Option.isSome(Option.fromUndefinedOr(running.pollUnsafe()))

/** Runs `work` to its end, spending each bound of exactly `ms` it comes to meanwhile. */
export const spending = <A, E, R>(held: HeldClock, ms: number, work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const running = yield* Effect.forkChild(work)
    const over = () => ended(running)
    yield* Effect.whileLoop({ while: () => !over(), body: () => held.spend(ms, over), step: () => {} })
    return yield* Fiber.join(running)
  })

/** Runs `body` with the kernels it starts on one held clock. */
export const onHeldClock = <A, E, R>(body: (held: HeldClock) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(heldClock, (held) => Effect.provideService(body(held), Clock.Clock, held.clock))

/**
 * Runs `answering`, a call that is to outlast its wait of `ms`: once `waits` holds (the cell stands in the call that
 * holds it), its wait is spent, and it answers so far.
 */
export const outlasting = <A, E, R>(held: HeldClock, ms: number, waits: () => boolean, answering: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const running = yield* Effect.forkChild(answering)
    const answered = () => ended(running)
    yield* until(() => waits() || answered())
    yield* held.spend(ms, answered)
    return yield* Fiber.join(running)
  })
