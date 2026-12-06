// The runs' documents on the real binary and a scratch store keep the RunDocs laws (laws.ts) the memory ledger keeps;
// a binary that is not there is a ledger that does not answer. Without the binary these skip by name. No call here
// opens the host's ledger: every layer names a scratch store.
import { test } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Clock, Effect, FileSystem, Layer, Option, Schedule } from "effect"
import { checkoutAt, LEDGER_BINARY, ledgerKnowsProjects, ledgerProject, projectRemote } from "../../../tests/ledger.ts"
import { runDocsLaws } from "../laws.ts"
import * as ProcessLedgerStore from "../process/ledger-store.ts"
import { LedgerPlace } from "../service.ts"
import * as LedgerRunDocs from "./run-docs.ts"

const real = ledgerKnowsProjects(LEDGER_BINARY)

/** Until the wall clock's second has turned over: the ledger records whole seconds, so what is written after is later. */
const nextSecond = Effect.gen(function* () {
  const second = Math.floor((yield* Clock.currentTimeMillis) / 1000)
  yield* Clock.currentTimeMillis.pipe(Effect.repeat({ schedule: Schedule.spaced("20 millis"), until: (ms) => Math.floor(ms / 1000) > second }))
})
const PROJECT = "run-docs-law"

/** The RunDocs over `binary` on `store`, as a checkout in `PROJECT`. */
const docsOn = (binary: string, store: string, directory: string) =>
  LedgerRunDocs.layer.pipe(
    Layer.provide(ProcessLedgerStore.callsLayer({ binary, store: Option.some(store), directory, retryMs: Option.some(60_000) })),
    Layer.provide(Layer.succeed(LedgerPlace, LedgerPlace.of({ repo: PROJECT, host: "law-host" }))),
    Layer.provide(BunServices.layer),
  )

if (!real) test.skip(`SKIPPED the ledger's RunDocs laws: no orchestrate binary that knows projects at ${LEDGER_BINARY}`, () => {})

if (real)
  runDocsLaws(
    "the ledger's RunDocs",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "run-docs-" })
      const store = `${dir}/ledger.db`
      const failed = ledgerProject(store, PROJECT)
      if (Option.isSome(failed)) return yield* Effect.die(failed.value)
      const directory = checkoutAt(`${dir}/checkout`, projectRemote(PROJECT))
      return {
        layer: docsOn(LEDGER_BINARY, store, directory),
        down: docsOn("/nonexistent/loop-probe-x/orchestrate", store, directory),
        later: nextSecond,
      }
    }).pipe(Effect.provide(BunServices.layer), Effect.orDie),
  )
