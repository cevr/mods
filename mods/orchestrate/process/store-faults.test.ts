// A store fault is the ledger unavailable, as a missing binary is: over the real binary on a scratch store, a store
// that refuses writes (its file read only, `StoreFailed`) keeps them, the status says "ledger unavailable: <why>"
// once for that cause, and once the store is writable again the kept writes land, with no restart. Every refusal the
// binary can answer is named retry (a fault of the store or the host) or drop (a refusal of the command itself).
import { describe, expect, test } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Context, Effect, Exit, FileSystem, Layer, Option, Schedule, Scope } from "effect"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { checkoutAt, LEDGER_BINARY, ledgerKnowsProjects, ledgerProject, projectRemote } from "../../../tests/ledger.ts"
import * as Ledger from "../ledger-store.ts"
import { noticeOf, whyDown } from "../ledger-notice.ts"
import { LedgerStore } from "../service.ts"
import * as ProcessLedgerStore from "./ledger-store.ts"

const real = ledgerKnowsProjects(LEDGER_BINARY)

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
})
