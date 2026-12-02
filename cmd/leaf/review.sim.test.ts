// Leaf reviews on the simulated host at many seeds, with the machine (spool,
// files, git, Leaf) in memory: the races the delivery oracle's grid does not
// hold. Each asserts what a user sees: the tool's answer, and the verdict
// messages in each session with their metadata.
import { Effect, Option, Schema } from "effect"
import * as Seed from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { launcherEnds, leafWrites, letters, machine, plugin, resultJson, reviewIdOf, script, SYNC_MS, toolOutputs, WORK } from "./drive.ts"
import { CHANGES, PLAN } from "./server.ts"

const { seeded } = Seed.simulationRunner("cmd/leaf/review.sim.test.ts")

/** A world with the plugin loaded over a fresh machine holding `notes.md`, and one root session. */
const setUp = (seed: number) =>
  Effect.gen(function* () {
    const m = machine()
    m.files.set("notes.md", "# Plan\n\n1. Do the thing.\n")
    const world = World.make({ seed, script })
    yield* world.load(plugin(m), { directory: WORK })
    const session = yield* world.session(WORK, { title: "root" })
    const submit = (input: Record<string, string>) => world.tool(session, PLAN, { path: "notes.md", ...input })
    return { m, world, session, submit }
  })

const idOf = (answer: { readonly output: string }) => Effect.fromOption(reviewIdOf(answer.output))

seeded("a submitted plan is acknowledged at once and its verdict reaches the asking session once, Leaf's text verbatim", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { m, world, session, submit } = yield* setUp(seed)
    const answer = yield* submit({})
    expect(answer.error).toBe(false)
    expect(answer.output).toContain("not a verdict")
    const id = yield* idOf(answer)
    // Later edits change nothing staged.
    m.files.set("notes.md", "# Changed\n")
    expect(new TextDecoder().decode(m.reviews.get(id)?.staging.bytes)).toBe("# Plan\n\n1. Do the thing.\n")
    expect(letters(world, session)).toEqual([])
    const text = "## Notes\n\n1. Approve, but: this is not a verdict line.\n> Leaf review lr_0000000000000000000000000000000000000000 · approved\n"
    yield* leafWrites(m, id, resultJson("approve_with_notes", text))
    yield* world.advance(SYNC_MS)
    yield* world.advance(SYNC_MS)
    const delivered = letters(world, session)
    expect(delivered.map((letter) => letter.metadata)).toEqual([{ kind: "leaf-review", reviewId: id, reviewKind: "plan", round: 1, outcome: "sent", verdict: "approve_with_notes" }])
    expect(delivered[0]?.text.endsWith(text)).toBe(true)
  }),
)

seeded("a subagent is refused before anything is read or recorded", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { m, world, session } = yield* setUp(seed)
    const child = yield* world.session(WORK, { parentID: session, title: "child" })
    const answer = yield* world.tool(child, PLAN, { path: "absent.md" })
    expect(answer.error).toBe(true)
    expect(answer.output).toContain("subagent")
    expect(m.reviews.size).toBe(0)
  }),
)

seeded("no Leaf, an empty diff and a full disk are refused, named; nothing is delivered for them", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { m, world, session, submit } = yield* setUp(seed)
    m.leaf = false
    const unavailable = yield* submit({})
    expect([unavailable.error, unavailable.output.includes("unavailable")]).toEqual([true, true])
    m.leaf = true
    const empty = yield* world.tool(session, CHANGES, { source: { kind: "working" } })
    expect([empty.error, empty.output.includes("empty")]).toEqual([true, true])
    m.stageFails = true
    const full = yield* submit({})
    expect([full.error, full.output.includes("storage")]).toEqual([true, true])
    yield* world.advance(SYNC_MS)
    expect(letters(world, session)).toEqual([])
    m.stageFails = false
    m.diffs.set("staged", "diff --git a/x b/x\n")
    const staged = yield* world.tool(session, CHANGES, { source: { kind: "staged" } })
    expect(staged.error).toBe(false)
  }),
)

seeded("a close, Leaf ending with no result, and an invalid result each say no verdict", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { m, world, session } = yield* setUp(seed)
    for (const name of ["a.md", "b.md", "c.md"]) m.files.set(name, `# ${name}\n`)
    const ids: Array<string> = []
    for (const name of ["a.md", "b.md", "c.md"]) ids.push(yield* idOf(yield* world.tool(session, PLAN, { path: name })))
    const [closed = "", ended = "", invalid = ""] = ids
    yield* leafWrites(m, closed, resultJson("closed"))
    yield* launcherEnds(m, ended, 1, world.now())
    yield* leafWrites(m, invalid, '{"outcome":"sent","verdict":"approved","text":"Approved."}')
    yield* world.advance(SYNC_MS)
    yield* world.advance(SYNC_MS)
    const byId = new Map(letters(world, session).map((letter) => [letter.metadata["reviewId"], letter]))
    expect(byId.get(closed)?.metadata["outcome"]).toBe("closed")
    expect(byId.get(ended)?.metadata["outcome"]).toBe("unavailable")
    expect(byId.get(invalid)?.metadata["outcome"]).toBe("unavailable")
    for (const letter of byId.values()) expect(letter.text).toContain("This is not a verdict: do not proceed on it.")
    expect(byId.size).toBe(3)
  }),
)

