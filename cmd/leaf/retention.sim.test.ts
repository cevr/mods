// Retention on the test clock: what the plugin keeps stays bounded. An earlier
// round goes a week after its verdict was admitted; the newest round of a
// series stays revisable for thirty days, then goes with the series' head and
// files; a review still owed something is never pruned; a prune that crashed
// halfway is finished by the next pass, after a restart too.
import { Effect, Option, Schema } from "effect"
import * as Seed from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { RETAIN_MS, SERIES_RETAIN_MS } from "@dotfiles/opencode-leaf/model"
import { leafWrites, letters, machine, plugin, resultJson, reviewIdOf, script, WORK } from "./drive.ts"
import { PLAN } from "./server.ts"

const { seeded } = Seed.simulationRunner("cmd/leaf/retention.sim.test.ts")

const HOUR = 60 * 60 * 1_000
const DAY = 24 * HOUR
/** A series head kept closed: its tombstone. */
const ClosedHead = Schema.Struct({ value: Schema.Struct({ closed: Schema.Literal(true) }) })
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

seeded("an earlier round is pruned after a week, the newest after thirty days with its series; pending work never; a crashed prune finishes", ({ seed, expect }) =>
  Effect.gen(function* () {
    const m = machine()
    m.files.set("notes.md", "# Plan\n")
    const world = World.make({ seed, script })
    const leaf = plugin(m)
    yield* world.load(leaf, { directory: WORK, options: { intervalMs: HOUR } })
    const session = yield* world.session(WORK, { title: "root" })
    const submit = (input: Record<string, string>) => world.tool(session, PLAN, { path: "notes.md", ...input }).pipe(Effect.flatMap((answer) => Effect.fromOption(reviewIdOf(answer.output))))
    const keys = () => [...(world.storage.get(leaf.id)?.keys() ?? [])].filter((key) => key.startsWith("review:") || key.startsWith("series:")).toSorted()

    // Round 1 answered with changes requested; round 2 revises it; a third review is still pending.
    const first = yield* submit({})
    yield* leafWrites(m, first, resultJson("request_changes"))
    yield* world.advance(HOUR)
    m.files.set("notes.md", "# Plan, revised\n")
    const second = yield* submit({ revises: first })
    yield* leafWrites(m, second, resultJson("approve"))
    m.files.set("other.md", "# Other\n")
    const pending = yield* world.tool(session, PLAN, { path: "other.md" }).pipe(Effect.flatMap((answer) => Effect.fromOption(reviewIdOf(answer.output))))
    yield* world.advance(HOUR)
    expect(keys()).toEqual([`review:${first}`, `review:${pending}`, `review:${second}`, `series:${first}`, `series:${pending}`].toSorted())

    // A week on: round 1 is gone, files and record; round 2 is kept and still revisable. The first prune of it
    // crashes after nothing is removed (the spool refuses), and a restart comes before the next pass.
    m.discardFails = true
    yield* world.advance(RETAIN_MS)
    expect(keys()).toContain(`review:${first}`)
    m.discardFails = false
    yield* world.restart
    yield* world.advance(HOUR)
    expect([m.reviews.has(first), keys().includes(`review:${first}`)]).toEqual([false, false])
    expect([m.reviews.has(second), keys().includes(`review:${second}`), m.series.has(first)]).toEqual([true, true, true])
    // The pending review, past its expiry, settled as expired and was delivered: it is ended now, not lost.
    expect(keys()).toContain(`review:${pending}`)

    // Thirty days after round 2's end: the series goes, its files with it; storage keeps only each series' head, closed
    // for good (its tombstone: no write can make that key anew and restart its revisions).
    yield* world.advance(SERIES_RETAIN_MS)
    expect(keys()).toEqual([`series:${first}`, `series:${pending}`].toSorted())
    const closed = (series: string) => Option.isSome(Schema.decodeUnknownOption(ClosedHead)(world.storage.get(leaf.id)?.get(`series:${series}`)))
    expect([closed(first), closed(pending)]).toEqual([true, true])
    expect([m.reviews.size, m.series.size]).toEqual([0, 0])
  }),
)

