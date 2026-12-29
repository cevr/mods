// The red laws of a spec unit: an owed law runs now and is green in the gate as an expected failure (bun's test.failing,
// the convention of mods/box/owed.ts and cmd/kernel/cell-laws.ts): red when it starts to pass, and red when it fails for
// any reason but the one its line names. The unit its line names deletes the line when the law holds; the law's test
// itself does not change. Lines are only ever deleted.
import { test } from "bun:test"
import { Cause, Data, Effect, Option } from "effect"

/** The unit that deletes an owed law's line, and what the law's test fails with until then. */
export interface Owed {
  readonly unit: string
  readonly fails: string
}

/** What a law found broken. */
export class LawBroken extends Data.TaggedError("LawBroken")<{ readonly message: string }> {}

/** Holds the law to `held`: fails with `broken` when it does not. */
export const must = (held: boolean, broken: string) => Effect.asVoid(Effect.filterOrFail(Effect.succeed(held), (ok) => ok, () => new LawBroken({ message: broken })))

const TIMEOUT_MS = 30_000

/** A file's laws, `owed` naming those not kept yet: such a law must fail as its line says, any other must pass. */
export const lawsOf =
  (owed: ReadonlyMap<string, Owed>) =>
  <E>(name: string, description: string, body: () => Effect.Effect<void, E>) =>
    Option.match(Option.fromUndefinedOr(owed.get(name)), {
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
