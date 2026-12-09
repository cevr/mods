import { Effect } from "effect"
import { okraLaws } from "../laws.ts"
import { layer, seed, world } from "./okra.ts"

// Any age keeps the laws; okra's own is the process test's.
const PRUNE_DAYS = 30

okraLaws(
  "the memory store",
  Effect.sync(() => {
    const w = world(PRUNE_DAYS)
    return {
      layer: layer(w),
      specs: ["fix/one", "fix/two"] as const,
      pruneDays: w.pruneDays,
      exists: (path: string) => Effect.sync(() => [...w.entries.values()].some((held) => held.cached.path === path)),
      seed: (spec: string, at: number) => Effect.sync(() => seed(w, spec, at)),
    }
  }),
)