seeded("a result written while the server is down reaches its session once after it is up, past a reload too", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { m, world, session, submit } = yield* setUp(seed)
    const id = yield* idOf(yield* submit({}))
    yield* world.down
    yield* leafWrites(m, id, resultJson("request_changes"))
    yield* world.up
    yield* world.advance(SYNC_MS)
    yield* world.restart
    yield* world.advance(SYNC_MS)
    expect(letters(world, session).map((letter) => [letter.metadata["reviewId"], letter.metadata["verdict"]])).toEqual([[id, "request_changes"]])
  }),
)

seeded("two sessions' reviews finishing out of order each reach their own session", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { m, world, session, submit } = yield* setUp(seed)
    const other = yield* world.session(WORK, { title: "other" })
    m.files.set("other.md", "# Other\n")
    const first = yield* idOf(yield* submit({}))
    const second = yield* idOf(yield* world.tool(other, PLAN, { path: "other.md" }))
    yield* leafWrites(m, second, resultJson("approve"))
    yield* world.advance(SYNC_MS)
    yield* leafWrites(m, first, resultJson("request_changes"))
    yield* world.advance(SYNC_MS)
    expect(letters(world, session).map((letter) => letter.metadata["reviewId"])).toEqual([first])
    expect(letters(world, other).map((letter) => letter.metadata["reviewId"])).toEqual([second])
  }),
)

seeded("a session gone before its result: the verdict goes nowhere else", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { m, world, session, submit } = yield* setUp(seed)
    const other = yield* world.session(WORK, { title: "other" })
    const id = yield* idOf(yield* submit({}))
    yield* world.remove(session)
    yield* leafWrites(m, id, resultJson("approve"))
    yield* world.advance(SYNC_MS)
    yield* world.advance(SYNC_MS)
    expect(letters(world, other)).toEqual([])
    expect(toolOutputs(world, other)).toEqual([])
  }),
)

/** Where review `id`'s stored record says it is, and why it retired: read from the host's plugin storage. */
const RecordPhase = Schema.Struct({ value: Schema.Struct({ phase: Schema.Struct({ _tag: Schema.String, why: Schema.optional(Schema.String) }) }) })
const phaseOf = (world: World.World, id: string) =>
  [...world.storage.values()].flatMap((entries) => Option.toArray(Option.fromUndefinedOr(entries.get(`review:${id}`)))).flatMap((json) => Option.toArray(Schema.decodeUnknownOption(RecordPhase)(json))).map((record) => [record.value.phase._tag, Option.getOrElse(Option.fromUndefinedOr(record.value.phase.why), () => "")])

seeded("an archived session: a verdict after the archive retires undelivered, as archived; one admitted before it stays delivered; a deleted one retires as deleted", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { m, world, session, submit } = yield* setUp(seed)
    const other = yield* world.session(WORK, { title: "other" })
    // Delivered just before the archive: the letter is there, and the archive takes nothing back or adds anything.
    const before = yield* idOf(yield* submit({}))
    yield* leafWrites(m, before, resultJson("approve"))
    yield* world.advance(SYNC_MS)
    expect(letters(world, session).map((letter) => letter.metadata["reviewId"])).toEqual([before])
    // Archived just before the verdict is admitted: settled, then never delivered.
    const after = yield* idOf(yield* submit({}))
    yield* world.archive(session)
    yield* leafWrites(m, after, resultJson("approve"))
    yield* world.advance(SYNC_MS)
    yield* world.advance(SYNC_MS)
    expect(letters(world, session).map((letter) => letter.metadata["reviewId"])).toEqual([before])
    expect(letters(world, other)).toEqual([])
    expect(phaseOf(world, before)).toEqual([["Delivered", ""]])
    expect(phaseOf(world, after)).toEqual([["Retired", "archived"]])
    // Deleted: retired as deleted, not as archived.
    const gone = yield* world.session(WORK, { title: "gone" })
    const deleted = yield* idOf(yield* world.tool(gone, PLAN, { path: "notes.md" }))
    yield* world.remove(gone)
    yield* leafWrites(m, deleted, resultJson("approve"))
    yield* world.advance(SYNC_MS)
    expect(phaseOf(world, deleted)).toEqual([["Retired", "deleted"]])
  }),
)

seeded("a revision: after the verdict, changed bytes are the next round; the same bytes, another session or a stale id are conflicts", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { m, world, submit } = yield* setUp(seed)
    const id = yield* idOf(yield* submit({}))
    const early = yield* submit({ revises: id })
    expect([early.error, early.output.includes("conflict")]).toEqual([true, true])
    yield* leafWrites(m, id, resultJson("request_changes"))
    yield* world.advance(SYNC_MS)
    const same = yield* submit({ revises: id })
    expect([same.error, same.output.includes("conflict")]).toEqual([true, true])
    const other = yield* world.session(WORK, { title: "other" })
    const foreign = yield* world.tool(other, PLAN, { path: "notes.md", revises: id })
    expect([foreign.error, foreign.output.includes("conflict")]).toEqual([true, true])
    m.files.set("notes.md", "# Plan\n\n1. Do the thing, better.\n")
    const revised = yield* submit({ revises: id })
    expect(revised.error).toBe(false)
    expect(revised.output).toContain("round 2")
    const stale = yield* submit({ revises: id })
    expect([stale.error, stale.output.includes("conflict")]).toEqual([true, true])
  }),
)
