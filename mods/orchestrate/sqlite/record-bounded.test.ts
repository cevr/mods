// Law 2a (SQLite record seam): the cost of lane, defer and decide writes does not grow with the number of
// past runs, landed/decided commitments, routed hand-backs or event log rows. Measured by counting rows read
// at the SQLite query boundary for N and 10N, plus an equivalence property against full-log replay.
import { Database, type SQLQueryBindings } from "bun:sqlite"
import { describe, expect } from "bun:test"
import { Array as Arr, Effect, Option } from "effect"
import { it } from "effect-bun-test"
import { scratch as scratchDir } from "../../../tests/scratch.ts"
import { Command, EMPTY, fold } from "../record.ts"
import { INDEXES, make, MIGRATIONS } from "./record.ts"

const T0 = 1_800_000_000_000
const ROOT = { id: "root-session", role: "root" as const }

interface Counters {
  statements: number
  rowsRead: number
  sqls: Array<string>
}

class CountedDatabase extends Database {
  readonly counts: Counters = { statements: 0, rowsRead: 0, sqls: [] }
  private readonly wrapped = new WeakSet<object>()

  reset() {
    this.counts.statements = 0
    this.counts.rowsRead = 0
    this.counts.sqls = []
  }

  override query<ReturnType, ParamsType extends SQLQueryBindings | SQLQueryBindings[]>(sql: string) {
    const stmt = super.query<ReturnType, ParamsType>(sql)
    if (this.wrapped.has(stmt)) return stmt
    this.wrapped.add(stmt)
    const origAll = stmt.all.bind(stmt)
    const origGet = stmt.get.bind(stmt)
    const origRun = stmt.run.bind(stmt)
    const counts = this.counts
    stmt.all = (...args: Parameters<typeof stmt.all>) => {
      counts.statements += 1
      counts.sqls.push(sql)
      const out = origAll(...args)
      counts.rowsRead += out.length
      return out
    }
    stmt.get = (...args: Parameters<typeof stmt.get>) => {
      counts.statements += 1
      counts.sqls.push(sql)
      const out = origGet(...args)
      if (Option.isSome(Option.fromNullishOr(out))) counts.rowsRead += 1
      return out
    }
    stmt.run = (...args: Parameters<typeof stmt.run>) => {
      counts.statements += 1
      counts.sqls.push(sql)
      return origRun(...args)
    }
    return stmt
  }
}

/** Opens a scratch SQLite commitment record DB migrated to the current schema, wrapped with query counters. */
const openCounted = (file: string) => {
  const db = new CountedDatabase(file, { create: true })
  db.run("PRAGMA foreign_keys = ON")
  db.run("PRAGMA journal_mode = WAL")
  for (const statements of MIGRATIONS) for (const sql of statements) db.run(sql)
  for (const sql of INDEXES) db.run(sql)
  db.run(`PRAGMA user_version = ${MIGRATIONS.length}`)
  return { db, store: make(db, Option.none()), counts: db.counts, reset: () => db.reset() }
}

/** Seeds `pastCount` past runs with landed commitments, routed hand-backs, and events, plus 2 active commitments. */
const seedHistory = (store: ReturnType<typeof make>, pastCount: number) =>
  Effect.gen(function* () {
    for (let i = 0; i < pastCount; i += 1) {
      const run = `past-run-${i}`
      const unit = `past-unit-${i}`
      const head = i.toString(16).padStart(40, "a")
      const at = T0 + i * 1_000
      yield* store.run(
        Command.cases.lane.make({ run, unit, startHead: Option.some(head), path: Option.some(`/scratch/.work/repo/${unit}`) }),
        { actor: { id: `root-${i}`, role: "root" }, now: at },
      )
      const hb = yield* store.run(
        Command.cases.hand_back.make({
          run,
          ownerLane: unit,
          role: "implementor",
          round: Option.some(1),
          session: `worker-${i}`,
          verdict: "ready",
          head: Option.some(head),
          file: Option.none(),
          claims: [unit],
        }),
        { actor: { id: `worker-${i}`, role: "worker" }, now: at + 100 },
      )
      const hbId = Arr.findFirst(hb.events, (e) => e.subjectKind === "hand_back").pipe(Option.map((e) => Number(e.subjectId)))
      if (Option.isSome(hbId)) {
        yield* store.run(Command.cases.route.make({ handBack: hbId.value, as: "routed" }), { actor: { id: `root-${i}`, role: "root" }, now: at + 200 })
      }
      yield* store.run(Command.cases.pass.make({ onMain: [head], gone: [], root: Option.none() }), { actor: { id: "orchestrate-pass", role: "plugin" }, now: at + 300 })
    }
    yield* store.run(
      Command.cases.lane.make({ run: "active-run", unit: "active-a", startHead: Option.some("b".repeat(40)), path: Option.some("/scratch/.work/repo/active-a") }),
      { actor: ROOT, now: T0 + 1_000_000 },
    )
    yield* store.run(
      Command.cases.lane.make({ run: "active-run", unit: "active-b", startHead: Option.some("c".repeat(40)), path: Option.some("/scratch/.work/repo/active-b") }),
      { actor: ROOT, now: T0 + 1_000_100 },
    )
  })

