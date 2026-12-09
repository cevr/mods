// The engines a session's kernel can run on: Bun (the default, worker/program.ts
// over frame.ts) or Luau (a worker that speaks the line-JSON protocol,
// line-json.ts, started from the plugin's `worker` command). The model never
// knows which: both are a `Workers` service (service.ts).
import { Effect, Layer, Schema } from "effect"
import type { SnapshotBinding } from "./frame.ts"
import { Workers } from "./service.ts"

export const Engine = Schema.Literals(["bun", "luau"])
export type Engine = typeof Engine.Type

/**
 * A stored binding whose value no worker of this engine gets back: its name alone. It is what another engine's
 * entry loads with (opencode/snapshots.ts), and what an engine without snapshots (Luau) stores.
 */
const Unrestorable = Schema.Struct({ unrestorable: Schema.String })
const isUnrestorable = Schema.is(Unrestorable)

/** The value of a binding that `engine` wrote and no worker restores. */
export const unrestorable = (engine: string) => ({ unrestorable: engine })

const restorable = (binding: SnapshotBinding) => !isUnrestorable(binding.value)

/**
 * The session's workers, with a restore that never hands a worker an unrestorable binding (another engine's,
 * or one stored by name alone): those are left out, so the model's restore (model.ts `lostOf`) names each one lost.
 */
export const guardForeign = <E, R>(workers: Layer.Layer<Workers, E, R>): Layer.Layer<Workers, E, R> =>
  Layer.effect(
    Workers,
    Effect.gen(function* () {
      const inner = yield* Workers
      return Workers.of({
        ...inner,
        restore: (session, bindings) => {
          const kept = bindings.filter(restorable)
          if (kept.length === bindings.length) return inner.restore(session, bindings)
          if (kept.length === 0) return Effect.succeed([])
          return inner.restore(session, kept)
        },
      })
    }),
  ).pipe(Layer.provide(workers))
