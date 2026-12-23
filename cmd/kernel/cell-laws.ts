// The laws of a cell that outlives its turn (mods/kernel/CELL-OUTLIVES-TURN.md), and which of them are still owed.
// An owed law runs now and is green in the gate as an expected failure (bun's test.failing, as mods/box/owed.ts): it is
// red when it starts to pass, and when it fails for any reason but the one its line names. The unit its line names
// deletes the line when the law holds; the law's test itself does not change. Lines are only ever deleted.
import { test } from "bun:test"
import { Cause, Data, Effect, Option } from "effect"

/** The unit that removes an owed law's line, and what the law's test fails with until then. */
interface Owed {
  readonly unit: "cell-runs-on" | "cell-survives-restart" | "cell-row-ends-with-it"
  readonly fails: string
}

export const OWED = new Map<string, Owed>([
  ["CodeAfterRuns", { unit: "cell-runs-on", fails: "the code after the slow call never ran" }],
  ["WakesOnceWithTheRest", { unit: "cell-runs-on", fails: "the answer names no running cell" }],
  ["SubagentIsWokenItself", { unit: "cell-runs-on", fails: "the answer names no running cell" }],
  ["QuickCallIsNoHandle", { unit: "cell-runs-on", fails: "a call became a handle: queue" }],
  ["ForegroundShellIsAwaited", { unit: "cell-runs-on", fails: "the shell was given a limit its caller did not ask for" }],
  ["BindingsConsistent", { unit: "cell-runs-on", fails: "the running cell's later write is missing: shared is 5" }],
  ["AwaitsARunningCell", { unit: "cell-runs-on", fails: "the second cell never got the running cell's value" }],
  ["OneComputeClock", { unit: "cell-runs-on", fails: "no cell was cut at its compute limit after its turn" }],
  ["InterruptSparesTheOthers", { unit: "cell-survives-restart", fails: "the running cell was lost with the interrupted one" }],
  ["RestartRunsNothingTwice", { unit: "cell-survives-restart", fails: "a line ran twice: mark one" }],
  ["RestartNamesTheUnrunLines", { unit: "cell-survives-restart", fails: "the lost cell's lines were not named" }],
  ["CrashIsToldAtOnce", { unit: "cell-survives-restart", fails: "nothing was told of the crash" }],
  ["ServerStopNamesTheUnrunLines", { unit: "cell-survives-restart", fails: "the lost cell's lines were not named" }],
  ["RowEndsWithItsCell", { unit: "cell-row-ends-with-it", fails: "the ended cell is still a row" }],
  ["LostRowNamesItsLine", { unit: "cell-row-ends-with-it", fails: "the letter does not name the line" }],
])

/** What a law found broken. */
export class LawBroken extends Data.TaggedError("LawBroken")<{ readonly message: string }> {}

/** Holds the law to `held`: fails with `broken` when it does not. */
export const must = (held: boolean, broken: string) => Effect.asVoid(Effect.filterOrFail(Effect.succeed(held), (ok) => ok, () => new LawBroken({ message: broken })))

const TIMEOUT_MS = 30_000

/** A law's test: owed, it must fail as its line says; else it must pass. */
export const law = <E>(name: string, description: string, body: () => Effect.Effect<void, E>) =>
  Option.match(Option.fromUndefinedOr(OWED.get(name)), {
    onNone: () => test(`${name}: ${description}`, () => Effect.runPromise(body()), TIMEOUT_MS),
    onSome: ({ fails }) =>
      test.failing(
        `${name}: ${description}`,
        () =>
          Effect.runPromise(
            body().pipe(
              Effect.catchCause((cause) => {
                const error = Cause.squash(cause)
                if (error instanceof LawBroken && error.message.startsWith(fails)) return Effect.fail(error)
                // Another failure is not the owed one: the test passes, which test.failing reports as red.
                return Effect.logError(`${name} failed for another reason`, cause)
              }),
            ),
          ),
        TIMEOUT_MS,
      ),
  })
