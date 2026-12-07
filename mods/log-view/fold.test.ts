// Executable laws for the deterministic log fold (S3).
//
// Imports the future product module `./fold.ts` so this file is red by missing
// module today. Uses today's pure status-table oracle (`tablesFromRows` from
// `mods/status/ledger/run-tables.ts` and `RunTable` from `mods/status/run-table.ts`).
// Note: `mods/orchestrate` holds unit-move rules (`unit-moves.ts`) and ledger row
// schemas (`ledger-store.ts`), while the pure status-table type and formatter live
// in `mods/status`; effectful `fromCalls` / `layer` and SQLite `record.ts` require
// live external processes/DBs and are therefore not used as the pure oracle.
import { describe, expect } from "bun:test"
import { Array as Arr, Effect, Match, Option, type Random, Schema } from "effect"
import { it } from "effect-bun-test"
import { below, generator } from "../../sim/runtime.ts"
import * as Seed from "../../sim/seed.ts"
import type { QueryAnswer } from "../orchestrate/ledger-store.ts"
import { tablesFromRows } from "../status/ledger/run-tables.ts"
import type { RunTable } from "../status/run-table.ts"
import * as Fold from "./fold.ts"
import type { CallRecord } from "./record.test.ts"

/** Minimal observable surface of folded state required by S3 laws (type-only declaration). */
export interface FoldState {
  readonly unknown: ReadonlyArray<CallRecord>
}

/** Expected module contract of `mods/log-view/fold.ts` (type-only declaration). */
export interface FoldContract {
  readonly EMPTY: FoldState
  readonly fold: (records: ReadonlyArray<CallRecord>) => FoldState
  readonly resume: (state: FoldState, rest: ReadonlyArray<CallRecord>) => FoldState
  readonly canonicalJson: (state: FoldState) => string
  readonly statusTables: (state: FoldState) => ReadonlyArray<RunTable>
}

const foldApi: FoldContract = Fold

type QueryRow = QueryAnswer["rows"][number]

interface UnitOracleState {
  readonly run: string
  readonly id: string
  readonly status: string
  readonly phase: string
  readonly round: number
  readonly head: string
  readonly landed: string
  readonly updatedAt: string
}

interface HandBackOracleRow {
  readonly run: string
  readonly unitId: string
  readonly round: number
  readonly verdict: string
}

interface VerificationOracleRow {
  readonly run: string
  readonly round: number
  readonly verdict: string
  readonly unitsJson: string
}

/**
 * ORACLE: pure reference tracker mirroring how today's ledger rows feed into
 * `mods/status/ledger/run-tables.ts` `tablesFromRows`, used ONLY to compute the
 * expected `RunTable[]` oracle for generated unit histories.
 */
const CellNull = Schema.TaggedStruct("CellNull", {})
const CellInt = Schema.TaggedStruct("CellInt", { value: Schema.Number })
const CellText = Schema.TaggedStruct("CellText", { value: Schema.String })

const cellText = (value: string): QueryRow[number] => CellText.make({ value })
const cellInt = (value: number): QueryRow[number] => CellInt.make({ value })
const cellOptText = (value: string): QueryRow[number] => {
  if (value === "") return CellNull.make({})
  return CellText.make({ value })
}

const statusOracleTables = (
  units: ReadonlyMap<string, UnitOracleState>,
  handBacks: ReadonlyArray<HandBackOracleRow>,
  verifications: ReadonlyArray<VerificationOracleRow>,
): ReadonlyArray<RunTable> => {
  const unitRows: Array<QueryRow> = [...units.values()].map((u) => [
    cellText(u.run),
    cellText(u.id),
    cellText(u.status),
    cellText(u.phase),
    cellInt(u.round),
    cellOptText(u.head),
    cellOptText(u.landed),
    cellText(u.updatedAt),
  ])
  const handBackRows: Array<QueryRow> = [...handBacks]
    .toReversed()
    .map((h) => [cellText(h.run), cellText(h.unitId), cellInt(h.round), cellText(h.verdict)])
  const verificationRows: Array<QueryRow> = [...verifications]
    .toReversed()
    .map((v) => [cellText(v.run), cellInt(v.round), cellText(v.verdict), cellText(v.unitsJson)])
  return tablesFromRows(unitRows, handBackRows, verificationRows)
}

const tsOf = (seq: number): string => {
  const mins = Math.floor(seq / 60) % 60
  const secs = seq % 60
  return `2026-12-06T23:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}Z`
}

const makeRec = (
  id: string,
  session: string,
  tool: string,
  action: string,
  input: Schema.Json,
  result: Schema.Json,
  when: string,
  parent: Option.Option<string> = Option.none(),
): CallRecord => ({
  id,
  who: Option.match(parent, {
    onNone: () => ({ session }),
    onSome: (p) => ({ session, parent: p }),
  }),
  what: { tool, action },
  input,
  result,
  when,
})

