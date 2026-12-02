// The plugin at its seam: the two tools' receipt (manual, the launcher command,
// seven days), the options it takes or refuses, a storage write that dies, and
// the one review a series admits at a time.
import { expect } from "bun:test"
import { Effect, Exit } from "effect"
import { SUBAGENT_MESSAGE } from "@dotfiles/opencode-leaf/model"
import { LAUNCH_RESULT_MS } from "@dotfiles/opencode-leaf/review"
import * as Seed from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { letters, machine, plugin, reviewIdOf, script, SYNC_MS, WORK } from "./drive.ts"
import { CHANGES_DESCRIPTION, ID, PLAN, PLAN_DESCRIPTION } from "./server.ts"

const loaded = (options: Record<string, string | number> = {}) =>
  Effect.gen(function* () {
    const m = machine()
    m.files.set("notes.md", "# Plan\n")
    const world = World.make({ seed: 1, script })
    yield* world.load(plugin(m), { directory: WORK, options })
    const session = yield* world.session(WORK, { title: "root" })
    return { m, world, session }
  })

Seed.simulationTest(
  "the receipt: a manual review, opened by the launcher command, for seven days; the words say it is no verdict",
  Effect.gen(function* () {
    const { m, world, session } = yield* loaded({ bun: "/opt/bun", launcher: "/tree/it's here/open.ts" })
    const answer = yield* world.tool(session, PLAN, { path: "notes.md" })
    expect(answer.error).toBe(false)
    const id = yield* Effect.fromOption(reviewIdOf(answer.output))
    expect(m.reviews.get(id)?.staging.expiresAt).toBe(world.now() + LAUNCH_RESULT_MS)
    expect(answer.output).toContain(`Leaf review ${id} (plan, round 1) is recorded. This is an acknowledgment, not a verdict.`)
    // The command names the review and the generation staged for it: a later staging has a command of its own.
    expect(answer.output).toContain(`run this in a terminal on this host: /opt/bun '/tree/it'\\''s here/open.ts' ${id} ${m.reviews.get(id)?.staging.generation}\n`)
    expect(m.reviews.get(id)?.staging.generation).toMatch(/^g[0-9a-f]{40}$/)
    // The line the kernel tells a subagent's cell that names the tool: only a root session asks; hand it to the orchestrator.
    for (const words of ["never wait or poll", `\n\nWithheld: ${SUBAGENT_MESSAGE}`]) {
      expect(PLAN_DESCRIPTION).toContain(words)
      expect(CHANGES_DESCRIPTION).toContain(words)
    }
  }),
)

Seed.simulationTest(
  "a malformed option stops the plugin",
  Effect.gen(function* () {
    for (const options of [{ intervalMs: 0 }, { intervalMs: "soon" }]) expect(Exit.isFailure(yield* Effect.exit(loaded(options)))).toBe(true)
  }),
)

Seed.simulationTest(
  "a storage write that dies refuses the request, and nothing is staged or delivered for it",
  Effect.gen(function* () {
    const { m, world, session } = yield* loaded()
    world.faults.failWrites(ID, 1)
    const answer = yield* world.tool(session, PLAN, { path: "notes.md" })
    expect(answer.error).toBe(true)
    expect(m.reviews.size).toBe(0)
    yield* world.advance(SYNC_MS)
    expect(letters(world, session)).toEqual([])
    const again = yield* world.tool(session, PLAN, { path: "notes.md" })
    expect(again.error).toBe(false)
    expect(reviewIdOf(again.output)._tag).toBe("Some")
  }),
)