describe("SqliteRecord bounded cost (Law 2a)", () => {
  it.scopedLive("lane, defer and decide read O(1) rows regardless of N vs 10N past runs and stay equivalent to full-log replay", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => scratchDir("record-bounded-")),
        (d) => Effect.sync(() => d[Symbol.dispose]()),
      )

      const measure = (pastCount: number) =>
        Effect.scoped(
          Effect.gen(function* () {
            const { store, counts, reset } = yield* Effect.acquireRelease(
              Effect.sync(() => openCounted(`${dir.path}/record-${pastCount}.db`)),
              (each) => Effect.sync(() => each.db.close()),
            )
            yield* seedHistory(store, pastCount)

            reset()
            yield* store.run(
              Command.cases.lane.make({ run: "active-run", unit: "fresh-lane", startHead: Option.some("d".repeat(40)), path: Option.some("/scratch/.work/repo/fresh-lane") }),
              { actor: ROOT, now: T0 + 2_000_000 },
            )
            const laneRead = { statements: counts.statements, rowsRead: counts.rowsRead }

            reset()
            yield* store.run(
              Command.cases.defer.make({
                id: "active-a",
                reason: { reasonClass: "dependency", referent: "commitment/active-b" },
                observed: Option.none(),
                asked: Option.none(),
              }),
              { actor: ROOT, now: T0 + 2_000_100 },
            )
            const deferRead = { statements: counts.statements, rowsRead: counts.rowsRead }

            reset()
            yield* store.run(
              Command.cases.decide.make({
                id: "active-a",
                why: "closed on owner answer",
                reason: { reasonClass: "guarantee", referent: "owner-question/root-session:q1" },
                asked: Option.some({ ref: "root-session:q1", answered: Option.some({ answer: "Yes, drop active-a", at: T0 + 2_000_150, closes: Option.some("active-a") }) }),
              }),
              { actor: ROOT, now: T0 + 2_000_200 },
            )
            const decideRead = { statements: counts.statements, rowsRead: counts.rowsRead }

            reset()
            const hist = yield* store.history("commitment", "active-a")
            yield* store.run(
              Command.cases.reopen.make({
                id: "active-a",
                restored: Option.some({ reason: Option.some({ reasonClass: "dependency", referent: "commitment/active-b" }) }),
              }),
              { actor: ROOT, now: T0 + 2_000_250 },
            )
            const reopenRead = { statements: counts.statements, rowsRead: counts.rowsRead, historyLen: hist.length }

            reset()
            yield* store.run(
              Command.cases.decide.make({
                id: "active-a",
                why: "superseded by active unit work",
                reason: { reasonClass: "guarantee", referent: "unit/active-b" },
              }),
              { actor: ROOT, now: T0 + 2_000_300 },
            )
            const decideUnitRead = { statements: counts.statements, rowsRead: counts.rowsRead }

            // Equivalence property: stored snapshot after targeted writes MUST equal full-log replay from EMPTY.
            const full = yield* store.read
            const replayed = fold(EMPTY, yield* store.events)
            expect(full.commitments).toEqual(replayed.commitments)
            expect(full.handBacks).toEqual(replayed.handBacks)
            expect(full.words).toEqual(replayed.words)
            expect(full.invariants).toEqual(replayed.invariants)

            return { laneRead, deferRead, decideRead, reopenRead, decideUnitRead }
          }),
        )

      const small = yield* measure(10)
      const large = yield* measure(100)

      expect(large.laneRead.rowsRead).toBe(small.laneRead.rowsRead)
      expect(large.deferRead.rowsRead).toBe(small.deferRead.rowsRead)
      expect(large.decideRead.rowsRead).toBe(small.decideRead.rowsRead)
      expect(large.reopenRead.rowsRead).toBe(small.reopenRead.rowsRead)
      expect(large.reopenRead.historyLen).toBe(small.reopenRead.historyLen)
      expect(large.decideUnitRead.rowsRead).toBe(small.decideUnitRead.rowsRead)

      expect(large.laneRead.rowsRead).toBeLessThanOrEqual(20)
      expect(large.deferRead.rowsRead).toBeLessThanOrEqual(20)
      expect(large.decideRead.rowsRead).toBeLessThanOrEqual(20)
      expect(large.reopenRead.rowsRead).toBeLessThanOrEqual(20)
      expect(large.decideUnitRead.rowsRead).toBeLessThanOrEqual(20)
    }),
  )
})
