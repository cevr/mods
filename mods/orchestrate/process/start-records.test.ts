// Each start's decision on the host's ledger (ledger/call-log.ts over the binary): a start held by the pace or the
// Sabbath is a start row, held with why and until when; started, lowered and denied likewise; a held start's opening
// replaces its row. Over the real binary on a scratch store, every call naming it (--store).
import { describe, expect, test } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Context, Effect, FileSystem, Layer, Option } from "effect"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { checkoutAt, LEDGER_BINARY, ledgerKnowsProjects, ledgerProject, ledgerQuery, projectRemote } from "../../../tests/ledger.ts"
import type { CallLine } from "../call-line.ts"
import { textAt } from "../ledger-store.ts"
import * as LedgerCallLog from "../ledger/call-log.ts"
import { CallLog, LedgerPlace, LedgerStore } from "../service.ts"
import * as ProcessLedgerStore from "./ledger-store.ts"

const real = ledgerKnowsProjects(LEDGER_BINARY)
const OPENS = "2026-12-05T18:00:00.000Z"
const config = (store: string) => ({ binary: LEDGER_BINARY, store: Option.some(store), retryMs: 300, callMs: 10_000, journal: Option.none<string>() })
/** The call log over the binary's client at `checkout`, on the scratch `store`. */
const logOn = (store: string, checkout: string) =>
  LedgerCallLog.layer.pipe(
    Layer.provideMerge(Layer.merge(ProcessLedgerStore.layer(config(store), checkout).pipe(Layer.provide(BunServices.layer)), Layer.succeed(LedgerPlace, LedgerPlace.of({ repo: "starts", host: "mac" })))),
  )
const routed = { sessionID: "root", from: "orchestrator", reason: "described", model: "anthropic/claude-opus" } as const

const LINES: ReadonlyArray<CallLine> = [
  // Held by the pace, then opened: one row, started.
  { kind: "latched", at: "2026-12-05T15:00:00.000Z", callID: "c1", agent: "implementor", child: "ses_a", hold: "pace", why: "pace spent", opens: OPENS, ...routed },
  { kind: "call", at: "2026-12-05T18:00:01.000Z", callID: "c1", agent: "implementor", child: "ses_a", ...routed },
  // Held by the Sabbath.
  { kind: "latched", at: "2026-12-05T15:00:02.000Z", callID: "c2", agent: "verifier", child: "ses_b", hold: "sabbath", why: "the Sabbath rest", opens: OPENS, ...routed },
  // Lowered, and denied.
  { kind: "call", at: "2026-12-05T15:00:03.000Z", callID: "c3", agent: "worker", lowered: "max", ...routed },
  { kind: "denied", at: "2026-12-05T15:00:04.000Z", sessionID: "root", callID: "c4", tool: "subagent", why: "the Sabbath rest", agent: "implementor" },
]

if (!real) test.skip(`SKIPPED the start rows' law: no orchestrate binary that knows projects at ${LEDGER_BINARY}`, () => {})

describe.skipIf(!real)("a start's row on the host's ledger", () => {
  platformTest(
    "held by the pace or the Sabbath with why and until when, started, lowered and denied, an opening replacing its held row",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "start-rows-" })
      const store = `${dir}/ledger.db`
      const failed = ledgerProject(store, "starts")
      if (Option.isSome(failed)) return yield* Effect.die(failed.value)
      const checkout = checkoutAt(`${dir}/starts`, projectRemote("starts"))
      const built = yield* Layer.build(logOn(store, checkout))
      yield* Effect.forEach(LINES, Context.get(built, CallLog).append, { discard: true })
      yield* Context.get(built, LedgerStore).settled
      const rows = ledgerQuery(dir, "SELECT call_id, agent, outcome, child, why, until FROM starts ORDER BY call_id").rows.map((row) =>
        [0, 1, 2, 3, 4, 5].map((at) => textAt(row, at)),
      )
      const some = (...cells: ReadonlyArray<string | 0>) => cells.map((cell) => Option.liftPredicate(cell, (each): each is string => each !== 0))
      expect(rows).toEqual([
        some("c1/ses_a", "implementor", "started", "ses_a", 0, 0),
        some("c2/ses_b", "verifier", "held", "ses_b", "the Sabbath rest", OPENS),
        some("c3@2026-12-05T15:00:03.000Z", "worker", "lowered", 0, "max", 0),
        some("c4@2026-12-05T15:00:04.000Z", "implementor", "denied", 0, "the Sabbath rest", 0),
      ])
    }),
    hangGuard("local-pair"),
  )
})
