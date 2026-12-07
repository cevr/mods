// A store fault is the ledger unavailable, as a missing binary is: over the real binary on a scratch store, a store
// that refuses writes (its file read only, `StoreFailed`) keeps them, the status says "ledger unavailable: <why>"
// once for that cause, and once the store is writable again the kept writes land, with no restart. Every refusal the
// binary can answer is named retry (a fault of the store or the host) or drop (a refusal of the command itself).
import { describe, expect, test } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Clock, Context, Effect, Exit, FileSystem, Layer, Option, Result, Schedule, Schema, Scope } from "effect"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { checkoutAt, LEDGER_BINARY, ledgerKnowsProjects, ledgerProject, projectRemote } from "../../../tests/ledger.ts"
import * as Ledger from "../ledger-store.ts"
import { noticeOf, whyDown } from "../ledger-notice.ts"
import { LedgerStore } from "../service.ts"
import * as ProcessLedgerStore from "./ledger-store.ts"

const real = ledgerKnowsProjects(LEDGER_BINARY)
const quote = Schema.encodeSync(Schema.fromJsonString(Schema.String))

/** Every refusal kind schema 11's binary answers (Ergo modules/orchestrate/orchestrate/orchestrateapi/api.ergo `Failure`). */
const KINDS = [
  "NotFound", "AlreadyExists", "InvalidTransition", "CommandReused", "InvalidInput", "Unverified", "NotAcceptedHead", "LaneHeld", "NotOwner",
  "LandingBusy", "StaleHead", "NoLease", "NoProject", "StoreFailed", "Unavailable", "Malformed", "QueryUnsupported", "GitFailed",
]

describe("what the client does with each refusal", () => {
  test("every kind the binary answers is named retry or drop, and only the store's and the host's faults are retried", () => {
    expect(Object.keys(Ledger.REFUSALS).toSorted()).toEqual(KINDS.toSorted())
    expect(KINDS.filter((kind) => Ledger.isFault({ _tag: kind })).toSorted()).toEqual(["GitFailed", "LandingBusy", "Malformed", "StoreFailed", "Unavailable"])
  })
})

if (!real) test.skip(`SKIPPED the store-fault law: no orchestrate binary that knows projects at ${LEDGER_BINARY}`, () => {})

