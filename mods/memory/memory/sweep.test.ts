// Retention's pass and dry run (../sweep.ts) over the in-memory host (retention.ts) and the SQLite ledger in
// memory: what one pass removes and what it keeps, the batch, the busy skip, the lease, a tree whose remove fails or
// is cut short, and the dry run's counts.
import { describe, expect } from "bun:test"
import { Effect, Layer, Option } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { DAY_MS, previewText, type SessionFact, Summary, summaryLine } from "../retention.ts"
import { NoteStore, RetentionLedger } from "../service.ts"
import * as SqliteStore from "../sqlite/store.ts"
import { LOOKS_PER_TREE, pass, preview, type Settings } from "../sweep.ts"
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
        expect(done(said)).toEqual(Option.some("memory retention: removed 1 trees (3 sessions), kept: protected 2, incomplete 0, project-not-indexed 0, ledger-unread 0, no-project 0, 0 failed, 0 waiting, noted 0"))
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
        expect(done(yield* pass({ ...SETTINGS, trees: 3 }, "copy-a"))).toEqual(Option.some("memory retention: removed 3 trees (3 sessions), kept: protected 0, incomplete 0, project-not-indexed 0, ledger-unread 0, no-project 0, 0 failed, 5 waiting, noted 0"))
        expect(w.removes).toEqual(["ses_7", "ses_6", "ses_5"])
      }),
    )
  })

  it.effect("while the host is busy removes one tree and runs only in the copy holding the lease", () => {
    const w = MemoryHost.world([fact("ses_old", 50), fact("ses_newer", 40), ...["a", "b", "c"].map((id) => fact(`ses_run_${id}`, 0, { running: true }))])
    return run(
      w,
      Effect.gen(function* () {
        expect(done(yield* pass(SETTINGS, "copy-a"))).toEqual(Option.some("memory retention: removed 1 trees (1 sessions), kept: protected 0, incomplete 0, project-not-indexed 0, ledger-unread 0, no-project 0, 0 failed, 1 waiting, noted 0"))
        expect(yield* pass(SETTINGS, "copy-b")).toEqual(Option.none())
        expect(done(yield* pass(SETTINGS, "copy-a"))).toEqual(Option.some("memory retention: skipped, 3 sessions running"))
        w.sessions.delete("ses_run_a")
        expect(done(yield* pass(SETTINGS, "copy-a"))).toEqual(Option.some("memory retention: removed 1 trees (1 sessions), kept: protected 0, incomplete 0, project-not-indexed 0, ledger-unread 0, no-project 0, 0 failed, 0 waiting, noted 0"))
        expect(w.removes).toEqual(["ses_old", "ses_newer"])
      }),
    )
  })

  it.effect("counts a tree whose remove fails and goes on with the next", () => {
    const w = MemoryHost.world([fact("ses_a", 50), fact("ses_b", 40)])
    w.refused.add("ses_a")
    return run(
      w,
      Effect.gen(function* () {
        expect(done(yield* pass(SETTINGS, "copy-a"))).toEqual(Option.some("memory retention: removed 1 trees (1 sessions), kept: protected 0, incomplete 0, project-not-indexed 0, ledger-unread 0, no-project 0, 1 failed, 0 waiting, noted 0"))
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
        expect(done(yield* pass(SETTINGS, "copy-a"))).toEqual(Option.some("memory retention: removed 0 trees (0 sessions), kept: protected 0, incomplete 0, project-not-indexed 0, ledger-unread 0, no-project 0, 1 failed, 0 waiting, noted 0"))
        expect(yield* ledger.unfinished).toEqual([{ root: "ses_a", ids: ["ses_a_grandkid", "ses_a_kid"] }])
        expect(done(yield* pass(SETTINGS, "copy-a"))).toEqual(Option.some("memory retention: removed 1 trees (2 sessions), kept: protected 0, incomplete 0, project-not-indexed 0, ledger-unread 0, no-project 0, 0 failed, 0 waiting, noted 0"))
        expect(w.removes).toEqual(["ses_a", "ses_a_kid"])
        expect(w.sessions.size).toBe(0)
        expect(done(yield* pass(SETTINGS, "copy-a"))).toEqual(Option.some("memory retention: removed 0 trees (0 sessions), kept: protected 0, incomplete 0, project-not-indexed 0, ledger-unread 0, no-project 0, 0 failed, 0 waiting, noted 0"))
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
        expect(seen).toEqual({ days: 30, on: false, trees: 2, sessions: 3, kept: { protected: 1, incomplete: 0, projectNotIndexed: 0, ledgerUnread: 0, noProject: 0, noted: 0 }, oldest: Option.some(NOW - 70 * DAY_MS), newest: Option.some(NOW - 40 * DAY_MS) })
        expect(w.removes).toEqual([])
      }),
    )
  })

  it.effect("names each kept tree's reason as a pass decides it: protected, incomplete, project-not-indexed", () => {
    const w = MemoryHost.world([fact("ses_w", 40), fact("ses_u", 41), fact("ses_x", 42), fact("ses_y", 43), fact("ses_go", 44)])
    w.guards.set("ses_w", ["wake"])
    w.guards.set("ses_u", ["unread"])
    w.guards.set("ses_x", ["uncovered"])
    w.guards.set("ses_y", ["uncovered", "unread"])
    return run(
      w,
      Effect.gen(function* () {
        const seen = yield* preview({ ...SETTINGS, on: false })
        expect(seen.kept).toEqual({ protected: 1, incomplete: 2, projectNotIndexed: 1, ledgerUnread: 0, noProject: 0, noted: 0 })
        expect(previewText(seen)).toContain("Kept though old: 4 trees: protected 1 (")
        expect(previewText(seen)).toContain("incomplete 2 (")
        expect(previewText(seen)).toContain("project-not-indexed 1 (")
        // The pass decides the same of each tree: one decision, two callers.
        expect(done(yield* pass(SETTINGS, "copy-a"))).toEqual(Option.some("memory retention: removed 1 trees (1 sessions), kept: protected 1, incomplete 2, project-not-indexed 1, ledger-unread 0, no-project 0, 0 failed, 0 waiting, noted 0"))
      }),
    )
  })
})

