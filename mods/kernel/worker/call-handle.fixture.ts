// A scripted `tools.handles` for call-handle.test.ts: each call answers the next reading, and what it was asked is kept.
import { Effect } from "effect"
import type { Json } from "../frame.ts"
import type { CallHandles } from "./call-handle.ts"

/** A `tools.handles` that answers each call with the next of `readings` (an open one when none is left), and keeps what it was asked. */
export const scripted = (...readings: ReadonlyArray<Json>) => {
  const asked: Array<readonly [string, Json]> = []
  const left = [...readings]
  const handles: CallHandles = (action, input) => {
    asked.push([action, input])
    const reading: Json = left.shift() || { state: "open" }
    return Effect.runPromise(Effect.succeed(reading))
  }
  return { handles, asked }
}

/** `value` through a promise: what an await of it gives. */
export const awaited = <A>(value: A): Promise<A> => Effect.runPromise(Effect.succeed(value))
