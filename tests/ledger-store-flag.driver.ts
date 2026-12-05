// Drives every way the tests and the plugin start the `orchestrate` binary, for tests/ledger-store-flag.test.ts: the
// test seam (tests/ledger.ts: the binary check, a project set, a query, a drive scenario's project), the scenario
// runner's plugin options, the plugin's client (a write and a read), and the seam each adapter calls it through
// (ledger-calls.ts: `needs` and a call). Run as `bun <this> <scratch dir>`, with
// `ORCHESTRATE_BIN` the binary and HOME the home it must leave untouched.
import * as BunServices from "@effect/platform-bun/BunServices"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import { Console, Context, Effect, Layer, Option, Schema } from "effect"
import * as LedgerCalls from "../mods/orchestrate/ledger-calls.ts"
import * as Ledger from "../mods/orchestrate/ledger-store.ts"
import * as ProcessLedgerStore from "../mods/orchestrate/process/ledger-store.ts"
import { LedgerStore } from "../mods/orchestrate/service.ts"
import { checkoutAt, inLedgerProject, LEDGER_BINARY, ledgerKnowsProjects, ledgerOptions, ledgerProject, ledgerQuery, ledgerStoreIn, projectRemote } from "./ledger.ts"

const dir = Bun.argv[2] ?? "/nonexistent/loop-probe-x"
const knows = ledgerKnowsProjects()
const failed = ledgerProject(ledgerStoreIn(`${dir}/s`), "alpha")
const alpha = checkoutAt(`${dir}/alpha`, projectRemote("alpha"))
const rows = ledgerQuery(`${dir}/s`, "SELECT key FROM projects").rows.length
const options = ledgerOptions(`${dir}/s`)
const client = Effect.scoped(
  Effect.gen(function* () {
    yield* inLedgerProject(`${dir}/t`, `${dir}/t-project`)
    const built = yield* Layer.build(ProcessLedgerStore.fromOptions(Option.some(options.ledgerStore), options.ledgerBinary, alpha).pipe(Layer.provide(BunServices.layer)))
    const ledger = Context.get(built, LedgerStore)
    yield* ledger.write([Ledger.sessionReport("ses_flag", 1, "call", { parent: "ses_root", agent: "worker", started: "2026-12-03T10:00:00.000Z" })])
    yield* ledger.settled
    // The seam each plugin's adapter calls the ledger through (ledger-calls.ts), on a client of its own.
    const calls = Context.get(yield* Layer.build(ProcessLedgerStore.callsLayer({ binary: options.ledgerBinary, store: Option.some(ledgerStoreIn(`${dir}/c`)), directory: alpha }).pipe(Layer.provide(BunServices.layer))), LedgerCalls.LedgerCalls)
    yield* calls.needs(["start-record"])
    yield* calls.call("query", { sql: "SELECT 1" })
    return (yield* ledger.sessions(Ledger.sessionsWhere({}))).map((row) => row.id)
  }),
)
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
BunRuntime.runMain(Effect.flatMap(client, (sessions) => Console.log(encode({ binary: LEDGER_BINARY, knows, failed: Option.getOrElse(failed, () => ""), rows, store: options.ledgerStore, sessions }))))
