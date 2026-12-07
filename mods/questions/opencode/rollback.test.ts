// Roll-back law for the questions OpenCode store (I-2): the installed questions plugin (mods aeea1644) decodes and
// rewrites session:<id> without `lastAskedAt` and `asks`. Over generated sequences of candidate writes, installed
// writes, installed removes and candidate reads, every surviving row's `lastAskedAt` and `asks` read back as last
// written by the candidate, a question or session the installed writer removed never comes back from the side store,
// and a store only the installed writer ever wrote behaves as at the base.
import { describe, expect } from "bun:test"
import { Array as Arr, Context, Effect, Equal, Layer, Option, Record as Rec, Schema } from "effect"
import * as Seed from "../../../sim/seed.ts"
import { asksOf, EMPTY, lastAskedOf, type Row, type Sheet } from "../question.ts"
import { QuestionStore } from "../service.ts"
import { keyOf, layer, PREFIX, reaskKeyOf, type Storage } from "./store.ts"

const DAY = 86_400_000
const BASE_TIME = Date.parse("2026-12-01T12:00:00Z")

const decodeRev = Schema.decodeUnknownOption(Schema.Struct({ rev: Schema.Number }))

/** In-memory storage matching the fork's KV (get, setIf, remove, scan), shared by candidate and installed. */
const makeStorage = (entries: Map<string, Schema.Json>): Storage => ({
  get: (key) => Effect.sync(() => entries.get(key)),
  setIf: (key, value, rev) =>
    Effect.sync(() => {
      const storedRev = Option.map(Option.fromUndefinedOr(entries.get(key)), (stored) =>
        Option.getOrElse(Option.map(decodeRev(stored), (each) => each.rev), () => 0),
      )
      if (!Equal.equals(storedRev, Option.fromUndefinedOr(rev))) return false
      entries.set(key, value)
      return true
    }),
  remove: (key) => Effect.sync(() => void entries.delete(key)),
  scan: ({ prefix, after, limit }) =>
    Effect.sync(() => {
      const keys = [...entries.keys()]
        .filter((key) => key.startsWith(prefix) && Option.match(Option.fromUndefinedOr(after), { onNone: () => true, onSome: (cursor) => key > cursor }))
        .toSorted()
      const cap = Option.getOrElse(Option.fromUndefinedOr(limit), () => keys.length)
      const page = keys.slice(0, cap)
      const last = page.at(-1)
      return Option.match(Option.filter(Option.fromUndefinedOr(last), () => page.length < keys.length), {
        onNone: () => ({ entries: page.map((key) => ({ key })) }),
        onSome: (next) => ({ entries: page.map((key) => ({ key })), next }),
      })
    }),
})

/** The installed pair's (mods aeea1644) rowJson: strips `lastAskedAt` and `asks`, writes only session:<id>. */
const installedRowJson = (row: Row): InstalledRow => {
  const core: InstalledRow = {
    id: row.id,
    sessionID: row.sessionID,
    question: row.question,
    assume: row.assume,
    askedAt: row.askedAt,
  }
  const withHeader: InstalledRow = Option.match(Option.fromUndefinedOr(row.header), {
    onNone: (): InstalledRow => core,
    onSome: (header): InstalledRow => ({ ...core, header }),
  })
  return Option.match(Option.fromUndefinedOr(row.answered), {
    onNone: (): InstalledRow => withHeader,
    onSome: (answered): InstalledRow => {
      const ans = Option.match(Option.fromUndefinedOr(answered.dismissed), {
        onNone: () => ({ answer: answered.answer, delivery: answered.delivery }),
        onSome: (dismissed) => ({ answer: answered.answer, delivery: answered.delivery, dismissed }),
      })
      return { ...withHeader, answered: ans }
    },
  })
}

