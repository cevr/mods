// @reads all
// @reads-reason computed read at mods/queue/filestore/rollback.test.ts: fs.readFileString(FileStore.fileOf(dir, sessionID))
// Roll-back law for the queue store (I-1): the installed queue writer (mods aeea1644) decodes and rewrites
// <session>.json without `ask`. Over generated sequences of candidate writes, installed writes, installed removes and
// candidate reads, every surviving item's `ask` reads back as last written by the candidate, an item or session the
// installed writer removed never comes back from the side store, and a store only the installed writer ever wrote
// behaves as at the base.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe } from "bun:test"
import { Array as Arr, Context, Effect, Exit, FileSystem, Layer, Option, Record as Rec, Schema } from "effect"
import { expect, it } from "effect-bun-test"
import { Answered, Choice, type Item, Level, Owner, State } from "../item.ts"
import { commandOf, EMPTY, Queue } from "../queue.ts"
import { QueueStore } from "../service.ts"
import * as FileStore from "./store.ts"

const NOW = Date.parse("2026-12-06T12:00:00Z")

/** The installed pair's (mods aeea1644) item schema: every field except `ask`. */
const InstalledItem = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  state: State,
  owner: Owner,
  who: Schema.optionalKey(Schema.String),
  at: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  session: Schema.optionalKey(Schema.String),
  unit: Schema.optionalKey(Schema.String),
  level: Schema.optionalKey(Level),
  after: Schema.optionalKey(Schema.Array(Schema.String)),
  on: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  choices: Schema.optionalKey(Schema.Array(Choice)),
  doneAt: Schema.optionalKey(Schema.Number),
  answered: Schema.optionalKey(Answered),
})
type InstalledItem = typeof InstalledItem.Type

const InstalledSnapshot = Schema.Struct({
  revision: Schema.Number,
  items: Schema.Array(InstalledItem),
  touched: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
})
type InstalledSnapshot = typeof InstalledSnapshot.Type

const decodeInstalled = Schema.decodeUnknownEffect(Schema.fromJsonString(InstalledSnapshot))
const encodeInstalled = Schema.encodeEffect(Schema.fromJsonString(InstalledSnapshot))

const seededRandom = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state / 4_294_967_296
  }
}

const pick = <A,>(random: () => number, items: ReadonlyArray<A>, fallback: A): A =>
  Option.getOrElse(Arr.get(items, Math.floor(random() * items.length)), () => fallback)

const installedRead = (dir: string, sessionID: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const file = FileStore.fileOf(dir, sessionID)
    if (!(yield* fs.exists(file))) return EMPTY
    const text = yield* fs.readFileString(file)
    return yield* decodeInstalled(text)
  })

const installedWrite = (dir: string, sessionID: string, snapshot: InstalledSnapshot) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(dir, { recursive: true })
    const text = yield* encodeInstalled(snapshot)
    yield* fs.writeFileString(FileStore.fileOf(dir, sessionID), `${text}\n`)
  })

const installedRemove = (dir: string, sessionID: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const file = FileStore.fileOf(dir, sessionID)
    if (yield* fs.exists(file)) yield* fs.remove(file)
  })

const decideEdit = (items: ReadonlyArray<Item>, input: Parameters<typeof commandOf>[0]) =>
  Effect.exit(Effect.flatMap(commandOf(input), (cmd) => Queue.decide({ items }, cmd, NOW)))

const openStore = (dir: string) => Effect.map(Layer.build(FileStore.layer(dir)), (ctx) => Context.get(ctx, QueueStore))

interface Model {
  readonly items: ReadonlyArray<Item>
  readonly rev: number
  readonly nextId: number
}

const candidateStep = (random: () => number, model: Model, step: number): Model => {
  const sub = Math.floor(random() * 4)
  if (sub === 0 || model.items.length === 0) {
    const id = `c-${model.nextId}`
    const item: Item = Option.match(Option.liftPredicate(random(), (n) => n < 0.7), {
      onSome: (): Item => ({ id, text: `cand ${step}`, state: "needs-you", owner: "mine", ask: `q${step + 1}` }),
      onNone: (): Item => ({ id, text: `cand ${step}`, state: "next", owner: "mine" }),
    })
    return { items: [...model.items, item], rev: model.rev + 1, nextId: model.nextId + 1 }
  }
  const target = pick(random, model.items, model.items[0])
  if (sub === 1) {
    const newAsk = `q${step + 100}`
    const items = model.items.map((each): Item => {
      if (each.id !== target.id) return each
      return { ...each, state: "needs-you", ask: newAsk }
    })
    return { ...model, items, rev: model.rev + 1 }
  }
  if (sub === 2) {
    const items = model.items.map((each): Item => {
      if (each.id !== target.id) return each
      const { ask: _drop, ...rest } = each
      return { ...rest, state: "done", doneAt: NOW }
    })
    return { ...model, items, rev: model.rev + 1 }
  }
  return { ...model, items: model.items.filter((each) => each.id !== target.id), rev: model.rev + 1 }
}

