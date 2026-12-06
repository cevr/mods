import { DateTime, Effect, Option } from "effect"
import { runTablesLaws } from "../laws.ts"
import * as MemoryRunTables from "./run-tables.ts"

/** A run's table as the ledger adapter prints one: each unit's phase and round, since `at`. */
const tableOf = (units: ReadonlyArray<{ readonly unit: string; readonly phase: string; readonly round: number }>, at: DateTime.DateTime) => {
  const since = DateTime.formatIso(at)
  return `| Unit | State | Round | Since |\n| --- | --- | --- | --- |\n${units.map((unit) => `| ${unit.unit} | ${unit.phase} | ${unit.round} | ${since} |\n`).join("")}`
}

runTablesLaws("memory RunTables", (seeds) =>
  Effect.gen(function* () {
    const at = yield* DateTime.now
    const broken = new Map<string, string>()
    const runs: MemoryRunTables.MemoryRuns = { tables: new Map([["/repo", seeds.map((run) => ({ name: run.name, table: tableOf(run.units, at) }))]]), broken }
    return {
      layer: MemoryRunTables.layer(runs),
      repository: "/repo",
      outside: "/elsewhere",
      spoil: Effect.sync(() => {
        runs.failure = "the memory runs cannot be read"
        return "the memory runs"
      }),
      // Each run is held apart: one can spoil alone.
      spoilRun: Option.some((name: string) =>
        Effect.sync(() => {
          broken.set(name, `no such run ${name}`)
          return name
        }),
      ),
    }
  }),
)