const unitKey = (run: string, unit: string): string => `${run}/${unit}`

interface GeneratedHistory {
  readonly records: ReadonlyArray<CallRecord>
  readonly expectedTables: ReadonlyArray<RunTable>
}

/**
 * Generates a realistic multi-kind record history covering:
 * lane, start, hand-back, verdict, land, queue edits, questions asked/answered/dismissed,
 * and commitments, alongside the pure status-table oracle for the same unit moves.
 */
const genHistory = (random: Random.Random, run: string, unitNames: ReadonlyArray<string>, session: string, baseSeq: number): GeneratedHistory => {
  const records: Array<CallRecord> = []
  const units = new Map<string, UnitOracleState>()
  const handBacks: Array<HandBackOracleRow> = []
  const verifications: Array<VerificationOracleRow> = []
  let seq = baseSeq

  const nextWhen = (): string => {
    seq += 1
    return tsOf(seq)
  }

  for (const unit of unitNames) {
    const tLane = nextWhen()
    records.push(
      makeRec(
        `rec_${session}_lane_${unit}_${seq}`,
        session,
        "orchestrate",
        "lane",
        { run, unit },
        { ok: true, run, unit, path: `/lanes/${unit}` },
        tLane,
      ),
    )
    units.set(unitKey(run, unit), {
      run,
      id: unit,
      status: "open",
      phase: "new",
      round: 0,
      head: "",
      landed: "",
      updatedAt: tLane,
    })

    const mode = below(random, 4)
    if (mode === 0) continue

    const tStart = nextWhen()
    records.push(
      makeRec(
        `rec_${session}_start_${unit}_${seq}`,
        session,
        "orchestrate",
        "start",
        { run, unit, role: "implementor", round: 1 },
        { ok: true, child: `ses_imp_${unit}` },
        tStart,
      ),
    )
    units.set(unitKey(run, unit), {
      run,
      id: unit,
      status: "open",
      phase: "implement",
      round: 1,
      head: "",
      landed: "",
      updatedAt: tStart,
    })

    const tHb = nextWhen()
    const hbKind = Match.value(below(random, 3)).pipe(
      Match.when(0, () => "blocked"),
      Match.orElse(() => "ready"),
    )
    const nextPhase = Match.value(hbKind).pipe(
      Match.when("blocked", () => "blocked"),
      Match.orElse(() => "verify"),
    )
    records.push(
      makeRec(
        `rec_${session}_hb_${unit}_${seq}`,
        `ses_imp_${unit}`,
        "orchestrate",
        "hand-back",
        { run, unit, role: "implementor", round: 1, state: hbKind, head: `sha_${unit}_r1` },
        { ok: true },
        tHb,
        Option.some(session),
      ),
    )
    units.set(unitKey(run, unit), {
      run,
      id: unit,
      status: "open",
      phase: nextPhase,
      round: 1,
      head: `sha_${unit}_r1`,
      landed: "",
      updatedAt: tHb,
    })

    if (hbKind === "blocked" || mode === 1) continue

    const tVerdict = nextWhen()
    const accepted = mode >= 2
    const verdict = Match.value(accepted).pipe(
      Match.when(true, () => "accepted"),
      Match.orElse(() => "changes"),
    )
    records.push(
      makeRec(
        `rec_${session}_verdict_${unit}_${seq}`,
        `ses_ver_${unit}`,
        "orchestrate",
        "verdict",
        { run, units: [unit], round: 1, verdict, head: `sha_${unit}_r1` },
        { ok: true, verdict },
        tVerdict,
        Option.some(session),
      ),
    )
    verifications.push({ run, round: 1, verdict, unitsJson: `["${unit}"]` })
    handBacks.push({ run, unitId: unit, round: 1, verdict })
    units.set(unitKey(run, unit), {
      run,
      id: unit,
      status: Match.value(accepted).pipe(
        Match.when(true, () => "accepted"),
        Match.orElse(() => "open"),
      ),
      phase: Match.value(accepted).pipe(
        Match.when(true, () => "verify"),
        Match.orElse(() => "implement"),
      ),
      round: Match.value(accepted).pipe(
        Match.when(true, () => 1),
        Match.orElse(() => 2),
      ),
      head: `sha_${unit}_r1`,
      landed: "",
      updatedAt: tVerdict,
    })

    if (mode === 3 && accepted) {
      const tLand = nextWhen()
      records.push(
        makeRec(
          `rec_${session}_land_${unit}_${seq}`,
          session,
          "orchestrate",
          "land",
          { run, units: [unit], head: `sha_${unit}_r1`, pushed: `main_${seq}` },
          { ok: true, landed: [{ unit, head: `sha_${unit}_r1` }] },
          tLand,
        ),
      )
      units.set(unitKey(run, unit), {
        run,
        id: unit,
        status: "landed",
        phase: "verify",
        round: 1,
        head: `sha_${unit}_r1`,
        landed: `main_${seq}`,
        updatedAt: tLand,
      })
    }
  }

  // Queue edits (set, upsert, remove)
  records.push(
    makeRec(
      `rec_${session}_q_set_${seq}`,
      session,
      "queue",
      "set",
      { session, items: [{ id: `${session}-q1`, text: "Run checks", state: "next", owner: "agent" }] },
      { ok: true },
      nextWhen(),
    ),
    makeRec(
      `rec_${session}_q_upsert_${seq}`,
      session,
      "queue",
      "upsert",
      { session, items: [{ id: `${session}-q2`, text: "Ship release", state: "running", owner: "agent" }] },
      { ok: true },
      nextWhen(),
    ),
    makeRec(
      `rec_${session}_q_remove_${seq}`,
      session,
      "queue",
      "remove",
      { session, ids: [`${session}-q1`] },
      { ok: true },
      nextWhen(),
    ),
  )

  // Questions asked, answered, and dismissed
  records.push(
    makeRec(
      `rec_${session}_ask_1_${seq}`,
      session,
      "ask_user_async",
      "ask",
      { id: `${session}-ask-1`, question: "Approve deploy?" },
      { ok: true, id: `${session}-ask-1` },
      nextWhen(),
    ),
    makeRec(
      `rec_${session}_ans_1_${seq}`,
      session,
      "ask_user_async",
      "answer",
      { id: `${session}-ask-1`, answer: "yes" },
      { ok: true },
      nextWhen(),
    ),
    makeRec(
      `rec_${session}_ask_2_${seq}`,
      session,
      "ask_user_async",
      "ask",
      { id: `${session}-ask-2`, question: "Need docs?" },
      { ok: true, id: `${session}-ask-2` },
      nextWhen(),
    ),
    makeRec(
      `rec_${session}_dismiss_2_${seq}`,
      session,
      "ask_user_async",
      "dismiss",
      { id: `${session}-ask-2` },
      { ok: true },
      nextWhen(),
    ),
  )

  // Commitments (add, decide)
  records.push(
    makeRec(
      `rec_${session}_commit_add_${seq}`,
      session,
      "commitments",
      "add",
      { run, parts: [{ id: `${session}-c1`, title: "Keep invariant green" }] },
      { ok: true, ids: [`${session}-c1`] },
      nextWhen(),
    ),
    makeRec(
      `rec_${session}_commit_decide_${seq}`,
      session,
      "commitments",
      "decide",
      { id: `${session}-c1`, reason: "verified by spec" },
      { ok: true },
      nextWhen(),
    ),
  )

  return {
    records,
    expectedTables: statusOracleTables(units, handBacks, verifications),
  }
}

