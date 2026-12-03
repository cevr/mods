// One server's ledger client in a process of its own, for mods/orchestrate/process/journal.test.ts: it writes a
// session start for each id it is given (none: it only replays what its journal kept), says "written" and why the
// ledger is down ("down: <why>", or "down: none") once they are applied or kept, then runs until it is stopped.
// Run as `bun <this> <binary> <store> <journal> <checkout> [--hang] [--count N] [ids...]`: `--hang` adds a teardown
// step that never ends (a shutdown that runs past its deadline); `--count N` writes N sessions, 1 000 a call.
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Console, Context, Effect, Layer, Option } from "effect"
import * as Ledger from "../mods/orchestrate/ledger-store.ts"
import * as ProcessLedgerStore from "../mods/orchestrate/process/ledger-store.ts"
import { LedgerStore } from "../mods/orchestrate/service.ts"

const [binary = "", store = "", journal = "", checkout = "", ...rest] = Bun.argv.slice(2)
const hang = rest.includes("--hang")
const countAt = rest.indexOf("--count")
const count = Option.match(Option.liftPredicate(countAt, (at) => at >= 0), { onNone: () => 0, onSome: (at) => Number(rest.slice(at + 1, at + 2).join("")) })
const named = rest.filter((arg, at) => arg !== "--hang" && arg !== "--count" && (countAt < 0 || at !== countAt + 1))
const ids = [...named, ...Array.from({ length: count }, (_, n) => `ses_n${n}`)]
const config = { binary, store: Option.some(store), retryMs: 200, callMs: 5_000, journal: Option.some(journal) }
const program = Effect.gen(function* () {
  const built = yield* Layer.build(ProcessLedgerStore.layer(config, checkout).pipe(Layer.provide(BunServices.layer)))
  // Added after the ledger, so it runs first and the ledger's own teardown never comes.
  if (hang) yield* Effect.addFinalizer(() => Effect.never)
  const ledger = Context.get(built, LedgerStore)
  for (const batch of Arr.chunksOf(ids, 1_000))
    yield* ledger.write(batch.map((id) => Ledger.sessionReport(id, 1, "call", { parent: "ses_root", agent: "worker", started: "2026-12-03T10:00:00.000Z" })))
  yield* ledger.settled
  yield* Console.log("written")
  yield* Console.log(`down: ${Option.getOrElse(yield* ledger.down, () => "none")}`)
  return yield* Effect.never
})
BunRuntime.runMain(Effect.scoped(program))