/** A small deterministic generator (seeded), for the walk's worlds. */
const randomOf = (seed: number) => {
  let state = seed >>> 0
  return (below: number) => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0
    return state % below
  }
}

describe("the walk past kept trees", () => {
  // The law: however many kept trees are older than the removable ones, and for whatever reason they are kept, every
  // removable tree goes within the passes it takes to look at every stale tree once and to remove the removable ones
  // at the batch's pace; no kept tree ever goes, and no pass removes more than its batch. A kept tree whose reason
  // lapses (its project indexed) goes too, once the walk comes round to it.
  it.effect("removes every removable tree within a bounded number of passes, whatever the kept trees older than it", () =>
    Effect.forEach(
      Array.from({ length: 24 }, (_, seed) => seed),
      (seed) => {
        const random = randomOf(seed + 1)
        const keptCount = random(60)
        const removable = 1 + random(40)
        const REASONS = [["wake"], ["unread"], ["uncovered"], ["commitment"]] as const
        const kept = Array.from({ length: keptCount }, (_, i) => fact(`ses_kept_${i}`, 200 - i - random(2) * 0.5))
        const free = Array.from({ length: removable }, (_, i) => fact(`ses_free_${i}`, 31 + random(100)))
        const w = MemoryHost.world([...kept, ...free])
        for (const each of kept) w.guards.set(each.id, REASONS[random(REASONS.length)] ?? ["wake"])
        const looks = SETTINGS.trees * LOOKS_PER_TREE
        const bound = Math.ceil((keptCount + removable) / looks) + Math.ceil(removable / SETTINGS.trees) + 1
        return run(
          w,
          Effect.gen(function* () {
            const removedPerPass: Array<number> = []
            for (let i = 0; i < bound; i += 1) {
              const before = w.removes.length
              yield* pass(SETTINGS, "copy-a")
              removedPerPass.push(w.removes.length - before)
            }
            const left = free.filter((each) => w.sessions.has(each.id)).length
            const keptLeft = kept.filter((each) => w.sessions.has(each.id)).length
            expect({ seed, left, keptLeft, most: Math.max(...removedPerPass) <= SETTINGS.trees }).toEqual({ seed, left: 0, keptLeft: keptCount, most: true })
            // The kept trees' reasons lapse (their project indexed, their marks gone): they go too, within the bound.
            w.guards.clear()
            for (let i = 0; i < Math.ceil(keptCount / looks) + Math.ceil(keptCount / SETTINGS.trees) + 1; i += 1) yield* pass(SETTINGS, "copy-a")
            expect({ seed, after: w.sessions.size }).toEqual({ seed, after: 0 })
          }),
        )
      },
      { discard: true },
    ),
  )
})