const interleave = (
  random: Random.Random,
  left: ReadonlyArray<CallRecord>,
  right: ReadonlyArray<CallRecord>,
): ReadonlyArray<CallRecord> => {
  const out: Array<CallRecord> = []
  let i = 0
  let j = 0
  while (i < left.length || j < right.length) {
    const takeLeft = j >= right.length || (i < left.length && below(random, 2) === 0)
    const next = Match.value(takeLeft).pipe(
      Match.when(true, () => {
        const item = Arr.get(left, i)
        i += 1
        return item
      }),
      Match.orElse(() => {
        const item = Arr.get(right, j)
        j += 1
        return item
      }),
    )
    if (Option.isSome(next)) out.push(next.value)
  }
  return out
}

describe("log-view fold laws (S3)", () => {
  Seed.simulationTest(
    "fold is deterministic: identical record histories produce byte-identical canonical state",
    Effect.sync(() => {
      const random = generator("log-view-fold-det")
      const { records } = genHistory(random, "run-det", ["unit-a", "unit-b", "unit-c"], "ses_root_det", 0)

      const first = foldApi.canonicalJson(foldApi.fold(records))
      const second = foldApi.canonicalJson(foldApi.fold([...records]))
      expect(first).toBe(second)
      expect(first.length).toBeGreaterThan(2)
    }),
  )

  Seed.simulationTest(
    "fold is incremental (the cursor law): fold(all) equals resume(fold(prefix), rest) for every split",
    Effect.sync(() => {
      const random = generator("log-view-fold-cursor")
      const { records } = genHistory(random, "run-cur", ["unit-1", "unit-2", "unit-3"], "ses_root_cur", 10)
      const fullBytes = foldApi.canonicalJson(foldApi.fold(records))

      expect(foldApi.canonicalJson(foldApi.resume(foldApi.EMPTY, records))).toBe(fullBytes)

      for (let split = 0; split <= records.length; split += 1) {
        const prefix = records.slice(0, split)
        const rest = records.slice(split)
        const resumed = foldApi.resume(foldApi.fold(prefix), rest)
        expect(foldApi.canonicalJson(resumed)).toBe(fullBytes)
      }
    }),
  )

  Seed.simulationTest(
    "records from different sessions touching disjoint units commute across interleavings",
    Effect.sync(() => {
      const random = generator("log-view-fold-commute")
      const streamA = genHistory(random, "run-shared", ["unit-alpha-1", "unit-alpha-2"], "ses_A", 0).records
      const streamB = genHistory(random, "run-shared", ["unit-beta-1", "unit-beta-2"], "ses_B", 100).records

      const bytesAB = foldApi.canonicalJson(foldApi.fold([...streamA, ...streamB]))
      const bytesBA = foldApi.canonicalJson(foldApi.fold([...streamB, ...streamA]))
      expect(bytesAB).toBe(bytesBA)

      for (let trial = 0; trial < 10; trial += 1) {
        const mixed = interleave(random, streamA, streamB)
        expect(foldApi.canonicalJson(foldApi.fold(mixed))).toBe(bytesAB)
      }
    }),
  )

  Seed.simulationTest(
    "deleting the cache and rebuilding from records gives byte-identical state",
    Effect.sync(() => {
      const random = generator("log-view-fold-rebuild")
      const { records } = genHistory(random, "run-cache", ["unit-x", "unit-y"], "ses_cache", 20)

      // ORACLE: tiny pure in-test cache map standing in for the cross-session kernel store.
      const cache = new Map<string, FoldState>()
      cache.set("run-cache", foldApi.EMPTY)
      for (const rec of records) {
        const prev = Option.getOrElse(Option.fromUndefinedOr(cache.get("run-cache")), () => foldApi.EMPTY)
        cache.set("run-cache", foldApi.resume(prev, [rec]))
      }

      const cached = Option.getOrElse(Option.fromUndefinedOr(cache.get("run-cache")), () => foldApi.EMPTY)
      const beforeDeleteBytes = foldApi.canonicalJson(cached)

      // Delete the cache completely and rebuild deterministically from the record log.
      cache.delete("run-cache")
      expect(cache.has("run-cache")).toBe(false)

      const rebuilt = foldApi.fold(records)
      cache.set("run-cache", rebuilt)
      expect(foldApi.canonicalJson(rebuilt)).toBe(beforeDeleteBytes)
    }),
  )

  it.effect("an unknown record kind is kept and ignored, never fatal (mixed versions)", () =>
    Effect.sync(() => {
      const random = generator("log-view-fold-unknown")
      const { records } = genHistory(random, "run-v", ["unit-known"], "ses_v", 50)
      const futureA = makeRec(
        "rec_future_1",
        "ses_v",
        "future_plugin_v9",
        "teleport",
        { warp: 9, nested: [1, 2, 3] },
        { arrived: true },
        "2026-12-06T23:55:00Z",
      )
      const futureB = makeRec(
        "rec_future_2",
        "ses_v",
        "orchestrate",
        "unknown_action_v9",
        { extra: "payload" },
        { ok: true },
        "2026-12-06T23:56:00Z",
      )

      const withUnknown: ReadonlyArray<CallRecord> = [futureA, ...records, futureB]
      const knownOnlyState = foldApi.fold(records)
      const mixedState = foldApi.fold(withUnknown)

      expect(mixedState.unknown).toEqual([futureA, futureB])
      expect(foldApi.statusTables(mixedState)).toEqual(foldApi.statusTables(knownOnlyState))

      // Cursor law holds even when unknown records sit across the split boundary.
      const resumed = foldApi.resume(foldApi.fold(withUnknown.slice(0, 3)), withUnknown.slice(3))
      expect(foldApi.canonicalJson(resumed)).toBe(foldApi.canonicalJson(mixedState))
    }),
  )

  Seed.simulationTest(
    "the status table of the fold equals today's RunTable oracle (mods/status/ledger/run-tables.ts tablesFromRows)",
    Effect.sync(() => {
      const random = generator("log-view-fold-status-oracle")
      for (let trial = 0; trial < 15; trial += 1) {
        const history = genHistory(random, `run-${trial}`, ["unit-alpha", "unit-beta", "unit-gamma"], `ses_oracle_${trial}`, trial * 20)
        const state = foldApi.fold(history.records)
        expect(foldApi.statusTables(state)).toEqual(history.expectedTables)
      }
    }),
  )
})