const installedStep = (dir: string, sid: string, random: () => number, model: Model, step: number) =>
  Effect.gen(function* () {
    const cur = yield* installedRead(dir, sid)
    const sub = Math.floor(random() * 3)
    if (sub === 0 && cur.items.length > 0) {
      const target = pick(random, cur.items, cur.items[0])
      const text = `inst-edit-${step}`
      const nextInstalled = cur.items.map((each) => {
        if (each.id !== target.id) return each
        return { ...each, text }
      })
      const nextModel = model.items.map((each) => {
        if (each.id !== target.id) return each
        return { ...each, text }
      })
      const rev = cur.revision + 1
      yield* installedWrite(dir, sid, { revision: rev, items: nextInstalled })
      return { ...model, items: nextModel, rev }
    }
    if (sub === 1 && cur.items.length > 0) {
      const target = pick(random, cur.items, cur.items[0])
      const rev = cur.revision + 1
      yield* installedWrite(dir, sid, { revision: rev, items: cur.items.filter((each) => each.id !== target.id) })
      return { ...model, items: model.items.filter((each) => each.id !== target.id), rev }
    }
    const id = `i-${model.nextId}`
    const added: InstalledItem = { id, text: `inst-add-${step}`, state: "next", owner: "mine" }
    const rev = cur.revision + 1
    yield* installedWrite(dir, sid, { revision: rev, items: [...cur.items, added] })
    return { items: [...model.items, added], rev, nextId: model.nextId + 1 }
  })

const checkCandidateRead = (store: QueueStore["Service"], sid: string, model: Model, step: number) =>
  Effect.gen(function* () {
    const got = yield* store.read(sid)
    expect(got.items.map((each) => each.id)).toEqual(model.items.map((each) => each.id))
    const gotById = Object.fromEntries(got.items.map((each) => [each.id, each]))
    for (const expected of model.items) {
      const actual = Option.getOrThrow(Rec.get(gotById, expected.id))
      expect(actual.text).toBe(expected.text)
      expect(actual.ask).toBe(expected.ask)
    }
    for (const each of got.items) {
      if (each.state === "needs-you" && Option.isSome(Option.fromUndefinedOr(each.ask))) {
        const edit = yield* decideEdit(got.items, { upsert: [{ id: each.id, text: `reworded ${step}` }] })
        expect(Exit.isSuccess(edit)).toBe(true)
      }
    }
  })

const runSeed = (root: string, seed: number) =>
  Effect.gen(function* () {
    const random = seededRandom(seed)
    const dir = `${root}/s${seed}`
    const store = yield* openStore(dir)
    const sid = "ses_mix"
    let model: Model = { items: [], rev: 0, nextId: 1 }

    for (let step = 0; step < 25; step++) {
      const op = Math.floor(random() * 6)
      if (op <= 1) {
        model = candidateStep(random, model, step)
        yield* store.write(sid, { revision: model.rev, items: model.items })
      } else if (op <= 3) {
        model = yield* installedStep(dir, sid, random, model, step)
      } else if (op === 4) {
        yield* installedRemove(dir, sid)
        model = { ...model, items: [], rev: 0 }
      } else {
        yield* checkCandidateRead(store, sid, model, step)
      }
    }

    const finalSnap = yield* store.read(sid)
    expect(finalSnap.items.map((each) => [each.id, each.ask])).toEqual(model.items.map((each) => [each.id, each.ask]))
  })

describe("queue filestore roll-back law (I-1)", () => {
  it.scopedLive.layer(BunServices.layer)(
    "over generated sequences of candidate writes, installed writes, installed removes and candidate reads, ask survives and removed items never return",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "queue-rollback-" })
        for (let seed = 1; seed <= 40; seed++) yield* runSeed(root, seed)
      }),
  )

  it.scopedLive.layer(BunServices.layer)(
    "a store only the installed pair ever wrote behaves as at the base (ask-less items keep their exact rules)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "queue-inst-only-" })
        const sid = "ses_old"
        const oldItems: ReadonlyArray<InstalledItem> = [
          { id: "old-ny", text: "waits on your word", state: "needs-you", owner: "mine" },
          { id: "old-wait", text: "waits on something", state: "waiting", owner: "mine" },
          { id: "c-next", text: "next thing", state: "next", owner: "mine" },
        ]
        yield* installedWrite(dir, sid, { revision: 1, items: oldItems })

        const store = yield* openStore(dir)
        const got = yield* store.read(sid)
        expect(got.items.map((each) => [each.id, each.state, Option.isSome(Option.fromUndefinedOr(each.ask))])).toEqual([
          ["old-ny", "needs-you", false],
          ["old-wait", "waiting", false],
          ["c-next", "next", false],
        ])

        // Ask-less needs-you and waiting items allow done, remove, and unrelated patches; refuse text edit and restate.
        expect(Exit.isSuccess(yield* decideEdit(got.items, { upsert: [{ id: "old-ny", state: "done" }] }))).toBe(true)
        expect(Exit.isSuccess(yield* decideEdit(got.items, { remove: ["old-ny"] }))).toBe(true)
        expect(Exit.isSuccess(yield* decideEdit(got.items, { upsert: [{ id: "old-wait", state: "done" }] }))).toBe(true)
        expect(Exit.isSuccess(yield* decideEdit(got.items, { remove: ["old-wait"] }))).toBe(true)
        expect(Exit.isSuccess(yield* decideEdit(got.items, { upsert: [{ id: "c-next", text: "edited" }] }))).toBe(true)
        expect(Exit.isFailure(yield* decideEdit(got.items, { upsert: [{ id: "old-ny", text: "still waits" }] }))).toBe(true)
        expect(Exit.isFailure(yield* decideEdit(got.items, { upsert: [{ id: "old-ny", text: "waits on your word", state: "needs-you", owner: "mine" }] }))).toBe(true)
        expect(Exit.isFailure(yield* decideEdit(got.items, { upsert: [{ id: "old-wait", text: "still waits" }] }))).toBe(true)
        expect(Exit.isFailure(yield* decideEdit(got.items, { upsert: [{ id: "old-wait", text: "waits on something", state: "waiting", owner: "mine" }] }))).toBe(true)
      }),
  )
})
