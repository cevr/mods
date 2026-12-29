// A routine call's quiet end (handle.ts H13) starts no turn wherever it comes, and the session's next request reads it
// once: into an idle session, while a turn's last request is out (the host goes on with whatever a turn leaves in its
// inbox), between two requests of a turn, before a restart, and into a subagent whose turn's end is held for its cells.
import { expect } from "bun:test"
import { Effect } from "effect"
import * as Handles from "@dotfiles/opencode-wake/handle"
import * as Plugins from "../../../sim/plugins.ts"
import { simulationTest } from "../../../sim/seed.ts"
import * as World from "../../../sim/world.ts"

const WORK = "/scratch/quiet-end"
const SECOND = 1_000

const booted = Effect.gen(function* () {
  const world = World.make({
    seed: 1,
    // A prompt that says "step" has its first request answered with a call, so its turn makes a second.
    script: (request) => {
      const last = world.messages(request.sessionID).at(-1)
      if (request.kind === "primary" && last?.type === "user" && last.text.includes("step")) return World.call(`call_${last.id}`, "no_such_tool", {})
      return World.say("ok")
    },
  })
  yield* world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
  const rpc = (method: string, input: Parameters<World.World["rpc"]>[2]) => world.rpc(Handles.HANDLES, method, input, WORK)
  const asked = (session: string) => world.asked().filter((request) => request.sessionID === session && request.kind === "primary")
  /** How many requests of the session were made, and how many of its letters name the handle. */
  const seen = (session: string, id: string) => ({
    requests: asked(session).length,
    told: world.messages(session).filter((message) => message.type === "synthetic" && message.metadata["source"] === "handles" && message.text.includes(id)).length,
  })
  const open = (session: string, id: string) => rpc("open", { sessionID: session, id, kind: "call", tool: "continuation", line: 1, lines: 5, call: "tools.slow" })
  const quietEnd = (id: string) => rpc("settle", { id, outcome: "succeeded", routine: true })
  /** Prompts the session, and does `during` as its first request is out. */
  const prompt = (session: string, text: string, during: Effect.Effect<unknown, unknown> = Effect.void) =>
    Effect.gen(function* () {
      const before = asked(session).length
      yield* world.prompt(session, text)
      yield* world.until(() => asked(session).length > before, 60 * SECOND, 1)
      yield* during
      yield* world.advance(30 * SECOND)
    })
  return { world, asked, seen, open, quietEnd, prompt }
})

simulationTest(
  "a quiet end into an idle session starts no turn, across a restart too, and the next turn's first request reads it once",
  Effect.gen(function* () {
    const { world, asked, seen, open, quietEnd, prompt } = yield* booted
    const session = yield* world.session(WORK)
    yield* open(session, "cont_idle")
    yield* quietEnd("cont_idle")
    yield* world.advance(2 * Handles.CAP_MS)
    expect(seen(session, "cont_idle")).toEqual({ requests: 0, told: 0 })
    yield* world.down
    yield* world.up
    yield* world.advance(30 * SECOND)
    expect(seen(session, "cont_idle")).toEqual({ requests: 0, told: 0 })
    yield* prompt(session, "go")
    expect(asked(session)[0]?.text).toContain("cont_idle")
    yield* prompt(session, "again")
    expect(seen(session, "cont_idle")).toEqual({ requests: 2, told: 1 })
  }),
)

simulationTest(
  "a quiet end while the turn's last request is out starts no turn more, and the next turn reads it once",
  Effect.gen(function* () {
    const { world, seen, open, quietEnd, prompt } = yield* booted
    const session = yield* world.session(WORK)
    yield* open(session, "cont_last")
    yield* prompt(session, "go", quietEnd("cont_last"))
    expect(seen(session, "cont_last")).toEqual({ requests: 1, told: 0 })
    yield* prompt(session, "again")
    expect(seen(session, "cont_last")).toEqual({ requests: 2, told: 1 })
  }),
)

simulationTest(
  "a quiet end between two requests of a turn is read by the second",
  Effect.gen(function* () {
    const { world, asked, seen, open, quietEnd, prompt } = yield* booted
    const session = yield* world.session(WORK)
    yield* open(session, "cont_step")
    yield* prompt(session, "step", quietEnd("cont_step"))
    expect(seen(session, "cont_step")).toEqual({ requests: 2, told: 1 })
    expect(asked(session)[1]?.text).toContain("cont_step")
  }),
)

simulationTest(
  "a quiet end of one of two cells a subagent's held end waits for starts no turn in it; the other's lets the end go, with one report",
  Effect.gen(function* () {
    const { world, seen, open, quietEnd, prompt } = yield* booted
    const root = yield* world.session(WORK)
    const child = yield* world.session(WORK, { parentID: root, title: "held", agent: "worker" })
    const reports = () => world.messages(root).filter((message) => message.type === "synthetic" && message.metadata["source"] === "subagent").length
    yield* open(child, "cont_one")
    yield* open(child, "cont_two")
    yield* prompt(child, "go")
    expect(world.sessions.get(child)?.running).toBe(true)
    yield* quietEnd("cont_one")
    yield* world.advance(30 * SECOND)
    expect({ ...seen(child, "cont_one"), held: world.sessions.get(child)?.running, reports: reports() }).toEqual({ requests: 1, told: 0, held: true, reports: 0 })
    yield* quietEnd("cont_two")
    yield* world.advance(30 * SECOND)
    expect({ ...seen(child, "cont_two"), held: world.sessions.get(child)?.running, reports: reports() }).toEqual({ requests: 1, told: 0, held: false, reports: 1 })
  }),
)
