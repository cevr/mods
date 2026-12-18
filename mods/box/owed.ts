// A law test owed by units 2-4: it runs now, fails with "not implemented: <Law>" because the supervisor's
// layer is a stub, and is green in the gate as an expected failure (bun's test.failing; test.todo would not
// execute the body at all). When its law starts passing the test turns red: remove .failing then.
import { test } from "bun:test"
import { Cause, Data, Effect, Exit } from "effect"
import { NotImplemented } from "./service.ts"

class Owed extends Data.TaggedError("Owed")<{ readonly message: string }> {}

export const owedLaw = (law: string, description: string, body: () => Effect.Effect<void, unknown>) =>
  test.failing(`${law}: ${description}`, () =>
    Effect.runPromiseExit(body()).then((exit) =>
      Exit.match(exit, {
        onSuccess: () => Effect.runPromise(Effect.void),
        onFailure: (cause) => {
          const error = Cause.squash(cause)
          if (error instanceof NotImplemented) return Effect.runPromise(Effect.fail(new Owed({ message: `not implemented: ${law} (${error.what})` })))
          // Any other failure is not the owed law: return so bun reports the expected failure that did not happen.
          return Effect.runPromise(Effect.logError(`${law} failed for another reason`, error))
        },
      }),
    ),
  )

/** A law whose implementation landed: a normal test, red on any failure. */
export const law = (law: string, description: string, body: () => Effect.Effect<void, unknown>) =>
  test(`${law}: ${description}`, () => Effect.runPromise(body()))
