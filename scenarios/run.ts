// `bun scenarios/run.ts --fork <fork checkout> [--only <name,…>] [--changed <base>..<head>] [--resume-compiled <dir>]`:
// the kept scenarios (scenarios/kept/) on a scratch server of the compiled pair (scenarios/runner/main.ts).
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, Layer } from "effect"
import { Command } from "effect/cli"
import { FetchHttpClient } from "effect/http"
import { KEPT } from "./kept/index.ts"
import { exitCodeOf, scenariosCommand } from "./runner/main.ts"

const live = Layer.mergeAll(BunServices.layer, FetchHttpClient.layer, BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 }))

if (import.meta.main)
  BunRuntime.runMain(Command.run(scenariosCommand(KEPT), { version: "1.0.0" }).pipe(Effect.provide(live)), {
    disableErrorReporting: true,
    teardown: (exit, onExit) => onExit(exitCodeOf(exit)),
  })
