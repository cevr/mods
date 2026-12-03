// Retention's pass and dry run (../sweep.ts) over the in-memory host (retention.ts) and the SQLite ledger in
// memory: what one pass removes and what it keeps, the batch, the busy skip, the lease, a tree whose remove fails or
// is cut short, and the dry run's counts.
import { describe, expect } from "bun:test"
import { Effect, Layer, Option } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { DAY_MS, type SessionFact, Summary, summaryLine } from "../retention.ts"
import { RetentionLedger } from "../service.ts"
import * as SqliteStore from "../sqlite/store.ts"
import { pass, preview, type Settings } from "../sweep.ts"
import * as MemoryHost from "./retention.ts"

const NOW = Date.UTC(2026, 11, 2)
const SETTINGS: Settings = { on: true, days: 30, trees: 5, busy: 3, leaseMs: 180_000 }

const fact = (id: string, daysAgo: number, fields: Partial<Omit<SessionFact, "id" | "parentID">> & { readonly parent?: string } = {}): SessionFact => ({
  id,
  parentID: Option.fromNullishOr(fields.parent),
  activity: NOW - daysAgo * DAY_MS,
  running: fields.running ?? false,
  archived: fields.archived ?? false,
})

/** The run: the world's host, a fresh ledger, the clock at NOW. */
const run = <A, E>(w: MemoryHost.World, body: Effect.Effect<A, E, RetentionLedger | MemoryHost.Host>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    return yield* body
  }).pipe(Effect.provide(Layer.merge(MemoryHost.layer(w), SqliteStore.layer(":memory:"))))

const done = (summary: Option.Option<Summary>) => Option.map(summary, summaryLine)

describe("a retention pass", () => {
  it.effect("removes old trees whole by their root, keeps a tree active anywhere, a protected one, an archived one and new ones", () => {
    const w = MemoryHost.world([
      fact("ses_old", 40),
      fact("ses_old_kid", 45, { parent: "ses_old" }),
      fact("ses_old_grandkid", 50, { parent: "ses_old_kid" }),
      fact("ses_live", 1),
      fact("ses_live_kid", 31, { parent: "ses_live" }),
      fact("ses_asked", 40),
      fact("ses_asked_kid", 40, { parent: "ses_asked" }),
      fact("ses_shelved", 60, { archived: true }),
      fact("ses_new", 0),
    ])
    w.guards.set("ses_asked_kid", ["question"])
    return run(
      w,
      Effect.gen(function* () {
        const said = yield* pass(SETTINGS, "copy-a")
        expect(done(said)).toEqual(Option.some("memory retention: removed 1 trees (3 sessions), kept: protected 2, incomplete 0, project-not-open 0, 0 failed, 0 waiting"))
        expect(w.removes).toEqual(["ses_old"])
        expect([...w.sessions.keys()].sort()).toEqual(["ses_asked", "ses_asked_kid", "ses_live", "ses_live_kid", "ses_new", "ses_shelved"])
        const ledger = yield* RetentionLedger
        expect(yield* ledger.removedAt("ses_old_grandkid")).toEqual(Option.some(NOW))
      }),
    )
  })

  it.effect("removes at most its batch, the longest quiet first, and says how many wait", () => {
    const w = MemoryHost.world(Array.from({ length: 8 }, (_, i) => fact(`ses_${i}`, 31 + i)))
    return run(
      w,
      Effect.gen(function* () {
        expect(done(yield* pass({ ...SETTINGS, trees: 3 }, "copy-a"))).toEqual(Option.some("memory retention: removed 3 trees (3 sessions), kept: protected 0, incomplete 0, project-not-open 0, 0 failed, 5 waiting"))
        expect(w.removes).toEqual(["ses_7", "ses_6", "ses_5"])
      }),
    )
  })

  it.effect("is skipped while the host is busy, and runs only in the copy holding the lease", () => {
    const w = MemoryHost.world([fact("ses_old", 40), ...["a", "b", "c"].map((id) => fact(`ses_run_${id}`, 0, { running: true }))])
    return run(
      w,
      Effect.gen(function* () {
        expect(yield* pass(SETTINGS, "copy-a")).toEqual(Option.some(Summary.Busy({ busy: 3 })))
        expect(yield* pass(SETTINGS, "copy-b")).toEqual(Option.none())
        w.sessions.delete("ses_run_a")
        expect(done(yield* pass(SETTINGS, "copy-a"))).toEqual(Option.some("memory retention: removed 1 trees (1 sessions), kept: protected 0, incomplete 0, project-not-open 0, 0 failed, 0 waiting"))
        expect(w.removes).toEqual(["ses_old"])
      }),
    )
  })

  it.effect("counts a tree whose remove fails and goes on with the next", () => {
    const w = MemoryHost.world([fact("ses_a", 50), fact("ses_b", 40)])
    w.refused.add("ses_a")
    return run(
      w,
      Effect.gen(function* () {
        expect(done(yield* pass(SETTINGS, "copy-a"))).toEqual(Option.some("memory retention: removed 1 trees (1 sessions), kept: protected 0, incomplete 0, project-not-open 0, 1 failed, 0 waiting"))
        expect([...w.sessions.keys()]).toEqual(["ses_a"])
      }),
    )
  })

  it.effect("finishes, on the next pass, a tree a restart cut short: its children root their own trees and go", () => {
    const w = MemoryHost.world([fact("ses_a", 50), fact("ses_a_kid", 50, { parent: "ses_a" }), fact("ses_a_grandkid", 50, { parent: "ses_a_kid" })])
    w.cut.add("ses_a")
    return run(
      w,
      Effect.gen(function* () {
        const ledger = yield* RetentionLedger
        expect(done(yield* pass(SETTINGS, "copy-a"))).toEqual(Option.some("memory retention: removed 0 trees (0 sessions), kept: protected 0, incomplete 0, project-not-open 0, 1 failed, 0 waiting"))
        expect(yield* ledger.unfinished).toEqual([{ root: "ses_a", ids: ["ses_a_grandkid", "ses_a_kid"] }])
        expect(done(yield* pass(SETTINGS, "copy-a"))).toEqual(Option.some("memory retention: removed 1 trees (2 sessions), kept: protected 0, incomplete 0, project-not-open 0, 0 failed, 0 waiting"))
        expect(w.removes).toEqual(["ses_a", "ses_a_kid"])
        expect(w.sessions.size).toBe(0)
        expect(done(yield* pass(SETTINGS, "copy-a"))).toEqual(Option.some("memory retention: removed 0 trees (0 sessions), kept: protected 0, incomplete 0, project-not-open 0, 0 failed, 0 waiting"))
        expect(yield* ledger.unfinished).toEqual([])
        expect(yield* ledger.removedAt("ses_a_grandkid")).toEqual(Option.some(NOW))
      }),
    )
  })
})

describe("the dry run", () => {
  it.effect("counts the trees and sessions that would go and their dates, removing nothing", () => {
    const w = MemoryHost.world([fact("ses_a", 40), fact("ses_a_kid", 45, { parent: "ses_a" }), fact("ses_b", 70), fact("ses_c", 50), fact("ses_d", 2)])
    w.guards.set("ses_c", ["wake"])
    return run(
      w,
      Effect.gen(function* () {
        const seen = yield* preview({ ...SETTINGS, on: false })
        expect(seen).toEqual({ days: 30, on: false, trees: 2, sessions: 3, protectedTrees: 1, oldest: Option.some(NOW - 70 * DAY_MS), newest: Option.some(NOW - 40 * DAY_MS) })
        expect(w.removes).toEqual([])
      }),
    )
  })
})
