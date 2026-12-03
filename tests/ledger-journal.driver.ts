// One server's ledger client in a process of its own, for mods/orchestrate/process/journal.test.ts: it writes a
// session start for each id it is given (none: it only replays what its journal kept), says "written" once they are
// applied or kept, then runs until it is stopped. Run as `bun <this> <binary> <store> <journal> <checkout> [ids...]`.
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Console, Context, Effect, Layer, Option } from "effect"
import * as Ledger from "../mods/orchestrate/ledger-store.ts"
import * as ProcessLedgerStore from "../mods/orchestrate/process/ledger-store.ts"
import { LedgerStore } from "../mods/orchestrate/service.ts"

const [binary = "", store = "", journal = "", checkout = "", ...ids] = Bun.argv.slice(2)
const config = { binary, store: Option.some(store), retryMs: 200, callMs: 5_000, journal: Option.some(journal) }
const program = Effect.gen(function* () {
  const built = yield* Layer.build(ProcessLedgerStore.layer(config, checkout).pipe(Layer.provide(BunServices.layer)))
  const ledger = Context.get(built, LedgerStore)
  yield* ledger.write(ids.map((id, n) => Ledger.sessionReport(id, n + 1, "call", { parent: "ses_root", agent: "worker", started: "2026-12-03T10:00:00.000Z" })))
  yield* ledger.settled
  yield* Console.log("written")
  return yield* Effect.never
})
BunRuntime.runMain(Effect.scoped(program))
