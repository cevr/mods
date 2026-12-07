// @reads all
// @reads-reason computed read at mods/queue/filestore/rollback.test.ts: fs.readFileString(FileStore.fileOf(dir, sessionID))
// Roll-back law for the queue store (I-1 / I-2): the installed queue writer (mods aeea1644) decodes and rewrites
// <session>.json without `ask`. Over generated sequences of candidate writes, installed writes, installed removes,
// remove-and-recreate and candidate reads:
// - every surviving ask-carrying item's `ask` reads back as last written by the candidate;
// - an ask applies only to an ask-carrying state (needs-you, waiting); non-ask states ignore and prune it;
// - an item or session the installed writer removed never comes back, and dead `.asks` entries are removed at read
//   (crash-safe both before and after removal) so a later installed queue never inherits a stale ask;
// - a store only the installed writer ever wrote behaves as at the base.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe } from "bun:test"
import { Array as Arr, Context, Effect, Exit, FileSystem, Layer, Option, Record as Rec, Schema } from "effect"
import { expect, it } from "effect-bun-test"
import { Answered, Choice, type Item, Level, Owner, State } from "../item.ts"
import { commandOf, EMPTY, Queue } from "../queue.ts"
import { QueueStore } from "../service.ts"
import * as FileStore from "./store.ts"

const NOW = Date.parse("2026-12-06T12:00:00Z")
const NON_ASK_STATES: ReadonlyArray<State> = ["next", "running", "done"]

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
  readonly removedIds: ReadonlyArray<string>
  readonly rev: number
  readonly nextId: number
}

