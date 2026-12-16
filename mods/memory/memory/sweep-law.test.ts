// The law of retention's sweep over generated worlds, a fake clock and a fake running count: (1) every removable old
// tree goes after enough passes, however many kept trees precede it, a cursor persisting across passes and wrapping;
// (2) a pass examines and removes at most its bound, and under BUSY_RUNNING removes at most one tree in at most one
// pass a minute; (3) safety unchanged: no kept tree (protected, project-not-indexed, running, or young) is ever
// removed, whatever trees are created, touched or started running between passes, and the dry run names the same set
// a real run removes; (4) the cursor is additive stored state.
import { Database } from "bun:sqlite"
import { describe, expect } from "bun:test"
import { Effect, Layer, Option } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import INSTALLED from "../sqlite/store-6fecc6b4.fixture.json"
import * as Ledger from "../sqlite/ledger.ts"
import * as Store from "../sqlite/store.ts"
import type { Draft } from "../note.ts"
import { type Guard, PASS_EVERY_MS, type SessionFact, staleTrees, Summary } from "../retention.ts"
import { RetentionLedger } from "../service.ts"
import { LOOKS_PER_TREE, pass, preview, type Settings } from "../sweep.ts"
import * as MemoryHost from "./retention.ts"

const NOW = Date.UTC(2026, 11, 2)
const SETTINGS: Settings = { on: true, days: 30, trees: 5, busy: 3, leaseMs: 180_000 }

const fact = (id: string, daysAgo: number, fields: Partial<Omit<SessionFact, "id" | "parentID">> & { readonly parent?: string } = {}): SessionFact => ({
  id,
  parentID: Option.fromNullishOr(fields.parent),
  activity: NOW - daysAgo * 86_400_000,
  running: fields.running ?? false,
  archived: fields.archived ?? false,
})

/** A small deterministic generator (seeded). */
const randomOf = (seed: number) => {
  let state = seed >>> 0
  return (below: number) => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0
    return state % below
  }
}

const run = <A, E>(w: MemoryHost.World, body: Effect.Effect<A, E, RetentionLedger | MemoryHost.Host>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    return yield* body
  }).pipe(Effect.provide(Layer.merge(MemoryHost.layer(w), Store.layer(":memory:"))))

const doneOf = (summary: Option.Option<Summary>) =>
  Summary.$match(Option.getOrThrow(summary), {
    Done: (done) => done,
    Busy: (busy) => {
      expect({ ran: false, busy: busy.busy }).toEqual({ ran: true, busy: busy.busy })
      return { removedTrees: 0, removedSessions: 0, kept: { protected: 0, incomplete: 0, projectNotIndexed: 0, ledgerUnread: 0, noProject: 0, noted: 0 }, failed: 0, waiting: 0 }
    },
  })

/** The most trees one pass removes: one while the host is busy, else the batch. */
const removalLimit = (settings: Settings, busy: boolean): number => {
  if (busy) return 1
  return settings.trees
}