// A call is remembered as long as its record: the same call (its own ids) replays its answer while the record is
// kept, and after the record is pruned it is a new review by definition. The new review starts with no files (the
// prune removes a review's files before its record), so only a new Leaf run can answer it: the old verdict never
// reaches the session again, and never answers the new review.
seeded("a call is remembered while its record is kept: replayed a moment before the prune, a new review unanswered by the old verdict a moment after", ({ seed, expect }) =>
  Effect.gen(function* () {
    const m = machine()
    m.files.set("notes.md", "# Plan\n")
    const world = World.make({ seed, script })
    const leaf = plugin(m)
    yield* world.load(leaf, { directory: WORK, options: { intervalMs: HOUR } })
    const session = yield* world.session(WORK, { title: "root" })
    const CALL = { messageID: "msg_kept", callID: "call_kept" }
    const call = () => world.toolAgain(session, CALL, PLAN, { path: "notes.md" })
    const record = (id: string) => Option.match(Option.fromUndefinedOr(world.storage.get(leaf.id)?.get(`review:${id}`)), { onNone: () => "none", onSome: encode })
    const said = (id: string) => letters(world, session).filter((letter) => letter.text.includes(id)).map((letter) => /· ([a-z ]+)/.exec(letter.text)?.[1]?.trim() ?? "")

    const first = yield* call()
    const id = yield* Effect.fromOption(reviewIdOf(first.output))
    yield* leafWrites(m, id, resultJson("approve"))
    yield* world.advance(HOUR)
    expect(said(id)).toEqual(["approved"])
    const ended = record(id)

    // Thirty days less two hours after the verdict was delivered: the record is kept, so the call replays its answer.
    yield* world.advance(SERIES_RETAIN_MS - 2 * HOUR)
    const before = yield* call()
    expect([before.error, before.output, record(id), m.reviews.has(id)]).toEqual([false, first.output, ended, true])

    // Two hours on, the record is pruned (its files first). The same call now makes a new review under a NEW id (the
    // identity rule: nothing made after the old review was forgotten is ever equal to it), with no result: passes add
    // no letter, and the old verdict answers nothing.
    yield* world.advance(2 * HOUR)
    expect([record(id), m.reviews.has(id)]).toEqual(["none", false])
    const after = yield* call()
    const next = yield* Effect.fromOption(reviewIdOf(after.output))
    expect([after.error, next === id]).toEqual([false, false])
    expect(record(next)).toContain('"Pending"')
    // The old id resolves to nothing: no record, no files, never the new review's.
    expect([record(id), m.reviews.has(id), m.reviews.get(next)?.result._tag]).toEqual(["none", false, "Absent"])
    // A caller still holding the old receipt and asking about it (a revision of it) is told it is forgotten.
    m.files.set("notes.md", "# Plan, revised\n")
    const asked = yield* world.tool(session, PLAN, { path: "notes.md", revises: id })
    expect([asked.error, asked.output]).toEqual([true, expect.stringContaining(`revises ${id}: that review was forgotten`)])
    yield* world.advance(HOUR)
    expect([said(id), said(next)]).toEqual([["approved"], []])
    // Only a new Leaf run answers the new review, as a second letter.
    yield* leafWrites(m, next, resultJson("request_changes"))
    yield* world.advance(HOUR)
    expect([said(id), said(next)]).toEqual([["approved"], ["changes requested"]])
  }),
)

