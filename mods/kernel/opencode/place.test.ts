// A placed (boxed) session's worker place, as the kernel asks the box plugin (place.ts): a placer that is not there
// for a moment (the home is starting, or closing) is asked again; the cell waits for it instead of failing "the box
// plugin did not say where", and only a placer that stays away past the bound fails it so, by name.
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Data, Effect, Option } from "effect"
import { type Host, place, UNPLACED } from "./place.ts"
import { KernelSessionId } from "../session.ts"

const SESSION = KernelSessionId.make("ses_2f8a7c1e3ffeX9qLmZt0aBcDeF")

class Unavailable extends Data.TaggedError("rpc.unavailable")<{ readonly message: string }> {}

/** A host whose placer is unavailable for its first `missing` asks, then answers argv. */
const hostOf = (missing: number) => {
  const asked = { count: 0 }
  const host: Host = {
    ask: () =>
      Effect.suspend(() => {
        asked.count += 1
        if (asked.count <= missing) return Effect.fail(new Unavailable({ message: "RPC is unavailable: worker-place" }))
        return Effect.succeed({ argv: ["ssh", "box"] })
      }),
    marked: () => Effect.succeed(true),
  }
  return { host, asked }
}

describe("a placed session's worker place", () => {
  it.live("a placer away for a moment is asked again: the cell runs in its box, never refused \"did not say where\"", () =>
    Effect.gen(function* () {
      const { host, asked } = hostOf(2)
      const placed = yield* place(host, { pause: "10 millis", tries: 5 })(SESSION, "program")
      expect(Option.map(placed, (found) => found.argv)).toEqual(Option.some(["ssh", "box"]))
      expect(asked.count).toBe(3)
    }),
  )

  it.live("a placer that stays away past the bound fails the cell by name", () =>
    Effect.gen(function* () {
      const { host } = hostOf(100)
      const failed = yield* Effect.flip(place(host, { pause: "1 millis", tries: 3 })(SESSION, "program"))
      expect(failed.message).toBe(UNPLACED)
    }),
  )
})
