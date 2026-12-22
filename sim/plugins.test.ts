// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// The world's doubles of what a plugin keeps outside OpenCode keep the same
// laws as the adapters OpenCode runs: the runs in the world's ledger
// (`runTables`) the RunTables laws the ledger adapter keeps on the binary
// (mods/status/ledger/run-tables.test.ts), and the step log read back from
// the call log's lines through the world's ledger (`teedCallLog`, over a memory
// ledger) the StepLog laws the ledger's step log keeps (mods/orchestrate/ledger/step-log.test.ts).
import { stepLogLaws } from "@dotfiles/opencode-orchestrate/laws"
import { runTablesLaws } from "@dotfiles/opencode-status/laws"
import * as MemoryRunLedger from "@dotfiles/opencode-status/memory/ledger-calls"
import { DateTime, Effect, Layer, Option } from "effect"
import type { CallLine } from "@dotfiles/opencode-orchestrate/call-line"
import * as LedgerStepLog from "@dotfiles/opencode-orchestrate/ledger/step-log"
import * as MemoryLedgerStore from "@dotfiles/opencode-orchestrate/memory/ledger-store"
import { CallLog, LedgerPlace } from "@dotfiles/opencode-orchestrate/service"
import { runTables, teedCallLog } from "./plugins.ts"

const REPOSITORY = "/repo"

/** The world's ledger holding `runs` as rows of the repository's project, each unit in its phase and round, moved now. */
runTablesLaws("the world's ledger's RunTables", (runs) =>
  Effect.gen(function* () {
    const at = yield* DateTime.now
    const ledger = MemoryRunLedger.empty()
    ledger.projects.set(REPOSITORY, "world")
    for (const run of runs) for (const unit of run.units) ledger.units.push(MemoryRunLedger.planned({ repo: "world", run: run.name, id: unit.unit }, unit.phase, unit.round, at))
    return {
      layer: runTables(ledger),
      repository: REPOSITORY,
      outside: "/outside",
      // One store holds every run: it spoils whole, naming itself.
      spoil: Effect.sync(() => {
        ledger.unreadable = Option.some("the world's ledger store is not a database")
        return "the world's ledger store"
      }),
      spoilRun: Option.none(),
    }
  }),
)

/** Each step a call line naming its child, a second apart, as the plugin's CallLog writes it. */
const linesOf = (steps: Readonly<Record<string, ReadonlyArray<string>>>): ReadonlyArray<CallLine> =>
  Object.entries(steps).flatMap(([sessionID, units]) =>
    units.map((unit, index): CallLine => ({
      kind: "call",
      at: `2026-11-04T15:00:${String(index).padStart(2, "0")}.000Z`,
      sessionID,
      callID: `call-${index}`,
      from: "orchestrator",
      agent: "implementor",
      reason: "described",
      child: `${sessionID}-${index}`,
      step: { role: "implementor", run: "repository", unit, round: 1 },
    })),
  )

stepLogLaws("the world's call log's StepLog", (steps) =>
  Layer.effectDiscard(Effect.flatMap(CallLog, (log) => Effect.forEach(linesOf(steps), log.append, { discard: true }))).pipe(
    Layer.provideMerge(Layer.merge(LedgerStepLog.layer, teedCallLog([]))),
    Layer.provide(Layer.merge(MemoryLedgerStore.layer, Layer.succeed(LedgerPlace, LedgerPlace.of({ repo: "world", host: "sim" })))),
  ),
)