const candidateStep = (random: () => number, model: Model, step: number): Model => {
  const sub = Math.floor(random() * 4)
  if (sub === 0 || model.items.length === 0) {
    const id = `c-${model.nextId}`
    const item: Item = Option.match(Option.liftPredicate(random(), (n) => n < 0.7), {
      onSome: (): Item => {
        const state: State = Option.match(Option.liftPredicate(random(), (n) => n < 0.6), {
          onSome: () => "needs-you" as const,
          onNone: () => "waiting" as const,
        })
        return { id, text: `cand ${step}`, state, owner: "mine", ask: `q${step + 1}` }
      },
      onNone: (): Item => ({ id, text: `cand ${step}`, state: "next", owner: "mine" }),
    })
    return { ...model, items: [...model.items, item], rev: model.rev + 1, nextId: model.nextId + 1 }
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

const recreatedItem = (id: string, state: State, step: number): InstalledItem => {
  if (state === "done") return { id, text: `recreated-${step}`, state, owner: "mine", doneAt: NOW }
  return { id, text: `recreated-${step}`, state, owner: "mine" }
}

const installedStep = (dir: string, sid: string, random: () => number, model: Model, step: number) =>
  Effect.gen(function* () {
    const cur = yield* installedRead(dir, sid)
    const sub = Math.floor(random() * 4)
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
      return {
        ...model,
        items: model.items.filter((each) => each.id !== target.id),
        removedIds: Arr.dedupe([...model.removedIds, target.id]),
        rev,
      }
    }
    if (sub === 2 && model.removedIds.length > 0) {
      const reuseId = pick(random, model.removedIds, model.removedIds[0])
      const restRemoved = model.removedIds.filter((each) => each !== reuseId)
      if (!cur.items.some((each) => each.id === reuseId)) {
        const state = pick(random, NON_ASK_STATES, "next")
        const added = recreatedItem(reuseId, state, step)
        const rev = cur.revision + 1
        yield* installedWrite(dir, sid, { revision: rev, items: [...cur.items, added] })
        return { ...model, items: [...model.items, added], removedIds: restRemoved, rev }
      }
    }
    const id = `i-${model.nextId}`
    const added: InstalledItem = { id, text: `inst-add-${step}`, state: "next", owner: "mine" }
    const rev = cur.revision + 1
    yield* installedWrite(dir, sid, { revision: rev, items: [...cur.items, added] })
    return { ...model, items: [...model.items, added], rev, nextId: model.nextId + 1 }
  })

const sessionRemoveAndRecreate = (dir: string, store: QueueStore["Service"], sid: string, random: () => number, model: Model, step: number) =>
  Effect.gen(function* () {
    const known = Arr.dedupe([...model.removedIds, ...model.items.map((each) => each.id)])
    yield* installedRemove(dir, sid)
    // Candidate reads after the installed session removal, marking the leftover .asks dead and removing it.
    const empty = yield* store.read(sid)
    expect(empty.items).toEqual([])
    if (known.length === 0 || random() >= 0.7) return { ...model, items: [], removedIds: known, rev: 0 }
    const reuseId = pick(random, known, known[0])
    const state: State = Option.match(Option.liftPredicate(random(), (n) => n < 0.5), {
      onSome: () => "needs-you" as const,
      onNone: () => "next" as const,
    })
    const fresh: InstalledItem = { id: reuseId, text: `fresh-${step}`, state, owner: "mine" }
    yield* installedWrite(dir, sid, { revision: 1, items: [fresh] })
    return { ...model, items: [fresh], removedIds: known, rev: 1 }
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
    let model: Model = { items: [], removedIds: [], rev: 0, nextId: 1 }

    for (let step = 0; step < 30; step++) {
      const op = Math.floor(random() * 6)
      if (op <= 1) {
        model = candidateStep(random, model, step)
        yield* store.write(sid, { revision: model.rev, items: model.items })
      } else if (op <= 3) {
        model = yield* installedStep(dir, sid, random, model, step)
      } else if (op === 4) {
        model = yield* sessionRemoveAndRecreate(dir, store, sid, random, model, step)
      } else {
        yield* checkCandidateRead(store, sid, model, step)
      }
    }

    const finalSnap = yield* store.read(sid)
    expect(finalSnap.items.map((each) => [each.id, each.ask])).toEqual(model.items.map((each) => [each.id, each.ask]))
  })

describe("queue filestore roll-back law (I-1 / I-2)", () => {
  it.scopedLive.layer(BunServices.layer)(
    "over generated sequences of candidate writes, installed writes, installed remove-and-recreate and candidate reads, ask survives only for its item and removed items never pass asks on",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "queue-rollback-" })
        for (let seed = 1; seed <= 40; seed++) yield* runSeed(root, seed)
      }),
  )

  it.scopedLive.layer(BunServices.layer)(
    "QB: an item removed by the installed pair never passes its stale ask to a same-id item created later (non-ask state without read, or any state after a candidate read)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "queue-qb-" })
        const sid = "ses_q"

        // Case 1: verifier QB exact sequence (with intervening candidate read, re-created as next).
        const dir1 = `${root}/qb1`
        const store1 = yield* openStore(dir1)
        yield* store1.write(sid, {
          revision: 1,
          items: [
            { id: "e-ask", text: "waits on q1", state: "needs-you", owner: "mine", ask: "q1" },
            { id: "c-next", text: "next", state: "next", owner: "mine" },
          ],
        })
        yield* installedWrite(dir1, sid, { revision: 2, items: [{ id: "c-next", text: "next", state: "next", owner: "mine" }] })
        expect((yield* store1.read(sid)).items.map((each) => each.id)).toEqual(["c-next"])
        yield* installedWrite(dir1, sid, {
          revision: 3,
          items: [
            { id: "c-next", text: "next", state: "next", owner: "mine" },
            { id: "e-ask", text: "a different item, same id", state: "next", owner: "mine" },
          ],
        })
        const after1 = yield* store1.read(sid)
        expect(after1.items.map((each) => [each.id, Option.fromUndefinedOr(each.ask)])).toEqual([
          ["c-next", Option.none()],
          ["e-ask", Option.none()],
        ])

        // Case 2: NO intervening candidate read, re-created in a non-ask state -> stale ask still ignored and pruned.
        const dir2 = `${root}/qb2`
        const store2 = yield* openStore(dir2)
        yield* store2.write(sid, { revision: 1, items: [{ id: "e-ask", text: "waits on q1", state: "needs-you", owner: "mine", ask: "q1" }] })
        yield* installedWrite(dir2, sid, { revision: 2, items: [] })
        yield* installedWrite(dir2, sid, { revision: 3, items: [{ id: "e-ask", text: "different", state: "next", owner: "mine" }] })
        const after2 = yield* store2.read(sid)
        expect(after2.items.map((each) => [each.id, Option.fromUndefinedOr(each.ask)])).toEqual([["e-ask", Option.none()]])

        // Case 3: WITH intervening candidate read, even a same-id needs-you item inherits no stale ask.
        const dir3 = `${root}/qb3`
        const store3 = yield* openStore(dir3)
        yield* store3.write(sid, {
          revision: 1,
          items: [
            { id: "e-ask", text: "waits on q1", state: "needs-you", owner: "mine", ask: "q1" },
            { id: "c-next", text: "next", state: "next", owner: "mine" },
          ],
        })
        yield* installedWrite(dir3, sid, { revision: 2, items: [{ id: "c-next", text: "next", state: "next", owner: "mine" }] })
        yield* store3.read(sid)
        yield* installedWrite(dir3, sid, {
          revision: 3,
          items: [
            { id: "c-next", text: "next", state: "next", owner: "mine" },
            { id: "e-ask", text: "new needs-you", state: "needs-you", owner: "mine" },
          ],
        })
        const after3 = yield* store3.read(sid)
        expect(after3.items.map((each) => [each.id, Option.fromUndefinedOr(each.ask)])).toEqual([
          ["c-next", Option.none()],
          ["e-ask", Option.none()],
        ])
      }),
  )

  it.scopedLive.layer(BunServices.layer)(
    "QC: after the installed pair removes a session, a candidate read kills the dead .asks (crash-safe before or after deletion) so a later installed queue inherits no stale ask",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "queue-qc-" })
        const sid = "ses_q"

        for (const state of ["next", "needs-you"] as const) {
          const dir = `${root}/qc-${state}`
          const store = yield* openStore(dir)
          yield* store.write(sid, { revision: 1, items: [{ id: "e-ask", text: "waits on q1", state: "needs-you", owner: "mine", ask: "q1" }] })
          yield* installedRemove(dir, sid)
          // Simulate a crash before the dead .asks could be removed (file still absent, .asks still present),
          // then a fresh candidate read completes the cleanup.
          const empty1 = yield* store.read(sid)
          expect(empty1).toEqual(EMPTY)
          expect(yield* fs.exists(FileStore.asksFileOf(dir, sid))).toBe(false)
          // A second read (e.g. after a crash right after removal) stays empty and idempotent.
          const empty2 = yield* store.read(sid)
          expect(empty2).toEqual(EMPTY)
          // Installed later creates a brand-new queue for the same session with the same item id.
          yield* installedWrite(dir, sid, { revision: 1, items: [{ id: "e-ask", text: "new session item", state, owner: "mine" }] })
          const got = yield* store.read(sid)
          expect(got.items.map((each) => [each.id, Option.fromUndefinedOr(each.ask)])).toEqual([["e-ask", Option.none()]])
        }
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
