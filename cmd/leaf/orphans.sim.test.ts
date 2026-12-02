// The spool holds nothing its records do not: a review's or a series' folder that no record names (the store lost it)
// is removed by the reconciler once `ORPHAN_GRACE_MS` passed since the folder last changed, and reported once; a folder
// younger than that is left be, as a request in flight may own it (the plugin makes a folder only after the record, and
// must finish within `STAGING_MS` of it); a folder a record still names is never removed.
import { Effect } from "effect"
import { ORPHAN_GRACE_MS } from "@dotfiles/opencode-leaf/model"
import * as Seed from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { machine, plugin, reviewIdOf, script, WORK } from "./drive.ts"
import { PLAN } from "./server.ts"

const { seeded } = Seed.simulationRunner("cmd/leaf/orphans.sim.test.ts")

const MINUTE = 60 * 1_000
const REMOVED = "leaf: removed a spool folder no record names"

seeded("a folder no record names goes once its grace passed, reported once; a young one and a recorded one stay", ({ seed, expect }) =>
  Effect.gen(function* () {
    const m = machine()
    m.files.set("notes.md", "# Plan\n")
    m.files.set("other.md", "# Other\n")
    const world = World.make({ seed, script })
    const leaf = plugin(m)
    yield* world.load(leaf, { directory: WORK, options: { intervalMs: MINUTE } })
    const session = yield* world.session(WORK, { title: "root" })
    const submit = (path: string) => world.tool(session, PLAN, { path }).pipe(Effect.flatMap((answer) => Effect.fromOption(reviewIdOf(answer.output))))
    const kept = yield* submit("notes.md")
    const lost = yield* submit("other.md")
    const reports = () =>
      world
        .logs()
        .filter((line) => line.message === REMOVED)
        .map((line) => `${String(line.annotations.kind)} ${String(line.annotations.id)}`)
    const folders = () => ({ reviews: [...m.reviews.keys()].toSorted(), series: [...m.series].toSorted() })

    // The store loses the second review's records, a moment after its folders were made: what a pass then sees is a
    // folder no record names, as it would see one a request in flight made.
    const rows = world.storage.get(leaf.id)
    for (const key of [`review:${lost}`, `series:${lost}`]) rows?.delete(key)

    // Passes run every minute (both reviews are pending), and within the grace none removes it.
    yield* world.advance(ORPHAN_GRACE_MS - MINUTE)
    expect(folders()).toEqual({ reviews: [kept, lost].toSorted(), series: [kept, lost].toSorted() })
    expect(reports()).toEqual([])

    // Past the grace the first pass removes both of its folders, each reported once; the recorded review keeps its own.
    yield* world.advance(2 * MINUTE)
    expect(folders()).toEqual({ reviews: [kept], series: [kept] })
    expect(reports().toSorted()).toEqual([`review ${lost}`, `series ${lost}`])

    // Many passes later: no second report, and the recorded review's folders are still there.
    yield* world.advance(60 * MINUTE)
    expect(reports().length).toBe(2)
    expect(folders()).toEqual({ reviews: [kept], series: [kept] })
  }),
)
