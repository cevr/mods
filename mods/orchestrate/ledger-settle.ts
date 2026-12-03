// The host-wide reconcile pass (cmd/orchestrate/server.ts runs it a minute after the start and every minute after, in
// the one location that leads the store's shared client): every open row of this host on the store, in every project,
// held to this server's record of its session (`runOf`, none for a session this server does not hold: another
// server's on the same store), and each this server no longer runs ended by its id (session-ends.ts `settledWrites`).
import { Clock, Effect, Option } from "effect"
import { type SessionRow, sessionsWhere } from "./ledger-store.ts"
import { LedgerStore, type LedgerUnavailable } from "./service.ts"
import { type HostRun, settledWrites } from "./session-ends.ts"

export const settlePass = (host: string, runOf: (row: SessionRow) => Effect.Effect<Option.Option<HostRun>>): Effect.Effect<void, LedgerUnavailable, LedgerStore> =>
  Effect.gen(function* () {
    const ledger = yield* LedgerStore
    const rows = yield* ledger.hostSessions(sessionsWhere({ host, open: true }))
    const runs = new Map(yield* Effect.forEach(rows, (row) => Effect.map(runOf(row), (run) => [row.id, run] as const), { concurrency: 4 }))
    const now = yield* Clock.currentTimeMillis
    yield* ledger.write(settledWrites(rows, (row) => Option.flatten(Option.fromUndefinedOr(runs.get(row.id))), now))
  })
