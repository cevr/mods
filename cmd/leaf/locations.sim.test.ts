// One server, two locations: OpenCode loads the plugin once for each location it serves, and both loads share the
// plugin's storage (per plugin id) and the host's one spool. Law: a verdict reaches the asking session exactly once,
// not once per location; and a folder no record names is removed once and reported once, whichever location's pass
// gets to it.
import { Effect } from "effect"
import { ORPHAN_GRACE_MS } from "@dotfiles/opencode-leaf/model"
import * as Seed from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { leafWrites, letters, machine, plugin, resultJson, reviewIdOf, script, SYNC_MS, WORK } from "./drive.ts"
import { PLAN } from "./server.ts"

const { seeded } = Seed.simulationRunner("cmd/leaf/locations.sim.test.ts")

const MINUTE = 60 * 1_000
const OTHER = "/scratch/other"
const REMOVED = "leaf: removed a spool folder no record names"

seeded("with two locations loading the plugin, a verdict is delivered once and an orphan is removed and reported once", ({ seed, expect }) =>
  Effect.gen(function* () {
    const m = machine()
    m.files.set("notes.md", "# Plan\n")
    m.files.set("other.md", "# Other\n")
    const world = World.make({ seed, script })
    const leaf = plugin(m)
    // Both locations' passes run every minute, on the one spool and the one storage.
    yield* world.load(leaf, { directory: WORK, options: { intervalMs: MINUTE } })
    yield* world.load(leaf, { directory: OTHER, options: { intervalMs: MINUTE } })
    const session = yield* world.session(WORK, { title: "root" })
    const submit = (path: string) => world.tool(session, PLAN, { path }).pipe(Effect.flatMap((answer) => Effect.fromOption(reviewIdOf(answer.output))))

    const answered = yield* submit("notes.md")
    yield* leafWrites(m, answered, resultJson("approve"))
    yield* world.advance(SYNC_MS)
    yield* world.advance(10 * MINUTE)
    expect(letters(world, session).length).toBe(1)

    // The store loses a second review's records: its folders are orphans to both locations' passes.
    const lost = yield* submit("other.md")
    const rows = world.storage.get(leaf.id)
    for (const key of [`review:${lost}`, `series:${lost}`]) rows?.delete(key)
    yield* world.advance(ORPHAN_GRACE_MS + 30 * MINUTE)
    const reports = world
      .logs()
      .filter((line) => line.message === REMOVED)
      .map((line) => `${String(line.annotations.kind)} ${String(line.annotations.id)}`)
    expect(reports.toSorted()).toEqual([`review ${lost}`, `series ${lost}`])
    expect(m.reviews.has(lost) || m.series.has(lost)).toBe(false)
    expect(letters(world, session).length).toBe(1)
  }),
)