describe("retention law: progress, bounded work, busy passes, safety", () => {
  // (1) PROGRESS and (2) BOUNDED WORK: generated lists of kept and removable old trees, kept trees all older than
  // removable ones, and a running count under and over BUSY_RUNNING. With the clock one pass period apart, every
  // removable tree goes within the bound; no pass removes or looks at more than its bound; kept and young survive.
  it.effect("removes every removable tree within the bound however many kept trees precede it, at any running count", () =>
    Effect.forEach(
      Array.from({ length: 20 }, (_, seed) => seed),
      (seed) => {
        const random = randomOf(seed + 7)
        let keptCount = random(45)
        if (seed % 4 === 0) keptCount = 20 + random(14)
        const freeCount = 1 + random(12)
        const youngCount = random(4)
        const runningCount = [0, 2, 3, 4][seed % 4] ?? 0
        const REASONS = ["wake", "commitment", "uncovered", "unread", "archived"] as const
        const keptIds: Array<string> = []
        const sessions: Array<SessionFact> = []
        const guards = new Map<string, ReadonlyArray<Guard>>()
        for (let i = 0; i < keptCount; i += 1) {
          const root = `ses_k_${i}`
          const reason = REASONS[random(REASONS.length)] ?? "wake"
          sessions.push(fact(root, 200 - i * 0.01, { archived: reason === "archived" }))
          keptIds.push(root)
          if (reason !== "archived") guards.set(root, [reason])
          if (random(3) === 0) {
            const kid = `${root}_k`
            sessions.push(fact(kid, 210, { parent: root }))
            keptIds.push(kid)
          }
        }
        const freeRoots: Array<string> = []
        const freeIds: Array<string> = []
        for (let i = 0; i < freeCount; i += 1) {
          const root = `ses_f_${i}`
          sessions.push(fact(root, 31 + random(100)))
          freeRoots.push(root)
          freeIds.push(root)
          if (random(3) === 0) {
            const kid = `${root}_k`
            sessions.push(fact(kid, 31 + random(70), { parent: root }))
            freeIds.push(kid)
          }
        }
        const youngIds: Array<string> = []
        for (let i = 0; i < youngCount; i += 1) {
          const root = `ses_y_${i}`
          sessions.push(fact(root, random(29)))
          youngIds.push(root)
        }
        for (let i = 0; i < runningCount; i += 1) {
          sessions.push(fact(`ses_run_${i}`, 0, { running: true }))
          youngIds.push(`ses_run_${i}`)
        }
        const w = MemoryHost.world(sessions)
        for (const [id, each] of guards) w.guards.set(id, each)
        const looks = SETTINGS.trees * LOOKS_PER_TREE
        const staleTotal = keptCount + freeRoots.length
        const bound = Math.ceil(staleTotal / looks) + freeRoots.length + 2
        const busyNow = runningCount >= SETTINGS.busy
        const limit = removalLimit(SETTINGS, busyNow)
        const forbidden = new Set([...keptIds, ...youngIds])
        return run(
          w,
          Effect.gen(function* () {
            let removed = 0
            for (let i = 0; i < bound; i += 1) {
              const at = NOW + i * PASS_EVERY_MS
              yield* TestClock.setTime(at)
              const staleBefore = staleTrees([...w.sessions.values()], at, SETTINGS.days).length
              const before = w.removes.length
              const summary = doneOf(yield* pass(SETTINGS, "copy-a"))
              const delta = w.removes.length - before
              const looked = staleBefore - summary.waiting
              expect({ seed, atMost: summary.removedTrees <= limit, removesAtMost: delta <= limit, lookedAtMost: looked <= looks, lookedNotNegative: looked >= 0 }).toEqual({ seed, atMost: true, removesAtMost: true, lookedAtMost: true, lookedNotNegative: true })
              for (const root of w.removes) expect({ seed, root, forbidden: forbidden.has(root) }).toEqual({ seed, root, forbidden: false })
              removed += summary.removedTrees
            }
            expect({ seed, removed, gone: freeIds.filter((id) => w.sessions.has(id)), kept: keptIds.filter((id) => !w.sessions.has(id)), young: youngIds.filter((id) => !w.sessions.has(id)) }).toEqual({ seed, removed: freeCount, gone: [], kept: [], young: [] })
          }),
        )
      },
      { discard: true },
    ),
  )

  // (1) PROGRESS: a cursor persists across passes and wraps, so a pass never re-examines only the same kept head.
  it.effect("persists the cursor across passes and wraps past the kept head to look at it again", () => {
    const kept = Array.from({ length: 20 }, (_, i) => fact(`ses_head_${i}`, 200 - i * 0.01))
    const w = MemoryHost.world([...kept, fact("ses_behind", 60)])
    for (const session of kept) w.guards.set(session.id, ["uncovered"])
    return run(
      w,
      Effect.gen(function* () {
        const ledger = yield* RetentionLedger
        const first = doneOf(yield* pass(SETTINGS, "copy-a"))
        expect({ removed: first.removedTrees, waiting: first.waiting, projectNotIndexed: first.kept.projectNotIndexed }).toEqual({ removed: 0, waiting: 1, projectNotIndexed: 20 })
        expect(Option.isSome(yield* ledger.cursor)).toBe(true)
        expect(w.removes).toEqual([])
        const second = doneOf(yield* pass(SETTINGS, "copy-a"))
        expect({ removed: second.removedTrees, waiting: second.waiting }).toEqual({ removed: 1, waiting: 1 })
        expect(w.removes).toEqual(["ses_behind"])
        const third = doneOf(yield* pass(SETTINGS, "copy-a"))
        expect({ removed: third.removedTrees, waiting: third.waiting, projectNotIndexed: third.kept.projectNotIndexed }).toEqual({ removed: 0, waiting: 0, projectNotIndexed: 20 })
        expect(yield* ledger.cursor).toEqual(Option.none())
        expect(kept.every((session) => w.sessions.has(session.id))).toBe(true)
      }),
    )
  })

  // (2) BOUNDED WORK under load: while running >= busy a pass removes at most one tree, and at most one such pass
  // runs a minute, whichever copy holds the lease and however often passes are asked for inside the minute.
  it.effect("while the host is busy removes at most one tree and allows at most one such pass a minute", () => {
    const busySettings: Settings = { ...SETTINGS, leaseMs: 1_000 }
    const w = MemoryHost.world([
      ...Array.from({ length: 8 }, (_, i) => fact(`ses_old_${i}`, 40 + i)),
      ...["a", "b", "c"].map((id) => fact(`ses_run_${id}`, 0, { running: true })),
    ])
    return run(
      w,
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW)
        const first = doneOf(yield* pass(busySettings, "copy-a"))
        expect({ trees: first.removedTrees, removes: w.removes.length }).toEqual({ trees: 1, removes: 1 })
        yield* TestClock.setTime(NOW + 30_000)
        expect(yield* pass(busySettings, "copy-a")).toEqual(Option.some(Summary.Busy({ busy: 3 })))
        yield* TestClock.setTime(NOW + 59_999)
        expect(yield* pass(busySettings, "copy-a")).toEqual(Option.some(Summary.Busy({ busy: 3 })))
        expect(w.removes.length).toBe(1)
        // The next minute: one more. Another copy takes the lapsed lease inside that minute and is still refused.
        yield* TestClock.setTime(NOW + 60_000)
        const second = doneOf(yield* pass(busySettings, "copy-a"))
        expect({ trees: second.removedTrees, removes: w.removes.length }).toEqual({ trees: 1, removes: 2 })
        yield* TestClock.setTime(NOW + 65_000)
        expect(yield* pass(busySettings, "copy-b")).toEqual(Option.some(Summary.Busy({ busy: 3 })))
        expect(w.removes.length).toBe(2)
        // The copy that was refused asking again every few seconds never refreshes the minute: at +125s it runs.
        yield* TestClock.setTime(NOW + 125_000)
        const third = doneOf(yield* pass(busySettings, "copy-b"))
        expect({ trees: third.removedTrees, removes: w.removes.length }).toEqual({ trees: 1, removes: 3 })
      }),
    )
  })

  // (3) SAFETY: the dry run names the same set real passes remove (counts, kept reasons, nothing removed by preview).
  it.effect("the dry run reports the same set a real run removes, and never counts a kept or young tree", () =>
    Effect.forEach(
      Array.from({ length: 14 }, (_, seed) => seed),
      (seed) => {
        const random = randomOf(seed + 301)
        const kindCount = 4 + random(10)
        const freeCount = 1 + random(8)
        const youngCount = random(5)
        const runningYoung = random(3)
        const sessions: Array<SessionFact> = []
        const guards = new Map<string, ReadonlyArray<Guard>>()
        const keptRoots: Array<string> = []
        let protectedCount = 0
        let projectNotIndexed = 0
        let incomplete = 0
        for (let i = 0; i < kindCount; i += 1) {
          const root = `ses_dk_${i}`
          const kind = random(5)
          if (kind === 0) {
            guards.set(root, ["wake"])
            protectedCount += 1
          } else if (kind === 1) {
            guards.set(root, ["uncovered"])
            projectNotIndexed += 1
          } else if (kind === 2) {
            guards.set(root, ["unread"])
            incomplete += 1
          } else if (kind === 3) {
            sessions.push(fact(root, 100 + random(80), { archived: true }))
            protectedCount += 1
            keptRoots.push(root)
            continue
          } else {
            sessions.push(fact(root, 100 + random(80), { running: true }))
            protectedCount += 1
            keptRoots.push(root)
            continue
          }
          sessions.push(fact(root, 100 + random(80)))
          keptRoots.push(root)
        }
        const freeRoots: Array<string> = []
        const freeIds: Array<string> = []
        for (let i = 0; i < freeCount; i += 1) {
          const root = `ses_df_${i}`
          sessions.push(fact(root, 31 + random(90)))
          freeRoots.push(root)
          freeIds.push(root)
          if (random(3) === 0) {
            const kid = `${root}_k`
            sessions.push(fact(kid, 31 + random(60), { parent: root }))
            freeIds.push(kid)
          }
        }
        const youngIds: Array<string> = []
        for (let i = 0; i < youngCount; i += 1) {
          const root = `ses_dy_${i}`
          sessions.push(fact(root, random(29)))
          youngIds.push(root)
        }
        for (let i = 0; i < runningYoung; i += 1) {
          sessions.push(fact(`ses_drun_${i}`, 0, { running: true }))
          youngIds.push(`ses_drun_${i}`)
        }
        const w = MemoryHost.world(sessions)
        for (const [id, each] of guards) w.guards.set(id, each)
        const looks = SETTINGS.trees * LOOKS_PER_TREE
        const bound = Math.ceil((kindCount + freeRoots.length) / looks) + freeCount + 2
        return run(
          w,
          Effect.gen(function* () {
            const seen = yield* preview(SETTINGS)
            expect(seen).toMatchObject({ trees: freeRoots.length, sessions: freeIds.length })
            expect(seen.kept).toEqual({ protected: protectedCount, incomplete, projectNotIndexed, ledgerUnread: 0, noProject: 0, noted: 0 })
            expect(w.removes).toEqual([])
            for (let i = 0; i < bound; i += 1) {
              yield* TestClock.setTime(NOW + i * PASS_EVERY_MS)
              const running = [...w.sessions.values()].filter((session) => session.running).length
              const summary = doneOf(yield* pass(SETTINGS, "copy-a"))
              expect({ seed, atMost: summary.removedTrees <= removalLimit(SETTINGS, running >= SETTINGS.busy) }).toEqual({ seed, atMost: true })
            }
            expect({ seed, removed: [...w.removes].sort(), expected: [...freeRoots].sort() }).toEqual({ seed, removed: [...freeRoots].sort(), expected: [...freeRoots].sort() })
            expect({ seed, leftFree: freeIds.filter((id) => w.sessions.has(id)), lostKept: keptRoots.filter((id) => !w.sessions.has(id)), lostYoung: youngIds.filter((id) => !w.sessions.has(id)) }).toEqual({ seed, leftFree: [], lostKept: [], lostYoung: [] })
          }),
        )
      },
      { discard: true },
    ),
  )

  // (3) SAFETY under interleavings: between passes trees are created, touched, archived, guarded and started running;
  // every one that was kept at a pass survives it and every later one, while hands-off old trees all go.
  it.effect("keeps every tree created, touched, guarded, archived or started running between passes", () =>
    Effect.forEach(
      Array.from({ length: 12 }, (_, seed) => seed),
      (seed) => {
        const random = randomOf(seed + 900)
        const oldCount = 8 + random(10)
        const roots = Array.from({ length: oldCount }, (_, i) => `ses_i_${i}`)
        const sessions: Array<SessionFact> = roots.map((id) => fact(id, 35 + random(100)))
        const kids = new Map<string, Array<string>>()
        for (const root of roots) {
          if (random(3) === 0) {
            const kid = `${root}_k`
            sessions.push(fact(kid, 40 + random(100), { parent: root }))
            kids.set(root, [kid])
          }
        }
        const w = MemoryHost.world(sessions)
        const keptRoots = new Set<string>()
        const keptYoung: Array<string> = []
        const looks = SETTINGS.trees * LOOKS_PER_TREE
        return run(
          w,
          Effect.gen(function* () {
            const passes = oldCount * 2 + 14
            for (let step = 0; step < passes; step += 1) {
              const at = NOW + step * PASS_EVERY_MS
              yield* TestClock.setTime(at)
              const aliveOld = roots.filter((root) => w.sessions.has(root) && !keptRoots.has(root))
              if (aliveOld.length > 0 && random(2) === 0) {
                const root = aliveOld[random(aliveOld.length)] ?? aliveOld[0]!
                const session = w.sessions.get(root)!
                const how = random(4)
                if (how === 0) w.sessions.set(root, { ...session, activity: at })
                else if (how === 1) w.sessions.set(root, { ...session, archived: true })
                else if (how === 2) w.sessions.set(root, { ...session, running: true })
                else w.guards.set(root, ["question"])
                keptRoots.add(root)
              }
              if (random(2) === 0) {
                const id = `ses_new_${step}_${seed}`
                const young = fact(id, 0)
                w.sessions.set(id, { ...young, activity: at })
                keptYoung.push(id)
              }
              const staleBefore = staleTrees([...w.sessions.values()], at, SETTINGS.days).length
              const running = [...w.sessions.values()].filter((session) => session.running).length
              const limit = removalLimit(SETTINGS, running >= SETTINGS.busy)
              const before = w.removes.length
              const summary = doneOf(yield* pass(SETTINGS, "copy-a"))
              const delta = w.removes.length - before
              const looked = staleBefore - summary.waiting
              expect({ seed, step, removesAtMost: delta <= limit, summaryAtMost: summary.removedTrees <= limit, lookedAtMost: looked <= looks, lookedNotNegative: looked >= 0 }).toEqual({ seed, step, removesAtMost: true, summaryAtMost: true, lookedAtMost: true, lookedNotNegative: true })
              for (const id of keptRoots) expect({ seed, step, root: id, present: w.sessions.has(id) }).toEqual({ seed, step, root: id, present: true })
              for (const id of keptYoung) expect({ seed, step, young: id, present: w.sessions.has(id) }).toEqual({ seed, step, young: id, present: true })
            }
            const leftUnprotected = roots.filter((root) => !keptRoots.has(root) && w.sessions.has(root))
            expect({ seed, leftUnprotected, lostKept: [...keptRoots].filter((root) => !w.sessions.has(root)), lostYoung: keptYoung.filter((id) => !w.sessions.has(id)) }).toEqual({ seed, leftUnprotected: [], lostKept: [], lostYoung: [] })
            expect([...kids.entries()].flatMap(([root, ids]) => ids.map((kid) => ({ seed, root, ok: w.sessions.has(kid) === w.sessions.has(root) }))).filter((each) => !each.ok)).toEqual([])
          }),
        )
      },
      { discard: true },
    ),
  )
})

