// The kernel plugin on the stand-in host (host.fixture.ts), started in a process whose environment the test chose:
// one cell under the agent that once ran Luau, its answer printed. server.test.ts "retired law (c)" runs it with
// KERNEL_LUAU_WORKER set, so the environment is the child's own and never this test process's.
import { BunRuntime } from "@effect/platform-bun"
import { Console, Effect, Logger } from "effect"
import { start } from "./host.fixture.ts"

/** The plugin's log lines, as the host keeps them: apart from what the cell answers (stdout). */
const hostLog = Logger.layer([Logger.withConsoleError(Logger.formatSimple)])

const main = Effect.gen(function* () {
  const { call } = yield* start()
  yield* Console.log(yield* call("typeof globalThis.Proxy", { agent: "luau" }))
})

BunRuntime.runMain(Effect.scoped(main).pipe(Effect.provide(hostLog)))
