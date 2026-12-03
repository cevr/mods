// One reconcile for the host's one store: after a restart, one pass ends every open row this server wrote, in every
// project (one a session of the restarted server touches, one none touches, one whose project is no longer registered),
// whichever way the server stopped, and leaves the open row of another server alive on the same store. Over the real
// binary on a scratch store; the server's own record of its sessions is the fork's (session-ends.ts `hostRunOf`).
import { describe, expect, test } from "bun:test"
import { spawnSync } from "bun"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Context, DateTime, Deferred, Effect, Exit, FileSystem, Layer, Option, Scope } from "effect"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { checkoutAt, LEDGER_BINARY, ledgerKnowsProjects, ledgerProject, projectRemote } from "../../../tests/ledger.ts"
import * as Ledger from "../ledger-store.ts"
import { settlePass } from "../ledger-settle.ts"
import { LedgerStore } from "../service.ts"
import { HostRun, hostRunOf } from "../session-ends.ts"
import * as ProcessLedgerStore from "./ledger-store.ts"

const real = ledgerKnowsProjects(LEDGER_BINARY)
const STOPS = ["SIGKILL", "SIGTERM", "clean stop"] as const
const PROJECTS = ["touched", "untouched", "unregistered"] as const
const config = (store: string) => ({ binary: LEDGER_BINARY, store: Option.some(store), retryMs: 300, callMs: 10_000, journal: Option.none<string>() })

/** A server's ledger client at `cwd`, of its own (another server process's stand-in), held in `scope`. */
const clientAt = (scope: Scope.Scope, store: string, cwd: string) =>
  Effect.map(Layer.buildWithScope(ProcessLedgerStore.layer(config(store), cwd).pipe(Layer.provide(BunServices.layer)), scope), (built) => Context.get(built, LedgerStore))

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at))
const run = (id: string, at: number) => Ledger.sessionReport(id, at, "run", { host: "mac", parent: "ses_root", agent: "worker", started: iso(at) })

/** One stop kind with one or two servers on the store: each row after the restarted server's one pass. */
const play = (stop: (typeof STOPS)[number], servers: 1 | 2) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ledger-settle-" })
    const store = `${dir}/ledger.db`
    const checkout = { touched: `${dir}/touched`, untouched: `${dir}/untouched`, unregistered: `${dir}/unregistered` }
    for (const key of PROJECTS) {
      const failed = ledgerProject(store, key)
      if (Option.isSome(failed)) return yield* Effect.die(failed.value)
      checkoutAt(checkout[key], projectRemote(key))
    }
    // The first server: one child in each project, running when it stops.
    const first = yield* Scope.make()
    for (const key of PROJECTS) {
      const ledger = yield* clientAt(first, store, checkout[key])
      yield* ledger.write([run(`ses_${key}`, 1_000)])
      yield* ledger.settled
    }
    // Another server on the store, alive through it all: its child runs, in the touched project.
    const other = yield* Scope.make()
    if (servers === 2) {
      const ledger = yield* clientAt(other, store, checkout.touched)
      yield* ledger.write([run("ses_other", 1_500)])
      yield* ledger.settled
    }
    yield* Scope.close(first, Exit.void)
    // The project no longer registered for its checkout's origin.
    spawnSync([LEDGER_BINARY, "--store", store, "project-set", "-actor", "test", "-command-id", "moved", "-key", "unregistered", "-remote", "https://example.invalid/elsewhere.git"])
    // The restarted server (from t=10 000): its record of its children, as the fork leaves it; the other server's child
    // is no session of its.
    const since = 10_000
    const record = (id: string): Option.Option<HostRun> => {
      if (id === "ses_other") return Option.none()
      const idle = Option.liftPredicate(1_200, () => stop !== "SIGKILL")
      return Option.some(hostRunOf({ busy: Option.some(1_000), idle }, Option.none(), since))
    }
    const second = yield* Scope.make()
    const ledger = yield* clientAt(second, store, checkout.touched)
    yield* settlePass("mac", (row) => Effect.succeed(record(row.id))).pipe(Effect.provideService(LedgerStore, ledger))
    yield* ledger.settled
    const rows = yield* ledger.hostSessions(Ledger.sessionsWhere({}))
    yield* Scope.close(second, Exit.void)
    yield* Scope.close(other, Exit.void)
    return rows.map((row) => [row.id, Option.match(row.ended, { onNone: () => "open", onSome: () => Option.getOrElse(row.outcome, () => "ended") })])
  })

if (!real) test.skip(`SKIPPED the host-wide reconcile law: no orchestrate binary that knows projects at ${LEDGER_BINARY}`, () => {})

describe.skipIf(!real)("one reconcile for the host's one store", () => {
  platformTest(
    "every stop kind x one or two servers: one pass ends this server's open rows in every project, and leaves the other server's",
    Effect.gen(function* () {
      const found: Array<unknown> = []
      for (const stop of STOPS)
        for (const servers of [1, 2] as const) found.push([stop, servers, (yield* play(stop, servers)).toSorted()])
      const ours = [["ses_touched", "interrupted"], ["ses_unregistered", "interrupted"], ["ses_untouched", "interrupted"]]
      expect(found).toEqual(STOPS.flatMap((stop) => [[stop, 1, ours], [stop, 2, [["ses_other", "open"], ...ours]]]))
    }),
    hangGuard("local-pair"),
  )

  platformTest(
    "the pass has one leader per store in a server: a second location waits, and takes over when the first ends",
    Effect.gen(function* () {
      const shared = { ...config("/nonexistent/loop-probe-x/ledger.db"), binary: "/nonexistent/loop-probe-x/orchestrate" }
      const held = yield* Scope.make()
      const client = yield* ProcessLedgerStore.sharedClient(shared).pipe(Effect.provideService(Scope.Scope, held))
      const first = yield* Scope.make()
      yield* client.lead.pipe(Effect.provideService(Scope.Scope, first))
      const took = yield* Deferred.make<boolean>()
      const second = yield* Scope.make()
      yield* Effect.forkChild(client.lead.pipe(Effect.provideService(Scope.Scope, second), Effect.andThen(Deferred.succeed(took, true))))
      for (let n = 0; n < 20; n++) yield* Effect.yieldNow
      const before = yield* Deferred.isDone(took)
      yield* Scope.close(first, Exit.void)
      const after = yield* Deferred.await(took)
      yield* Scope.close(second, Exit.void)
      yield* Scope.close(held, Exit.void)
      expect([before, after]).toEqual([false, true])
    }),
    hangGuard("local-pair"),
  )
})
