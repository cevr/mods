// The OpenCode QuestionStore over a stand-in storage: a sorted map that pages
// its scans one key at a time, as the host's key-value table pages by `next`.
import { expect, test } from "bun:test"
import { Context, Effect, Equal, Layer, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import { simulationTest } from "../../../sim/seed.ts"
import { storeLaws } from "../laws.ts"
import { Row } from "../question.ts"
import { QuestionStore } from "../service.ts"
import { keyOf, layer, reaskKeyOf, type Storage } from "./store.ts"

const decodeRow = Schema.decodeUnknownSync(Row)
const decodeRev = Schema.decodeUnknownOption(Schema.Struct({ rev: Schema.Number }))

const storage = (entries: Map<string, Schema.Json>): Storage => ({
  get: (key) => Effect.sync(() => entries.get(key)),
  setIf: (key, value, rev) =>
    Effect.sync(() => {
      // As the fork's KV.setIf: over the stored `rev` (none counts as 0), or with no rev only into an absent key.
      const storedRev = Option.map(Option.fromUndefinedOr(entries.get(key)), (stored) => Option.getOrElse(Option.map(decodeRev(stored), (each) => each.rev), () => 0))
      if (!Equal.equals(storedRev, Option.fromUndefinedOr(rev))) return false
      entries.set(key, value)
      return true
    }),
  remove: (key) => Effect.sync(() => void entries.delete(key)),
  scan: ({ prefix, after, limit }) =>
    Effect.sync(() => {
      const keys = [...entries.keys()].filter((key) => key.startsWith(prefix) && (after === undefined || key > after)).toSorted()
      const page = keys.slice(0, Math.min(limit ?? keys.length, 1))
      const last = page.at(-1)
      return { entries: page.map((key) => ({ key })), ...(page.length < keys.length && last !== undefined ? { next: last } : {}) }
    }),
})

storeLaws(
  "the OpenCode storage",
  Effect.sync(() => {
    const entries = new Map<string, Schema.Json>()
    return {
      layer: layer(storage(entries)),
      spoil: (sessionID) => Effect.sync(() => void entries.set(keyOf(sessionID), { next: "one", rows: 3 })),
    }
  }),
)

test("only the session keys are listed, not other keys the plugin keeps", async () => {
  const entries = new Map<string, Schema.Json>([
    ["other", 1],
    [keyOf("ses_a"), { next: 1, rows: [] }],
  ])
  expect(await Effect.runPromise(QuestionStore.use((store) => store.sessions).pipe(Effect.provide(layer(storage(entries)))))).toEqual(["ses_a"])
})

test("a sheet is stored as plain JSON, with no undefined fields", async () => {
  const entries = new Map<string, Schema.Json>()
  await Effect.runPromise(
    QuestionStore.use((store) =>
      store.writeIf("ses_a", { next: 2, rows: [{ id: "q1", sessionID: "ses_a", question: "Port?", header: undefined, options: [{ label: "a", description: undefined }], assume: "a", askedAt: 1 }] }, Option.none()),
    ).pipe(Effect.provide(layer(storage(entries)))),
  )
  expect(JSON.stringify(entries.get(keyOf("ses_a")))).toBe('{"next":2,"rows":[{"id":"q1","sessionID":"ses_a","question":"Port?","assume":"a","askedAt":1,"options":[{"label":"a"}]}],"rev":1}')
})

test("a plugin's question keeps who asked it, and under which key, across a read", async () => {
  const entries = new Map<string, Schema.Json>()
  const row = { id: "q1", sessionID: "ses_a", question: "Claim it?", assume: "no", askedAt: 1, from: { plugin: "dotfiles-opencode.pool", key: "hold-1" } }
  const read = await Effect.runPromise(
    QuestionStore.use((store) => store.writeIf("ses_a", { next: 2, rows: [row] }, Option.none()).pipe(Effect.andThen(store.read("ses_a")))).pipe(Effect.provide(layer(storage(entries)))),
  )
  expect(read.rows).toEqual([row])
})

const entries = new Map<string, Schema.Json>()
const kept = [{ id: "q1", question: "Drop part 2?", answer: "Drop it", at: 5 }, { id: "q2", question: "And 3?", answer: "Yes", at: 6, commitment: "part-3", closes: true }] as const
/** A question that names a commitment, one option closing it, answered by that pick. */
const closing = {
  id: "q3",
  sessionID: "ses_a",
  question: "And 4?",
  commitment: "part-4",
  options: [{ label: "Drop it", description: "gone for good", closes: true }, { label: "Keep it", description: "one more week", closes: false }],
  assume: "Keep it",
  askedAt: 7,
  answered: { answer: "Drop it", delivery: "msg_1", at: 8, closes: true as const },
}

/** One store writes the kept answers; a fresh one over the same storage, as after a restart, reads them. */
const written = QuestionStore.use((store) => store.writeIf("ses_a", { next: 4, rows: [closing], kept }, Option.none())).pipe(Effect.provide(layer(storage(entries))))
const readBack = QuestionStore.use((store) => store.read("ses_a")).pipe(Effect.provide(layer(storage(entries))))

simulationTest(
  "the owner's kept answers outlive the store: a fresh store over the same storage reads them, and a row's commitment and closing option, as they were written",
  Effect.map(Effect.andThen(written, readBack), (read) => {
    expect(read.kept).toEqual(kept)
    expect(read.rows).toEqual([closing])
    expect(entries.get(keyOf("ses_a"))).toEqual({ next: 4, rows: [closing], rev: 1, kept })
  }),
)
simulationTest(
  "one reading rule: legacy inline re-ask reads when no sidecar exists; sidecar wins when both exist; askedAt mismatch ignores stale sidecar; corrupt sidecar fails QuestionsUnreadable; remove cleans both",
  Effect.gen(function* () {
    const map = new Map<string, Schema.Json>()
    const withSet: Storage = { ...storage(map), set: (key, value) => Effect.sync(() => void map.set(key, value)) }
    const store = yield* Effect.scoped(Effect.map(Layer.build(layer(withSet)), (ctx) => Context.get(ctx, QuestionStore)))
    const sid = "ses_rule"

    // Legacy sheet with inline lastAskedAt/asks and no reask:<id>: inline fields are read.
    map.set(keyOf(sid), {
      next: 3,
      rev: 1,
      rows: [
        { id: "q1", sessionID: sid, question: "One?", assume: "a", askedAt: 100, lastAskedAt: 200, asks: 2 },
        { id: "q2", sessionID: sid, question: "Two?", assume: "b", askedAt: 101, lastAskedAt: 201, asks: 3 },
      ],
    })
    const legacy = yield* store.read(sid)
    expect(legacy.rows.map((row) => [row.id, row.lastAskedAt, row.asks])).toEqual([
      ["q1", 200, 2],
      ["q2", 201, 3],
    ])

    // When both inline fields and reask:<id> exist, sidecar wins completely; mismatched askedAt or absent ids are ignored.
    map.set(reaskKeyOf(sid), {
      rev: 1,
      rows: {
        q1: { askedAt: 100, lastAskedAt: 500, asks: 4 },
        q2: { askedAt: 999, lastAskedAt: 600, asks: 5 },
        q9: { askedAt: 100, lastAskedAt: 700, asks: 6 },
      },
    })
    const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
    const merged = yield* store.read(sid)
    expect(merged.rows.map((row) => [row.id, Option.fromUndefinedOr(row.lastAskedAt), Option.fromUndefinedOr(row.asks)])).toEqual([
      ["q1", Option.some(500), Option.some(4)],
      ["q2", Option.none(), Option.none()],
    ])

    // Corrupt sidecar fails QuestionsUnreadable explicitly; next writeIf replaces it cleanly.
    map.set(reaskKeyOf(sid), { rev: "bad", rows: 123 })
    const failure = yield* Effect.flip(store.read(sid))
    expect(failure._tag).toBe("QuestionsUnreadable")

    const wrote = yield* store.writeIf(
      sid,
      { next: 3, rows: [{ id: "q1", sessionID: sid, question: "One?", assume: "a", askedAt: 100, lastAskedAt: 800, asks: 5 }] },
      Option.some(1),
    )
    expect(wrote).toBe(true)
    const primaryJson = encodeJson(map.get(keyOf(sid)))
    expect(primaryJson).not.toContain("lastAskedAt")
    expect(primaryJson).not.toContain('"asks"')
    expect((yield* store.read(sid)).rows.map((row) => [row.id, row.lastAskedAt, row.asks])).toEqual([["q1", 800, 5]])

    // Remove cleans both session:<id> and reask:<id>.
    yield* store.remove(sid)
    expect(map.has(keyOf(sid))).toBe(false)
    expect(map.has(reaskKeyOf(sid))).toBe(false)
  }),
)

// The tray's poll (server-reads-follow-events-not-timers): it asks for every sheet twice a second in each terminal,
// and a sheet nobody wrote since is not read again, however many there are.
it.effect("every sheet, asked for again, costs one read, and each one with a question open two; after a write by any copy, that sheet's reads more", () => {
  const measured = (asked: number) =>
    Effect.scoped(Effect.gen(function* () {
      const calls = { get: 0, scan: 0 }
      const under = storage(new Map<string, Schema.Json>())
      const counted: Storage = {
        ...under,
        get: (key) => Effect.suspend(() => (calls.get++, under.get(key))),
        scan: (options) => Effect.suspend(() => (calls.scan++, under.scan(options))),
      }
      const open = () => Effect.map(Layer.build(layer(counted)), Context.get(QuestionStore))
      const [reader, writer] = [yield* open(), yield* open()]
      const row = (question: string) => decodeRow({ id: "q1", sessionID: "ses_0", question, options: [], assume: "a", askedAt: 1 })
      // One question is open; every other sheet is an ended child's, closed.
      yield* writer.writeIf("ses_0", { next: 2, rows: [row("Port?")] }, Option.none())
      for (let index = 1; index < asked; index++) yield* writer.writeIf(`ses_${index}`, { next: 2, rows: [] }, Option.none())
      const cost = Effect.fn("cost")(function* (sheets: number) {
        Object.assign(calls, { get: 0, scan: 0 })
        const found = new Map(yield* reader.sheets)
        const { get, scan } = calls
        expect(found.size).toBe(sheets)
        // What the kept sheets say is what the stored ones do.
        for (const sessionID of yield* reader.sessions) expect(found.get(sessionID)).toEqual(yield* reader.read(sessionID))
        return { get, scan }
      })
      yield* cost(asked)
      const quiet = yield* cost(asked)
      yield* writer.writeIf("ses_1", { next: 3, rows: [] }, Option.some(1))
      const written = yield* cost(asked)
      yield* writer.remove("ses_1")
      const removed = yield* cost(asked - 1)
      // An older build counts nothing: its write beside an open question is seen all the same.
      yield* under.setIf("session:ses_0", { next: 3, rows: [], rev: 2 }, 1)
      yield* cost(asked - 1)
      // More writes than the count names: every sheet is listed again.
      for (let index = 0; index < 40; index++) yield* writer.replace(`ses_${2 + (index % 3)}`, { next: index, rows: [] })
      yield* cost(asked - 1)
      return { quiet, written, removed }
    }))
  return Effect.gen(function* () {
    const few = yield* measured(10)
    expect(yield* measured(300)).toEqual(few)
    expect(few).toEqual({ quiet: { get: 3, scan: 0 }, written: { get: 5, scan: 0 }, removed: { get: 4, scan: 0 } })
  })
}, 60_000)
