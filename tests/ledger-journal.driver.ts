// One server's ledger client in a process of its own, for mods/orchestrate/process/journal.test.ts: it writes a
// session start for each id it is given (none: it only replays what its journal kept), says "written" and why the
// ledger is down ("down: <why>", or "down: none") once they are applied or kept, then runs until it is stopped.
// Run as `bun <this> <binary> <store> <journal> <checkout> [--hang] [--count N] [--steps N] [ids...]`: `--hang` adds a
// teardown step that never ends (a shutdown that runs past its deadline); `--count N` writes N sessions, 1 000 a call;
// `--steps N` first writes N step starts (root `ses_stepN`, its child naming unit `u`) and, once all are written, says
// the step roots the store reads ("roots: <ids>", or "roots: unread <why>").
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Console, Context, Effect, Layer, Option } from "effect"
import * as Ledger from "../mods/orchestrate/ledger-store.ts"
import * as ProcessLedgerStore from "../mods/orchestrate/process/ledger-store.ts"
import { LedgerStore } from "../mods/orchestrate/service.ts"

const [binary = "", store = "", journal = "", checkout = "", ...rest] = Bun.argv.slice(2)
const hang = rest.includes("--hang")
const numberAfter = (flag: string) => Option.match(Option.liftPredicate(rest.indexOf(flag), (at) => at >= 0), { onNone: () => 0, onSome: (at) => Number(rest.slice(at + 1, at + 2).join("")) })
const count = numberAfter("--count")
const steps = numberAfter("--steps")
const valued = new Set(["--count", "--steps"].flatMap((flag) => Option.toArray(Option.liftPredicate(rest.indexOf(flag), (at) => at >= 0)).flatMap((at) => [at, at + 1])))
const named = rest.filter((arg, at) => arg !== "--hang" && !valued.has(at))
const ids = [...named, ...Array.from({ length: count }, (_, n) => `ses_n${n}`)]
const config = { binary, store: Option.some(store), retryMs: 200, callMs: 5_000, journal: Option.some(journal) }
const program = Effect.gen(function* () {
  const built = yield* Layer.build(ProcessLedgerStore.layer(config, checkout).pipe(Layer.provide(BunServices.layer)))
  // Added after the ledger, so it runs first and the ledger's own teardown never comes.
  if (hang) yield* Effect.addFinalizer(() => Effect.never)
  const ledger = Context.get(built, LedgerStore)
  yield* ledger.write(Array.from({ length: steps }, (_, n) => Ledger.sessionReport(`ses_child${n}`, 1, "call", { parent: `ses_step${n}`, agent: "implementor", unit: "u", started: "2026-12-03T09:00:00.000Z" })))
  for (const batch of Arr.chunksOf(ids, 1_000))
    yield* ledger.write(batch.map((id) => Ledger.sessionReport(id, 1, "call", { parent: "ses_root", agent: "worker", started: "2026-12-03T10:00:00.000Z" })))
  yield* ledger.settled
  if (steps > 0)
    yield* Console.log(
      `roots: ${yield* Effect.match(ledger.stepRoots, { onFailure: (unavailable) => `unread ${unavailable.reason}`, onSuccess: (roots) => roots.map((root) => root.sessionID).join(",") })}`,
    )
  yield* Console.log("written")
  yield* Console.log(`down: ${Option.getOrElse(yield* ledger.down, () => "none")}`)
  return yield* Effect.never
})
BunRuntime.runMain(Effect.scoped(program))
