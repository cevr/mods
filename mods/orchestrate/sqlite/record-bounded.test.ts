// Law 2a (SQLite record seam): the cost of lane, defer and decide writes does not grow with the number of
// past runs, landed/decided commitments, routed hand-backs or event log rows. Measured by counting rows read
// at the SQLite query boundary for N and 10N, plus an equivalence property against full-log replay.
import { Database } from "bun:sqlite"
import { describe, expect } from "bun:test"
import { Array as Arr, Effect, Option, Result } from "effect"
import { it } from "effect-bun-test"
import { scratch as scratchDir } from "../../../tests/scratch.ts"
import { Command, EMPTY, fold } from "../record.ts"
import { make, MIGRATIONS } from "./record.ts"

const T0 = 1_800_000_000_000
const ROOT = { id: "root-session", role: "root" as const }

interface Counters {
  statements: number
  rowsRead: number
  sqls: Array<string>
}

/** Opens a scratch SQLite commitment record DB migrated to the current schema, wrapped with query counters. */
const openCounted = (file: string) => {
  const db = new Database(file, { create: true })
  db.run("PRAGMA foreign_keys = ON")
  db.run("PRAGMA journal_mode = WAL")
  for (const statements of MIGRATIONS) for (const sql of statements) db.run(sql)
  db.run(`PRAGMA user_version = ${MIGRATIONS.length}`)

  const counts: Counters = { statements: 0, rowsRead: 0, sqls: [] }
  const rawQuery = db.query.bind(db)
  const wrapped = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "query") {
        return (sql: string) => {
          const stmt = rawQuery(sql)
          return new Proxy(stmt, {
            get(sTarget, sProp, sReceiver) {
              if (sProp === "all") {
                return (...args: ReadonlyArray<unknown>) => {
                  counts.statements += 1
                  counts.sqls.push(sql)
                  const out = (sTarget.all as (...a: ReadonlyArray<unknown>) => Array<unknown>)(...args)
                  counts.rowsRead += out.length
                  return out
                }
              }
              if (sProp === "get") {
                return (...args: ReadonlyArray<unknown>) => {
                  counts.statements += 1
                  counts.sqls.push(sql)
                  const out = (sTarget.get as (...a: ReadonlyArray<unknown>) => unknown)(...args)
                  counts.rowsRead += out === null || out === undefined ? 0 : 1
                  return out
                }
              }
              if (sProp === "run") {
                return (...args: ReadonlyArray<unknown>) => {
                  counts.statements += 1
                  counts.sqls.push(sql)
                  return (sTarget.run as (...a: ReadonlyArray<unknown>) => unknown)(...args)
                }
              }
              return Reflect.get(sTarget, sProp, sReceiver)
            },
          })
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })

  const reset = () => {
    counts.statements = 0
    counts.rowsRead = 0
    counts.sqls = []
  }

  return { db, store: make(wrapped, Option.none()), counts, reset }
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
      const hbId = Arr.head([...hb.snapshot.handBacks.keys()].sort((a, b) => b - a))
      if (Option.isSome(hbId)) {
        yield* store.run(Command.cases.route.make({ handBack: hbId.value, as: "routed" }), { actor: { id: `root-${i}`, role: "root" }, now: at + 200 })
      }
      yield* store.run(
        Command.cases.pass.make({ onMain: [head], gone: [], root: Option.none() }),
        { actor: { id: "orchestrate-pass", role: "plugin" }, now: at + 300 },
      )
    }
    // Two open commitments in the current run.
    yield* store.run(
      Command.cases.lane.make({ run: "current", unit: "active-dep", startHead: Option.none(), path: Option.some("/scratch/.work/repo/active-dep") }),
      { actor: ROOT, now: T0 + 1_000_000 },
    )
    yield* store.run(
      Command.cases.lane.make({ run: "current", unit: "active-target", startHead: Option.none(), path: Option.some("/scratch/.work/repo/active-target") }),
      { actor: ROOT, now: T0 + 1_001_000 },
    )
  })

describe("SqliteRecord bounded cost (Law 2a)", () => {
  it.scopedLive("lane, defer and decide read O(1) rows regardless of N vs 10N past runs, units and event log rows", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => scratchDir("record-bounded-")),
        (d) => Effect.sync(() => d[Symbol.dispose]()),
      )

      const measure = (pastCount: number) =>
        Effect.gen(function* () {
          const opened = openCounted(`${dir.path}/store-${pastCount}.db`)
          try {
            yield* seedHistory(opened.store, pastCount)

            opened.reset()
            yield* opened.store.run(
              Command.cases.lane.make({ run: "current", unit: "new-lane-unit", startHead: Option.some("b".repeat(40)), path: Option.some("/scratch/.work/repo/new-lane-unit") }),
              { actor: ROOT, now: T0 + 2_000_000 },
            )
            const laneRead = opened.counts.rowsRead

            opened.reset()
            yield* opened.store.run(
              Command.cases.defer.make({
                id: "new-lane-unit",
                reason: { reasonClass: "dependency", referent: "commitment/active-dep" },
                observed: Option.none(),
                asked: Option.none(),
              }),
              { actor: ROOT, now: T0 + 2_001_000 },
            )
            const deferRead = opened.counts.rowsRead

            opened.reset()
            yield* opened.store.run(
              Command.cases.decide.make({
                id: "new-lane-unit",
                why: "settled by owner",
                reason: { reasonClass: "guarantee", referent: `owner-question/${ROOT.id}:q1` },
                asked: Option.some({ ref: `${ROOT.id}:q1`, answered: Option.some({ answer: "Yes, drop new-lane-unit", at: T0 + 2_001_500 }) }),
              }),
              { actor: ROOT, now: T0 + 2_002_000 },
            )
            const decideRead = opened.counts.rowsRead

            // Verify persisted state equals full-log replay after targeted writes.
            const snapshot = yield* opened.store.read
            const events = yield* opened.store.events
            const replayed = fold(EMPTY, events)
            expect(snapshot.commitments).toEqual(replayed.commitments)
            expect(snapshot.handBacks).toEqual(replayed.handBacks)

            return { laneRead, deferRead, decideRead }
          } finally {
            opened.db.close()
          }
        })

      const small = yield* measure(15)
      const large = yield* measure(150)

      // Constant bound independent of 10x past runs, commitments, hand-backs and event rows.
      expect(large.laneRead).toBe(small.laneRead)
      expect(large.deferRead).toBe(small.deferRead)
      expect(large.decideRead).toBe(small.decideRead)
      expect(large.laneRead).toBeLessThanOrEqual(20)
      expect(large.deferRead).toBeLessThanOrEqual(20)
      expect(large.decideRead).toBeLessThanOrEqual(20)
    }),
  )
})
