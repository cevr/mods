// The runner over a fake scenario set, for its own test (scripts/scenario-runner.test.ts): one that passes, one that
// fails, one every `--changed` run takes, and one that starts a process, writes `started`
// in its scratch folder and then waits forever (the test stops the run with SIGINT). None needs the scratch server, so
// nothing is built.
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, FileSystem, Layer } from "effect"
import { Command } from "effect/cli"
import { FetchHttpClient } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { exitCodeOf, scenariosCommand } from "./main.ts"
import { outcomeOf, type Scenario, Scratch } from "./scenario.ts"

/** The marker in the stray process's command line, for the test to look for. */
export const STRAY = "sleep 977"

const fake = (name: string, covers: ReadonlyArray<string>, pass: boolean, always = false): Scenario => ({
  name,
  covers,
  always,
  server: false,
  run: Effect.succeed(outcomeOf([[pass, `the fake check of ${name}`]])),
})

const hang: Scenario = {
  name: "hang",
  covers: ["mods/h/"],
  always: false,
  server: false,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    yield* spawner.spawn(ChildProcess.make("/bin/sh", ["-c", `${STRAY} & wait`], { stdin: "ignore", stdout: "ignore", stderr: "ignore", forceKillAfter: "1 second" }))
    yield* fs.writeFileString(`${scratch.dir}/started`, "")
    return yield* Effect.never
  }).pipe(Effect.scoped, Effect.orDie),
}

export const FAKE_SET: ReadonlyArray<Scenario> = [fake("passes", ["mods/a/"], true), fake("fails", ["mods/b/"], false), fake("always", [], true, true), hang]

const live = Layer.mergeAll(BunServices.layer, FetchHttpClient.layer, BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 }))

if (import.meta.main)
  BunRuntime.runMain(Command.run(scenariosCommand(FAKE_SET), { version: "1.0.0" }).pipe(Effect.provide(live)), {
    disableErrorReporting: true,
    teardown: (exit, onExit) => onExit(exitCodeOf(exit)),
  })