const InstalledRow = Schema.Struct({
  id: Schema.String,
  sessionID: Schema.String,
  question: Schema.String,
  header: Schema.optionalKey(Schema.String),
  assume: Schema.String,
  askedAt: Schema.Number,
  answered: Schema.optionalKey(
    Schema.Struct({
      answer: Schema.String,
      delivery: Schema.String,
      dismissed: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
})
type InstalledRow = typeof InstalledRow.Type

const InstalledSheet = Schema.Struct({
  next: Schema.Number,
  rows: Schema.Array(InstalledRow),
  rev: Schema.optionalKey(Schema.Number),
})

const decodeInstalled = Schema.decodeUnknownEffect(InstalledSheet)

const installedRead = (storage: Storage, sessionID: string) =>
  Effect.gen(function* () {
    const raw = Option.fromUndefinedOr(yield* storage.get(keyOf(sessionID)))
    if (Option.isNone(raw)) return EMPTY
    const sheet = yield* Effect.orDie(decodeInstalled(raw.value))
    return { ...sheet, rev: Option.getOrElse(Option.fromUndefinedOr(sheet.rev), () => 0) }
  })

const installedWriteIf = (storage: Storage, sessionID: string, sheet: Sheet, rev: Option.Option<number>) => {
  const payload = (nextRev: number): Schema.Json => ({ next: sheet.next, rows: sheet.rows.map(installedRowJson), rev: nextRev })
  return Option.match(rev, {
    onNone: () => storage.setIf(keyOf(sessionID), payload(1)),
    onSome: (read) => storage.setIf(keyOf(sessionID), payload(read + 1), read),
  })
}

const seededRandom = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state / 4_294_967_296
  }
}

const pick = <A,>(random: () => number, items: ReadonlyArray<A>, fallback: A): A =>
  Option.getOrElse(Arr.get(items, Math.floor(random() * items.length)), () => fallback)

const makeRow = (id: string, sessionID: string, askedAt: number): Row => ({
  id,
  sessionID,
  question: `Question ${id}?`,
  assume: "yes",
  askedAt,
})

const openStore = (storage: Storage) =>
  Effect.scoped(Effect.map(Layer.build(layer(storage)), (ctx) => Context.get(ctx, QuestionStore)))

interface Model {
  readonly present: boolean
  readonly next: number
  readonly rows: ReadonlyArray<Row>
  readonly rev: Option.Option<number>
}

const candidateStep = (store: QuestionStore["Service"], sid: string, random: () => number, model: Model, clock: number) =>
  Effect.gen(function* () {
    const sub = Math.floor(random() * 3)
    let next = model.next
    let rows = model.rows
    if (sub === 0 || rows.length === 0) {
      const id = `q${next}`
      next += 1
      rows = [...rows, makeRow(id, sid, clock)]
    } else if (sub === 1) {
      const target = pick(random, rows, rows[0])
      rows = rows.map((each): Row => {
        if (each.id !== target.id) return each
        return { ...each, lastAskedAt: clock + DAY, asks: asksOf(each) + 1 }
      })
    } else {
      const target = pick(random, rows, rows[0])
      rows = rows.filter((each) => each.id !== target.id)
    }
    const wrote = yield* store.writeIf(sid, { next, rows }, model.rev)
    expect(wrote).toBe(true)
    return { present: true, next, rows, rev: Option.some(Option.getOrElse(model.rev, () => 0) + 1) }
  })

const installedStep = (storage: Storage, sid: string, random: () => number, model: Model, clock: number, step: number) =>
  Effect.gen(function* () {
    const cur = yield* installedRead(storage, sid)
    const curRev = Option.fromUndefinedOr(cur.rev)
    const sub = Math.floor(random() * 3)
    let instRows: ReadonlyArray<Row> = cur.rows
    let instNext = cur.next
    let modelRows = model.rows
    let modelNext = model.next

    if (sub === 0 && cur.rows.length > 0) {
      const target = pick(random, cur.rows, cur.rows[0])
      const answered = { answer: `ans-${step}`, delivery: `d${step}` }
      instRows = cur.rows.map((each): Row => {
        if (each.id !== target.id) return each
        return { ...each, answered }
      })
      modelRows = model.rows.map((each): Row => {
        if (each.id !== target.id) return each
        return { ...each, answered }
      })
    } else if (sub === 1 && cur.rows.length > 0) {
      const target = pick(random, cur.rows, cur.rows[0])
      instRows = cur.rows.filter((each) => each.id !== target.id)
      modelRows = model.rows.filter((each) => each.id !== target.id)
    } else {
      const id = `q${instNext}`
      instNext += 1
      const row = makeRow(id, sid, clock)
      instRows = [...cur.rows, row]
      modelRows = [...model.rows, row]
      modelNext = instNext
    }

    const wrote = yield* installedWriteIf(storage, sid, { next: instNext, rows: instRows }, curRev)
    expect(wrote).toBe(true)
    return { present: true, next: modelNext, rows: modelRows, rev: Option.some(Option.getOrElse(curRev, () => 0) + 1) }
  })

const checkCandidateRead = (store: QuestionStore["Service"], sid: string, model: Model) =>
  Effect.gen(function* () {
    const got = yield* store.read(sid)
    const listed = yield* store.sessions
    const expectedSessions = Arr.filter([sid], () => model.present)
    expect(listed).toEqual(expectedSessions)
    expect(got.rows.map((each) => each.id)).toEqual(model.rows.map((each) => each.id))
    const gotById = Object.fromEntries(got.rows.map((each) => [each.id, each]))
    for (const expected of model.rows) {
      const actual = Option.getOrThrow(Rec.get(gotById, expected.id))
      expect(actual.lastAskedAt).toBe(expected.lastAskedAt)
      expect(actual.asks).toBe(expected.asks)
      expect(lastAskedOf(actual)).toBe(lastAskedOf(expected))
      expect(asksOf(actual)).toBe(asksOf(expected))
    }
  })

const runSeed = (seed: number) =>
  Effect.gen(function* () {
    const random = seededRandom(seed)
    const entries = new Map<string, Schema.Json>()
    const storage = makeStorage(entries)
    const store = yield* openStore(storage)
    const sid = "ses_mix"
    let model: Model = { present: false, next: 1, rows: [], rev: Option.none() }
    let clock = BASE_TIME

    for (let step = 0; step < 30; step++) {
      clock += 3_600_000
      const op = Math.floor(random() * 6)
      if (op <= 1) {
        model = yield* candidateStep(store, sid, random, model, clock)
      } else if (op <= 3) {
        model = yield* installedStep(storage, sid, random, model, clock, step)
      } else if (op === 4) {
        yield* storage.remove(keyOf(sid))
        model = { present: false, next: 1, rows: [], rev: Option.none() }
      } else {
        yield* checkCandidateRead(store, sid, model)
      }
    }

    const finalGot = yield* store.read(sid)
    expect(finalGot.rows.map((each) => [each.id, each.lastAskedAt, each.asks])).toEqual(
      model.rows.map((each) => [each.id, each.lastAskedAt, each.asks]),
    )
    const sessionKeys = [...entries.keys()].flatMap((key) =>
      Option.toArray(Option.map(Option.liftPredicate(key, (each) => each.startsWith(PREFIX)), (each) => each.slice(PREFIX.length))),
    )
    expect(yield* store.sessions).toEqual(sessionKeys.toSorted())
  })

describe("questions opencode store roll-back law (I-2)", () => {
  Seed.simulationTest(
    "over generated sequences of candidate writes, installed writes, installed removes and candidate reads, lastAskedAt and asks survive and removed rows never return",
    Effect.gen(function* () {
      for (let seed = 1; seed <= 80; seed++) yield* runSeed(seed)
    }),
  )

  Seed.simulationTest(
    "a store only the installed pair ever wrote behaves as at the base",
    Effect.gen(function* () {
      const entries = new Map<string, Schema.Json>()
      const storage = makeStorage(entries)
      const askedAt = BASE_TIME
      const wrote = yield* installedWriteIf(storage, "ses_inst", { next: 2, rows: [makeRow("q1", "ses_inst", askedAt)] }, Option.none())
      expect(wrote).toBe(true)

      const store = yield* openStore(storage)
      const got = yield* store.read("ses_inst")
      expect(got.rows).toHaveLength(1)
      const q1 = Option.getOrThrow(Arr.head(got.rows))
      expect(q1.lastAskedAt).toBeUndefined()
      expect(q1.asks).toBeUndefined()
      expect(lastAskedOf(q1)).toBe(askedAt)
      expect(asksOf(q1)).toBe(1)
    }),
  )

  Seed.simulationTest(
    "UE: a corrupt reask side key fails QuestionsUnreadable on read, and replace overwrites it without needing rev (with or without storage.set) so reads, writeIf and installed writes all work afterwards",
    Effect.gen(function* () {
      for (const withSet of [false, true]) {
        const entries = new Map<string, Schema.Json>()
        const base = makeStorage(entries)
        const storage: Storage = Option.match(Option.liftPredicate(withSet, Boolean), {
          onNone: () => base,
          onSome: (): Storage => ({ ...base, set: (key, value) => Effect.sync(() => void entries.set(key, value)) }),
        })
        const store = yield* openStore(storage)
        const sid = "ses_corrupt"
        const q1: Row = { ...makeRow("q1", sid, BASE_TIME), lastAskedAt: BASE_TIME + DAY, asks: 2 }
        expect(yield* store.writeIf(sid, { next: 2, rows: [q1] }, Option.none())).toBe(true)

        // Corrupt the side key while keeping session:<id> valid (installed still reads it fine).
        entries.set(reaskKeyOf(sid), { rev: "x", rows: 5 })
        const instBefore = yield* installedRead(storage, sid)
        expect(instBefore.rows.map((row) => row.id)).toEqual(["q1"])

        const failed = yield* Effect.flip(store.read(sid))
        expect(failed._tag).toBe("QuestionsUnreadable")

        // Way out (same as QueueStore.write): replace overwrites without knowing rev.
        const healed: Row = { ...makeRow("q1", sid, BASE_TIME), lastAskedAt: BASE_TIME + 2 * DAY, asks: 3 }
        yield* store.replace(sid, { next: 2, rows: [healed] })

        const after = yield* store.read(sid)
        expect(after.rows).toEqual([healed])
        const rev = Option.fromUndefinedOr(after.rev)
        expect(Option.isSome(rev)).toBe(true)

        // Subsequent candidate writeIf and installed writeIf both keep working.
        const q2 = makeRow("q2", sid, BASE_TIME + 3 * DAY)
        expect(yield* store.writeIf(sid, { next: 3, rows: [healed, q2] }, rev)).toBe(true)
        const instSheet = yield* installedRead(storage, sid)
        expect(yield* installedWriteIf(storage, sid, instSheet, Option.fromUndefinedOr(instSheet.rev))).toBe(true)
        const finalRead = yield* store.read(sid)
        const finalQ1 = Option.getOrThrow(Arr.findFirst(finalRead.rows, (row) => row.id === "q1"))
        expect(finalQ1.lastAskedAt).toBe(BASE_TIME + 2 * DAY)
        expect(finalQ1.asks).toBe(3)
      }
    }),
  )
})
