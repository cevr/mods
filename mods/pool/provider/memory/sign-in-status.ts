// The host's sign-in status in memory: which logins it shows as needing a
// sign-in, by integration, and how often its status was written.
import { Effect, Layer, Option } from "effect"
import type { AccountId } from "../domain.ts"
import { SignInStatus } from "../service.ts"

export interface Memory {
  readonly shown: Map<string, ReadonlyArray<AccountId>>
  writes: number
}

export const empty = (): Memory => ({ shown: new Map(), writes: 0 })

export const layer = (memory: Memory) =>
  Layer.succeed(SignInStatus, SignInStatus.of({
    show: (integrationID, needing) =>
      Effect.sync(() => {
        const before = Option.getOrElse(Option.fromUndefinedOr(memory.shown.get(integrationID)), (): ReadonlyArray<AccountId> => [])
        const next = [...new Set(needing)].sort()
        if (before.join("\u0000") === next.join("\u0000")) return
        memory.shown.set(integrationID, next)
        memory.writes += 1
      }),
  }))
