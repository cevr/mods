import { Effect, Option } from "effect"
import { type StoreProbe, usageRetentionLaws, usageStoreLaws } from "../laws.ts"
import * as MemoryUsage from "./usage-store.ts"

const probe = (): StoreProbe => {
  const memory = MemoryUsage.empty()
  return {
    layer: MemoryUsage.layer(memory),
    spoil: Effect.sync(() => void (memory.broken = Option.some("spoiled"))),
    mend: Effect.sync(() => void (memory.broken = Option.none())),
  }
}

usageStoreLaws("memory UsageStore", probe)
usageRetentionLaws("memory UsageStore", probe)