describe("retention law: additive stored state", () => {
  // (4) an old store without the cursor table opens with cursor at the start; a new store keeps the old build's own
  // statements and its cursor query reading as written.
  it.effect("an old file without the cursor reads as cursor at the start, and a new file reads in the old build", () =>
    Effect.gen(function* () {
      const old = new Database(":memory:", { strict: true })
      for (const statement of INSTALLED.schema) old.run(statement)
      old.run("CREATE TABLE IF NOT EXISTS retention_lease (id INTEGER PRIMARY KEY CHECK (id = 1), holder TEXT NOT NULL, until INTEGER NOT NULL)")
      old.run("CREATE TABLE IF NOT EXISTS retention_removed (session TEXT PRIMARY KEY, root TEXT NOT NULL, intended INTEGER NOT NULL, removed INTEGER)")
      Store.prepared(old)
      const oldLedger = Ledger.make(old)
      expect(yield* oldLedger.cursor).toEqual(Option.none())
      expect(yield* oldLedger.busyAt).toEqual(Option.none())
      yield* oldLedger.advance(Option.some({ newest: 10, root: "ses_a" }))
      expect(yield* oldLedger.cursor).toEqual(Option.some({ newest: 10, root: "ses_a" }))
      yield* oldLedger.markBusy(1_000)
      expect(yield* oldLedger.busyAt).toEqual(Option.some(1_000))
      old.close()

      const fresh = new Database(":memory:", { strict: true })
      Store.prepared(fresh)
      const newLedger = Ledger.make(fresh)
      yield* newLedger.advance(Option.some({ newest: 20, root: "ses_b" }))
      yield* newLedger.markBusy(2_000)
      const draft: Draft = { scope: "project", project: "p1", text: "old build reads this", tags: [], created: 1, updated: 2, uses: 0, shown: 0, used: 0, session: "ses_a", place: "/w", ref: "" }
      const written = yield* Store.make(fresh).add(draft)
      // The old build runs its own statements and cursor query on the new file; its note reads as written.
      for (const statement of INSTALLED.schema) fresh.run(statement)
      expect(fresh.query<{ newest: number; root: string }, []>("SELECT newest, root FROM retention_cursor WHERE id = 1").get()).toEqual({ newest: 20, root: "ses_b" })
      expect(fresh.query<{ text: string }, [number]>(INSTALLED.get).get(written.id)?.text).toBe(draft.text)
      expect(yield* newLedger.busyAt).toEqual(Option.some(2_000))
      fresh.close()
    }),
  )
})
