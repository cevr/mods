// Stopping a call that may ignore its stop (kernel-never-stalls row 5): a tool call is foreign code, and one that
// does not yield to interruption must hold no one past the grace (waiting.ts `GRACE_MS`). Such a call is forked
// apart from every scope, since a scope's close awaits its children's end; the scope that owns it stops it, within
// the grace, when it closes.
import { Effect, Fiber, type Scope } from "effect"
import { GRACE_MS } from "./waiting.ts"

/** Asks `fiber` to stop and waits at most `graceMs` for its end; one that ignores the stop runs on, unawaited. */
export const stopWithin = (fiber: Fiber.Fiber<unknown, unknown>, graceMs: number = GRACE_MS) =>
  Effect.interruptible(Fiber.interrupt(fiber)).pipe(Effect.timeoutOption(graceMs), Effect.asVoid)

/** Forks an effect apart from every scope, as a fiber the scope's close stops within `graceMs` (each at once, never in turn). */
export type ForkStoppable = <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<Fiber.Fiber<A, E>>

/** A fork whose fibers the current scope stops within `graceMs` as it closes, and awaits no longer. */
export const stoppable = (graceMs: number = GRACE_MS): Effect.Effect<ForkStoppable, never, Scope.Scope> =>
  Effect.gen(function* () {
    const open = new Set<Fiber.Fiber<unknown, unknown>>()
    yield* Effect.addFinalizer(() => Effect.suspend(() => Effect.forEach([...open], (fiber) => stopWithin(fiber, graceMs), { concurrency: "unbounded", discard: true })))
    return <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.forkDetach(effect).pipe(
        Effect.tap((fiber) =>
          Effect.sync(() => {
            open.add(fiber)
            fiber.addObserver(() => void open.delete(fiber))
          }),
        ),
      )
  })