/** The ids of the sessions `keep` holds, in order. */
const idsWhere = (sessions: ReadonlyArray<SessionFact>, keep: (session: SessionFact) => boolean): ReadonlyArray<string> =>
  sessions.flatMap((session) => Option.toArray(Option.liftPredicate(session.id, () => keep(session))))

describe("trees a memory note was drawn from", () => {
  // The law (model-based): for any sessions with ages and any kept notes drawn from some of them, the passes remove
  // exactly the old trees no kept note's range names; the dry run counts the old trees kept for a note; forgetting a
  // note lets its tree go at the next pass.
  it.effect("the sweep removes exactly the old trees no kept note was drawn from, and forgetting the note releases its tree", () =>
    Effect.forEach(
      Array.from({ length: 30 }, (_, seed) => seed),
      (seed) => {
        const random = randomOf(seed + 101)
        const roots = Array.from({ length: 1 + random(12) }, (_, i) => fact(`ses_r${i}`, random(80)))
        const kids = roots.flatMap((root, i) => Array.from({ length: random(3) }, (_, k) => fact(`ses_r${i}k${k}`, random(80), { parent: root.id })))
        const sessions = [...roots, ...kids]
        const w = MemoryHost.world(sessions)
        const rootOf = (id: string) => (sessions.find((each) => each.id === id)?.parentID.pipe(Option.getOrElse(() => id)) ?? id)
        const drawn = idsWhere(sessions, () => random(4) === 0)
        const cutoff = NOW - SETTINGS.days * DAY_MS
        const stale = idsWhere(roots, (root) => sessions.every((each) => rootOf(each.id) !== root.id || each.activity < cutoff))
        const noted = new Set(drawn.map(rootOf))
        return Effect.gen(function* () {
          yield* TestClock.setTime(NOW)
          const store = yield* NoteStore
          const notes = yield* Effect.forEach(drawn, (id, at) =>
            store.add({ scope: "project", project: "p1", text: `note ${at}`, tags: [], created: NOW, updated: NOW, uses: 0, shown: 0, used: 0, session: "ses_saver", place: "/w", ranges: [`mac:${id}/msg_1..msg_2`] }),
          )
          const seen = yield* preview({ ...SETTINGS, on: false })
          expect({ seed, noted: seen.kept.noted }).toEqual({ seed, noted: stale.filter((root) => noted.has(root)).length })
          for (let i = 0; i < 4; i += 1) yield* pass({ ...SETTINGS, trees: 1_000 }, "copy-a")
          const gone = idsWhere(roots, (root) => !w.sessions.has(root.id))
          expect({ seed, gone }).toEqual({ seed, gone: stale.filter((root) => !noted.has(root)) })
          // Forgetting every note lets the old trees they held go.
          for (const note of notes) yield* store.remove(note.id)
          for (let i = 0; i < 4; i += 1) yield* pass({ ...SETTINGS, trees: 1_000 }, "copy-a")
          expect({ seed, left: idsWhere(roots, (root) => w.sessions.has(root.id)) }).toEqual({ seed, left: roots.map((root) => root.id).filter((id) => !stale.includes(id)) })
        }).pipe(Effect.provide(Layer.merge(MemoryHost.layer(w), SqliteStore.layer(":memory:"))))
      },
      { discard: true },
    ),
  )
})
