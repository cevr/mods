// @reads all
// @reads-reason subprocess reads at mods/prime/tui/one-child-event.test.ts: one-child-event.count.ts and what it mounts
// The law of one child's event: one text token in one live child re-runs that child's computations and a constant number
// of others, and walks no list as long as the family, whether 100 or 3,000 children ended before it; and what the
// stores hold after 10,000 tokens is what they held after 100. Counted, never timed (one-child-event.count.ts), each
// case in a process of its own: Bun's tests resolve Solid's server build, which never re-runs a computation.
import { describe, expect } from "bun:test"
import { Effect, Path, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { LIVE } from "./one-child-event.fixture.ts"

const Event = Schema.Struct({ runs: Schema.Number, longest: Schema.Number, sessions: Schema.Array(Schema.String) })
const Token = Schema.Struct({ ...Event.fields, line: Schema.Array(Schema.String), busy: Schema.Number, others: Schema.Number })
const Held = Schema.Struct({ computations: Schema.Number, entries: Schema.Number, listeners: Schema.Number })

/** One case of one-child-event.count.ts over a family of `ended` finished children and `LIVE` running ones. */
const counted = Effect.fn("OneChildEvent.counted")(function* <A, I>(name: string, ended: number, says: Schema.Codec<A, I>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const path = yield* Path.Path
  const script = yield* path.fromFileUrl(new URL("one-child-event.count.ts", import.meta.url))
  const out = yield* spawner.string(
    ChildProcess.make("bun", ["--conditions=browser", "--conditions=development", script, name, String(ended)], { stdin: "ignore", stderr: "inherit", forceKillAfter: "5 seconds" }),
  )
  return yield* Schema.decodeEffect(Schema.fromJsonString(says))(out)
})

describe("one event of one live child", () => {
  for (const rows of ["host", "owner"])
    platformTest(`a token re-runs that child's computations and as many others at 100 as at 3,000 ended, over the ${rows}'s rows`, Effect.gen(function* () {
      const few = yield* counted(`${rows}-token`, 100, Token)
      const many = yield* counted(`${rows}-token`, 3_000, Token)
      expect(many).toMatchObject({ sessions: ["live_7"], line: ["live_7: Work more"], busy: LIVE, others: LIVE })
      // The same work at both sizes, and no list walked longer than the live children's.
      expect(many).toEqual(few)
      expect(many.runs).toBeGreaterThan(0)
      expect(many.runs).toBeLessThanOrEqual(12)
      expect(many.longest).toBeLessThanOrEqual(LIVE + 1)
    }), hangGuard("process-fixture"))
  platformTest("a shell of one child starting and ending reads that child alone, at 3,000 ended", Effect.gen(function* () {
    const { starts, ends } = yield* counted("shell", 3_000, Schema.Struct({ starts: Event, ends: Event }))
    for (const did of [starts, ends]) {
      expect(did.sessions).toEqual(["live_7"])
      expect(did.longest).toBeLessThanOrEqual(LIVE + 1)
    }
  }), hangGuard("process-fixture"))
  platformTest("the owner's newer answer for one child reads that child alone, at 3,000 ended", Effect.gen(function* () {
    const did = yield* counted("answer", 3_000, Event)
    expect(did.sessions).toEqual(["live_7"])
    expect(did.longest).toBeLessThanOrEqual(LIVE + 1)
  }), hangGuard("process-fixture"))
  for (const rows of ["host", "owner"])
    platformTest(`the stores hold after 10,000 tokens what they held after 100, over the ${rows}'s rows`, Effect.gen(function* () {
      const { young, old, closed } = yield* counted(`${rows}-age`, 3_000, Schema.Struct({ young: Held, old: Held, closed: Schema.Number }))
      expect(young.computations).toBeGreaterThan(0)
      expect(young.listeners).toBe(Number(rows === "owner"))
      expect(old).toEqual(young)
      expect(closed).toBe(0)
    }), hangGuard("installer"))
})