// The call's record never outlives its review in a way a later call inherits: the prune moves it to the tombstone by
// compare-and-set before the review's record goes. A crash between the two (the call's record a tombstone, the
// review's record still there) and a retry of the call then: the retry gets a new review under a new id and the
// call's record is re-pointed to it; the next pass removes the old record and leaves the call's record alone.
seeded("a crash between a prune's tombstone and its record's removal: a retry then gets a new id, and the next pass leaves the call naming it", ({ seed, expect }) =>
  Effect.gen(function* () {
    const m = machine()
    m.files.set("notes.md", "# Plan\n")
    const world = World.make({ seed, script })
    const leaf = plugin(m)
    yield* world.load(leaf, { directory: WORK, options: { intervalMs: HOUR } })
    const session = yield* world.session(WORK, { title: "root" })
    const CALL = { messageID: "msg_crash", callID: "call_crash" }
    const rows = () => world.storage.get(leaf.id) ?? new Map<string, Schema.Json>()
    const callRows = () => {
      const found: Array<string> = []
      for (const [key, value] of rows()) if (key.startsWith("call:")) found.push(encode(value))
      return found
    }
    const old = yield* world.toolAgain(session, CALL, PLAN, { path: "notes.md" }).pipe(Effect.flatMap((answer) => Effect.fromOption(reviewIdOf(answer.output))))
    yield* leafWrites(m, old, resultJson("approve"))
    yield* world.advance(HOUR)
    const kept = rows().get(`review:${old}`)
    yield* world.advance(SERIES_RETAIN_MS + HOUR)
    // The prune ran to its end; put the crash's state back: the review's record as it was, the call's record a tombstone.
    expect([rows().has(`review:${old}`), callRows()]).toEqual([false, [expect.stringContaining(`"Pruned","review":"${old}"`)]])
    if (kept !== void 0) rows().set(`review:${old}`, kept)
    m.files.set("notes.md", "# Plan, again\n")
    const retry = yield* world.toolAgain(session, CALL, PLAN, { path: "notes.md" })
    const next = yield* Effect.fromOption(reviewIdOf(retry.output))
    expect([retry.error, next === old, callRows()]).toEqual([false, false, [expect.stringContaining(`"Made","review":"${next}"`)]])
    // The next pass finishes the old prune: its record goes, the call's record still names the new review, which is kept.
    yield* world.advance(HOUR)
    expect([rows().has(`review:${old}`), rows().has(`review:${next}`), callRows()]).toEqual([false, true, [expect.stringContaining(`"Made","review":"${next}"`)]])
    // And the call replays the new review's receipt.
    const again = yield* world.toolAgain(session, CALL, PLAN, { path: "notes.md" })
    expect(again.output).toBe(retry.output)
  }),
)

seeded("an earlier round's call retried after its record was pruned is refused, never a receipt: its series moved on", ({ seed, expect }) =>
  Effect.gen(function* () {
    const m = machine()
    m.files.set("notes.md", "# Plan\n")
    const world = World.make({ seed, script })
    const leaf = plugin(m)
    yield* world.load(leaf, { directory: WORK, options: { intervalMs: HOUR } })
    const session = yield* world.session(WORK, { title: "root" })
    const CALL = { messageID: "msg_round1", callID: "call_round1" }
    const first = yield* world.toolAgain(session, CALL, PLAN, { path: "notes.md" }).pipe(Effect.flatMap((answer) => Effect.fromOption(reviewIdOf(answer.output))))
    yield* leafWrites(m, first, resultJson("request_changes"))
    yield* world.advance(HOUR)
    m.files.set("notes.md", "# Plan, revised\n")
    yield* world.tool(session, PLAN, { path: "notes.md", revises: first })
    yield* world.advance(RETAIN_MS + HOUR)
    expect(world.storage.get(leaf.id)?.has(`review:${first}`)).toBe(false)
    const again = yield* world.toolAgain(session, CALL, PLAN, { path: "notes.md" })
    expect([again.error, again.output]).toEqual([true, expect.stringContaining("conflict")])
  }),
)

seeded("a review still pending at any age is not pruned", ({ seed, expect }) =>
  Effect.gen(function* () {
    const m = machine()
    m.files.set("notes.md", "# Plan\n")
    const world = World.make({ seed, script })
    const leaf = plugin(m)
    yield* world.load(leaf, { directory: WORK, options: { intervalMs: DAY } })
    const session = yield* world.session(WORK, { title: "root" })
    const id = yield* world.tool(session, PLAN, { path: "notes.md" }).pipe(Effect.flatMap((answer) => Effect.fromOption(reviewIdOf(answer.output))))
    // No result and not yet expired: owed its verdict, so kept, files and record.
    yield* world.advance(6 * DAY)
    expect(m.reviews.has(id)).toBe(true)
    expect([...(world.storage.get(leaf.id)?.keys() ?? [])]).toContain(`review:${id}`)
  }),
)
