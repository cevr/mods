// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// The world's doubles of what a plugin keeps outside OpenCode keep the same
// laws as the adapters OpenCode runs: the status script's runs in the world's
// shell (`runTables`) the RunTables laws the process adapter keeps on disk
// (mods/status/process/run-tables.test.ts), and the step log read back from
// the call log's lines through the world's ledger (`teedCallLog`, over a memory
// ledger) the StepLog laws the ledger's step log keeps (mods/orchestrate/ledger/step-log.test.ts).
import { stepLogLaws } from "@dotfiles/opencode-orchestrate/laws"
import { runTablesLaws } from "@dotfiles/opencode-status/laws"
import type { RunTable } from "@dotfiles/opencode-status/run-table"
import { Array as Arr, Effect, Layer, Option } from "effect"
import type { CallLine } from "@dotfiles/opencode-orchestrate/call-line"
import * as LedgerStepLog from "@dotfiles/opencode-orchestrate/ledger/step-log"
import * as MemoryLedgerStore from "@dotfiles/opencode-orchestrate/memory/ledger-store"
import { CallLog, LedgerPlace } from "@dotfiles/opencode-orchestrate/service"
import { runTables, teedCallLog } from "./plugins.ts"
import * as World from "./world.ts"

const SCRIPT = "/skills/orchestrate/scripts/status.ts"
const REPOSITORY = "/repo"

/** A world whose shell holds `runs` under the repository, read by the status script; `spoil` makes the script fail on one run. */
runTablesLaws("the world's status script's RunTables", (runs: ReadonlyArray<RunTable>) =>
  Effect.sync(() => {
    const spoiled = new Set<string>()
    const root = `${REPOSITORY}/tmp/orchestrate`
    const processes = (command: string): World.Process => {
      if (command === `ls -1 ${root}` && runs.length > 0) return { exitCode: 0, stdout: runs.map((run) => `${run.name}\n`).join(""), ms: 1 }
      if (command.startsWith("ls -1 ")) return { exitCode: 2, stdout: "", ms: 1 }
      return Option.match(
        Arr.findFirst(runs, (each) => command === `bun ${SCRIPT} ${root}/${each.name}`),
        {
          onNone: () => World.PROCESSES(command),
          onSome: (run): World.Process => {
            if (spoiled.has(run.name)) return { exitCode: 1, stdout: `cannot read ${root}/${run.name}\n`, ms: 1 }
            return { exitCode: 0, stdout: run.table, ms: 1 }
          },
        },
      )
    }
    const world = World.make({ seed: 1, script: () => World.say(""), processes })
    return {
      layer: runTables(world, SCRIPT),
      repository: REPOSITORY,
      outside: "/outside",
      spoil: (name: string) =>
        Effect.sync(() => {
          spoiled.add(name)
        }),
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
      description: `implementor ${unit} r1`,
    })),
  )

stepLogLaws("the world's call log's StepLog", (steps) =>
  Layer.effectDiscard(Effect.flatMap(CallLog, (log) => Effect.forEach(linesOf(steps), log.append, { discard: true }))).pipe(
    Layer.provideMerge(Layer.merge(LedgerStepLog.layer, teedCallLog([]))),
    Layer.provide(Layer.merge(MemoryLedgerStore.layer, Layer.succeed(LedgerPlace, LedgerPlace.of({ repo: "world", host: "sim" })))),
  ),
)