describe.skipIf(!real)("a store that refuses writes", () => {
  platformTest(
    "keeps them: ledger unavailable once for its cause, and they land once the store is writable, no restart",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ledger-faults-" })
      const store = `${dir}/ledger.db`
      const failed = ledgerProject(store, "alpha")
      if (Option.isSome(failed)) return yield* Effect.die(failed.value)
      const alpha = checkoutAt(`${dir}/alpha`, projectRemote("alpha"))
      yield* fs.chmod(store, 0o444)
      const scope = yield* Scope.make()
      const config = { binary: LEDGER_BINARY, store: Option.some(store), retryMs: 300, callMs: 10_000, journal: Option.none<string>() }
      const ledger = Context.get(yield* Layer.buildWithScope(ProcessLedgerStore.shared(config, alpha).pipe(Layer.provide(BunServices.layer)), scope), LedgerStore)
      yield* ledger.write([Ledger.sessionReport("ses_kept", 1, "call", { parent: "ses_root", agent: "worker", started: "2026-12-03T10:00:00.000Z" })])
      yield* ledger.settled
      // Two statuses of one session while the store refuses, then one of another session: the line once a session.
      const told = new Set<string>()
      const first = noticeOf(told, "ses_root", yield* whyDown(ledger, "alpha", "2 seconds"))
      const second = noticeOf(told, "ses_root", yield* whyDown(ledger, "alpha", "2 seconds"))
      const other = noticeOf(told, "ses_other", yield* whyDown(ledger, "alpha", "2 seconds"))
      // The store writable again: its file, and the -shm and -wal SQLite made beside it with the file's read-only mode.
      yield* Effect.forEach([store, `${store}-shm`, `${store}-wal`], (file) => Effect.ignore(fs.chmod(file, 0o644)), { discard: true })
      const ids = Effect.map(ledger.sessions(Ledger.sessionsWhere({})), (rows) => rows.map((row) => row.id))
      const landed = yield* ids.pipe(
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
        Effect.repeat({ until: (rows) => rows.includes("ses_kept"), schedule: Schedule.spaced("100 millis"), times: 100 }),
      )
      const after = yield* whyDown(ledger, "alpha", "2 seconds")
      yield* Scope.close(scope, Exit.void)
      expect({
        first: first.map((line) => line.startsWith("ledger unavailable: ") && line.includes("StoreFailed")),
        second,
        other: other.length,
        landed,
        after: Option.isNone(after),
      }).toEqual({ first: [true], second: [], other: 1, landed: ["ses_kept"], after: true })
    }),
    hangGuard("local-pair"),
  )

  platformTest(
    "an in-flight read on the shared child fails promptly when a concurrent write puts the child down, never waiting out callMs",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ledger-inflight-" })
      const store = `${dir}/ledger.db`
      const failed = ledgerProject(store, "alpha")
      if (Option.isSome(failed)) return yield* Effect.die(failed.value)
      const alpha = checkoutAt(`${dir}/alpha`, projectRemote("alpha"))
      // A thin proxy around the real binary that holds `query` calls for 150 ms so a concurrent `session-report`
      // against the read-only store fails with StoreFailed and closes the child while `query` is still in flight.
      const proxy = `${dir}/delay-query.ts`
      yield* fs.writeFileString(
        proxy,
        [
          "#!/usr/bin/env bun",
          'import { spawn } from "node:child_process"',
          'import { createInterface } from "node:readline"',
          `const child = spawn(${quote(LEDGER_BINARY)}, process.argv.slice(2), { stdio: ["pipe", "pipe", "inherit"] })`,
          "const rlIn = createInterface({ input: process.stdin })",
          "const rlOut = createInterface({ input: child.stdout })",
          'rlIn.on("line", (line) => {',
          "  const send = () => { if (!child.stdin.destroyed) child.stdin.write(line + \"\\n\") }",
          '  if (line.includes("SELECT 1")) setTimeout(send, 150)',
          "  else send()",
          "})",
          'rlIn.on("close", () => child.stdin.end())',
          'rlOut.on("line", (line) => process.stdout.write(line + "\\n"))',
          'child.on("exit", (code) => process.exit(code ?? 0))',
          "",
        ].join("\n"),
      )
      yield* fs.chmod(proxy, 0o755)
      yield* Effect.forEach([store, `${store}-shm`, `${store}-wal`], (file) => Effect.ignore(fs.chmod(file, 0o444)), { discard: true })
      const scope = yield* Scope.make()
      const config = { binary: proxy, store: Option.some(store), retryMs: 50, callMs: 5_000, journal: Option.none<string>() }
      const client = yield* ProcessLedgerStore.sharedClient(config).pipe(Effect.provideService(Scope.Scope, scope))
      // Warm up the child so both calls share the running child.
      yield* client.units(alpha)
      const started = yield* Clock.currentTimeMillis
      yield* client.write(alpha, [Ledger.sessionReport("ses_race", 1, "call", { parent: "ses_root", agent: "worker", started: "2026-12-03T10:00:00.000Z" })])
      const result = yield* Effect.result(client.call(alpha, "query", { sql: "SELECT 1" }))
      const elapsed = (yield* Clock.currentTimeMillis) - started
      const ledger = ProcessLedgerStore.at(client, alpha)
      const down = yield* whyDown(ledger, "alpha", "2 seconds")
      yield* Effect.forEach([store, `${store}-shm`, `${store}-wal`], (file) => Effect.ignore(fs.chmod(file, 0o644)), { discard: true })
      yield* Scope.close(scope, Exit.void)
      const reason = Result.match(result, {
        onSuccess: () => "",
        onFailure: (error) => Option.getOrElse(Option.map(Option.liftPredicate(error, (each) => each._tag === "LedgerUnavailable"), (each) => each.reason), () => ""),
      })
      expect({
        failedPromptly: elapsed < 1_500,
        timedOut: reason.includes("did not answer"),
        namedStoreFault: reason.includes("StoreFailed"),
        downNamedStoreFault: Option.exists(down, (unavailable) => unavailable.reason.includes("StoreFailed")),
      }).toEqual({ failedPromptly: true, timedOut: false, namedStoreFault: true, downNamedStoreFault: true })
    }),
    hangGuard("local-pair"),
  )

  platformTest(
    "a start reading a journal past the cap on a read-only store reports the cap clause on an immediate whyDown and never stalls under tight retries",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ledger-cap-why-" })
      const store = `${dir}/ledger.db`
      const failed = ledgerProject(store, "alpha")
      if (Option.isSome(failed)) return yield* Effect.die(failed.value)
      const alpha = checkoutAt(`${dir}/alpha`, projectRemote("alpha"))
      const journal = `${dir}/journal.jsonl`
      const lines = Array.from(
        { length: 10_005 },
        (_, n) => `{"k":"kept","id":"session:ses_seed_${n}:1:seed","cwd":${quote(alpha)},"write":{"_tag":"SessionReport","commandId":"session:ses_seed_${n}:1:seed","session":"ses_seed_${n}","rev":1,"fields":{"started":"2026-12-03T10:00:00.000Z"}}}`,
      )
      yield* fs.writeFileString(journal, `${lines.join("\n")}\n`)
      yield* Effect.forEach([store, `${store}-shm`, `${store}-wal`], (file) => Effect.ignore(fs.chmod(file, 0o444)), { discard: true })
      const scope = yield* Scope.make()
      const config = { binary: LEDGER_BINARY, store: Option.some(store), retryMs: 1, callMs: 5_000, journal: Option.some(journal) }
      const ledger = Context.get(yield* Layer.buildWithScope(ProcessLedgerStore.shared(config, alpha).pipe(Layer.provide(BunServices.layer)), scope), LedgerStore)
      const cap = "; the oldest kept writes are dropped past the journal's cap of 10000"
      const probes = yield* Effect.forEach(Array.from({ length: 8 }, (_, n) => n), () =>
        Effect.gen(function* () {
          const started = yield* Clock.currentTimeMillis
          const down = yield* whyDown(ledger, "alpha", "2 seconds")
          const ms = (yield* Clock.currentTimeMillis) - started
          return { hasCap: Option.exists(down, (unavailable) => unavailable.reason.includes(cap)), fast: ms < 1_500 }
        }),
      )
      yield* Effect.forEach([store, `${store}-shm`, `${store}-wal`], (file) => Effect.ignore(fs.chmod(file, 0o644)), { discard: true })
      yield* Scope.close(scope, Exit.void)
      expect(probes).toEqual(Array.from({ length: 8 }, () => ({ hasCap: true, fast: true })))
    }),
    hangGuard("local-pair"),
  )

  platformTest(
    "a start reading a journal past the cap waits for the first replayed write before whyDown can claim the ledger is up",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ledger-replay-why-" })
      const store = `${dir}/ledger.db`
      const failed = ledgerProject(store, "alpha")
      if (Option.isSome(failed)) return yield* Effect.die(failed.value)
      const alpha = checkoutAt(`${dir}/alpha`, projectRemote("alpha"))
      // Hold only `session-report` for 150 ms so an immediate `units` read would succeed before the replayed write
      // fails unless `settled` waits on the replayed journal.
      const proxy = `${dir}/delay-write.ts`
      yield* fs.writeFileString(
        proxy,
        [
          "#!/usr/bin/env bun",
          'import { spawn } from "node:child_process"',
          'import { createInterface } from "node:readline"',
          `const child = spawn(${quote(LEDGER_BINARY)}, process.argv.slice(2), { stdio: ["pipe", "pipe", "inherit"] })`,
          "const rlIn = createInterface({ input: process.stdin })",
          "const rlOut = createInterface({ input: child.stdout })",
          'rlIn.on("line", (line) => {',
          "  const send = () => { if (!child.stdin.destroyed) child.stdin.write(line + \"\\n\") }",
          '  if (line.includes("session-report")) setTimeout(send, 150)',
          "  else send()",
          "})",
          'rlIn.on("close", () => child.stdin.end())',
          'rlOut.on("line", (line) => process.stdout.write(line + "\\n"))',
          'child.on("exit", (code) => process.exit(code ?? 0))',
          "",
        ].join("\n"),
      )
      yield* fs.chmod(proxy, 0o755)
      const journal = `${dir}/journal.jsonl`
      const lines = Array.from(
        { length: 10_005 },
        (_, n) => `{"k":"kept","id":"session:ses_r_${n}:1:seed","cwd":${quote(alpha)},"write":{"_tag":"SessionReport","commandId":"session:ses_r_${n}:1:seed","session":"ses_r_${n}","rev":1,"fields":{"started":"2026-12-03T10:00:00.000Z"}}}`,
      )
      yield* fs.writeFileString(journal, `${lines.join("\n")}\n`)
      yield* Effect.forEach([store, `${store}-shm`, `${store}-wal`], (file) => Effect.ignore(fs.chmod(file, 0o444)), { discard: true })
      const scope = yield* Scope.make()
      const config = { binary: proxy, store: Option.some(store), retryMs: 50, callMs: 5_000, journal: Option.some(journal) }
      const ledger = Context.get(yield* Layer.buildWithScope(ProcessLedgerStore.shared(config, alpha).pipe(Layer.provide(BunServices.layer)), scope), LedgerStore)
      const cap = "; the oldest kept writes are dropped past the journal's cap of 10000"
      const down = yield* whyDown(ledger, "alpha", "2 seconds")
      yield* Effect.forEach([store, `${store}-shm`, `${store}-wal`], (file) => Effect.ignore(fs.chmod(file, 0o644)), { discard: true })
      yield* Scope.close(scope, Exit.void)
      expect({
        isDown: Option.isSome(down),
        hasCap: Option.exists(down, (unavailable) => unavailable.reason.includes(cap)),
      }).toEqual({ isDown: true, hasCap: true })
    }),
    hangGuard("local-pair"),
  )
})
