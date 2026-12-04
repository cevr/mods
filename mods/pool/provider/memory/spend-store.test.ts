import { Effect, Option } from "effect"
import { type SpendProbe, spendStoreLaws } from "../laws.ts"
import * as MemorySpends from "./spend-store.ts"

const probe = (): SpendProbe => {
  const memory = MemorySpends.empty()
  return {
    layer: MemorySpends.layer(memory),
    spoil: Effect.sync(() => void (memory.broken = Option.some("spoiled"))),
    mend: Effect.sync(() => void (memory.broken = Option.none())),
  }
}

spendStoreLaws("memory SpendStore", probe)
