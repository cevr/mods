import { Effect, Option } from "effect"
import { usageStoreLaws } from "../laws.ts"
import * as MemoryUsage from "./usage-store.ts"

usageStoreLaws("memory UsageStore", () => {
  const memory = MemoryUsage.empty()
  return {
    layer: MemoryUsage.layer(memory),
    spoil: Effect.sync(() => void (memory.broken = Option.some("spoiled"))),
    mend: Effect.sync(() => void (memory.broken = Option.none())),
  }
})
