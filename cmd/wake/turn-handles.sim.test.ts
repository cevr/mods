// The handles of one turn are one batch, on the simulated host (owner, 2026-12-20: "notified only once all those
// handles are settled"). A turn's cells leave ten calls running (as ten store writes did, each 15 s to 2 min 40 s);
// however their ends fall, the session is woken once, after the last, by one letter naming all ten. A batch whose last
// call never ends is told once at the cap after its turn ended, naming the results and the call still running.
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import * as Handles from "@dotfiles/opencode-wake/handle"
import * as Plugins from "../../sim/plugins.ts"
import { simulationBudget } from "../../sim/budget.ts"
import { simulationTest } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const WORK = "/scratch/project"
const SECOND = 1_000

const loaded = (world: World.World) => world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
const letters = (world: World.World, session: string) =>
  world.messages(session).filter((message): message is Extract<World.Message, { readonly type: "synthetic" }> => message.type === "synthetic" && message.metadata["source"] === "handles")
const turns = (world: World.World, session: string) => world.asked().filter((request) => request.sessionID === session && request.kind === "primary").length
const rpc = (world: World.World, method: string, input: Parameters<World.World["rpc"]>[2]) => world.rpc(Handles.HANDLES, method, input)
const idle = (world: World.World, session: string) => world.until(() => world.sessions.get(session)?.running !== true, 60 * SECOND, 100)

/** A turn whose cells leave `ids` running, to its end. */
const turnLeaving = (world: World.World, session: string, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* world.prompt(session, "Write the ten records.")
    expect(world.sessions.get(session)?.running).toBe(true)
    for (const id of ids) yield* rpc(world, "open", { id, sessionID: session, kind: "call", tool: "commitments" })
    yield* idle(world, session)
  })

describe("one turn's handles, one wake", () => {
  for (const seed of [11, 12, 13])
    simulationTest(
      `ten calls of one turn ending 15 s to 2 min 40 s after it, in any order (seed ${seed}): one letter naming all ten, one turn`,
      Effect.gen(function* () {
        const world = World.make({ seed, script: () => World.say("Done.") })
        yield* loaded(world)
        const session = yield* world.session(WORK)
        const ids = Array.from({ length: 10 }, (_, index) => `h_${index + 1}`)
        yield* turnLeaving(world, session, ids)
        const before = turns(world, session)
        // Each call's end, 15 s to 160 s after the turn, from the seed.
        let state = seed
        const ends = ids
          .map((id) => {
            state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
            return { id, at: 15 * SECOND + (state % (145 * SECOND)), failed: state % 4 === 0 }
          })
          .sort((a, b) => a.at - b.at)
        let now = 0
        for (const end of ends) {
          yield* world.advance(end.at - now)
          now = end.at
          yield* rpc(world, "settle", { id: end.id, outcome: ["succeeded", "failed"][Number(end.failed)] ?? "succeeded", value: `wrote ${end.id}` })
          if (end !== ends.at(-1)) expect(letters(world, session)).toEqual([])
        }
        yield* world.advance(5 * SECOND)
        yield* idle(world, session)
        yield* world.advance(30 * 60 * SECOND)
        expect(letters(world, session)).toHaveLength(1)
        expect(turns(world, session)).toBe(before + 1)
        const text = letters(world, session)[0]?.text ?? ""
        const failed = ends.filter((end) => end.failed).length
        expect(text.split("\n")[0]).toBe(`10 handles settled: ${10 - failed} succeeded, ${failed} failed. Read each with \`await tools.handles.get(id)\`.`)
        for (const id of ids) expect(text).toMatch(new RegExp(`\\b${id}\\b`))
      }),
      simulationBudget(60_000),
    )

  simulationTest(
    "four calls of one turn, one never ending: one letter at the cap naming the three results and the one still running, and no other in three hours",
    Effect.gen(function* () {
      const world = World.make({ seed: 21, script: () => World.say("Noted.") })
      yield* loaded(world)
      const session = yield* world.session(WORK)
      yield* turnLeaving(world, session, ["h_1", "h_2", "h_3", "h_4"])
      const before = turns(world, session)
      for (const id of ["h_1", "h_2", "h_3"]) {
        yield* world.advance(20 * SECOND)
        yield* rpc(world, "settle", { id, outcome: "succeeded", value: `wrote ${id}` })
      }
      yield* world.advance(Handles.CAP_MS - 60 * SECOND - 5 * SECOND)
      expect(letters(world, session)).toEqual([])
      yield* world.advance(10 * SECOND)
      yield* idle(world, session)
      expect(letters(world, session)).toHaveLength(1)
      expect(turns(world, session)).toBe(before + 1)
      const text = letters(world, session)[0]?.text ?? ""
      expect(text.split("\n")[0]).toBe("3 handles settled: 3 succeeded, 0 failed; 1 still running after 10 min. Read each with `await tools.handles.get(id)`.")
      for (const id of ["h_1", "h_2", "h_3"]) expect(text).toContain(`- ${id} call commitments`)
      expect(text).toContain("- h_4 call commitments: still running after 10 min")
      expect(yield* rpc(world, "get", { sessionID: session, id: "h_4" })).toEqual({ state: "open", kind: "call" })
      // Three hours on, still running: no other handles wake.
      yield* world.advance(3 * 60 * 60 * SECOND)
      yield* idle(world, session)
      expect(letters(world, session)).toHaveLength(1)
      expect(turns(world, session)).toBe(before + 1)
    }),
    simulationBudget(60_000),
  )
})
