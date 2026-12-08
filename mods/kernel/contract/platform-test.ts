// A test whose body is an Effect with the platform's services (file system,
// path, child processes) and a scope the test closes. Bun's services, which a
// workspace of this repository declares, so the suite runs in a clean clone
// with no OpenCode checkout linked (closure.test.ts keeps it so).
import { BunServices } from "@effect/platform-bun"
import { test } from "bun:test"
import { Effect, type Layer, type Scope } from "effect"
import { bridgeBudget, runnerCapOf, type RunnerGuard } from "../../../tests/hang-guard.ts"

export const platformTest = <A, E>(name: string, body: Effect.Effect<A, E, Layer.Success<typeof BunServices.layer> | Scope.Scope>, timeout: RunnerGuard) => {
  const budget = bridgeBudget(timeout)
  const run = body.pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.timeoutOrElse({ duration: budget.deadline, orElse: () => Effect.die(`${name}: its fixture did not complete before the ${budget.deadline} ms diagnostic deadline`) }),
  )
  return test(name, () => Effect.runPromise(Effect.asVoid(run)), runnerCapOf(budget))
}
