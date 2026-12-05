// The memory ledger the simulated tests use keeps the RunDocs laws (laws.ts) the ledger's adapter keeps.
import { Effect, Option } from "effect"
import { runDocsLaws } from "../laws.ts"
import * as MemoryRunDocs from "./run-docs.ts"

runDocsLaws(
  "the memory RunDocs",
  Effect.sync(() => {
    // Its own clock: `later` moves it on two seconds.
    let now = Date.parse("2026-12-05T10:00:00Z")
    const down = MemoryRunDocs.empty()
    down.down = Option.some("the memory ledger is down")
    return {
      layer: MemoryRunDocs.layer(MemoryRunDocs.empty(), Effect.sync(() => now)),
      down: MemoryRunDocs.layer(down),
      later: Effect.sync(() => void (now += 2000)),
    }
  }),
)
