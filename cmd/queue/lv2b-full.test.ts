// LV-2b, the queue store (mods/log-view/SPEC.md, section LV-2b; laws T1, T5, T6).
//
// The queue plugin runs on a stand-in host over the REAL file store (cmd/queue/server.ts `live`'s store, in a scratch
// directory) and over the memory store. Generated sequences of calls (valid and refused: set, upsert with every field
// an item has, remove, done), the owner answering an ask, the owner's answer to an item, a staleness pass and the
// session's deletion are played; after every step the fold of the records so far must equal what the store's own
// `read` returns, with NO projection: every field of every item, the revision, and the touch times.
//
// - T1: fold(records) deep-equals `QueueStore.read` after every step (items and revision; then `touched`, its own test).
// - T5: wipe the store, write back what the records alone fold to, and the store reads byte for byte as before.
// - T6: the v1 reader (the LV-2 fold at a60a3276, by `git show`) folds the same records to the old projection.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe } from "bun:test"
import { Array as Arr, Clock, Context, Data, DateTime, Effect, FileSystem, Layer, Option, Predicate, Queue, Schema, type Scope, Stream } from "effect"
import { expect, it } from "effect-bun-test"
import * as FileStore from "@dotfiles/opencode-queue/filestore/store"
import * as Fresh from "@dotfiles/opencode-queue/fresh"
import type { ItemInput } from "@dotfiles/opencode-queue/item"
import * as MemoryStore from "@dotfiles/opencode-queue/memory/store"
import { EMPTY, QUEUE, type QueueInput, Snapshot } from "@dotfiles/opencode-queue/queue"
import { QueueHost, QueueStore } from "@dotfiles/opencode-queue/service"
import { bytesOf, entryOf, fieldsOf, foldAtV1, jsonOf, storesObserved } from "../../mods/log-view/lv2b-laws.ts"
import QueuePlugin, { make, QUESTIONS_ANSWERED } from "./server.ts"

const ROOT = "ses_root"
type Host = Parameters<(typeof QueuePlugin)["effect"]>[0]

/** The stand-in below as the plugin's host: it has only what the queue plugin calls of one. */
const HostSchema = Schema.declare((candidate): candidate is Host => Predicate.isObject(candidate))
const hostOf = Schema.decodeUnknownSync(HostSchema)

interface CallContext {
  readonly sessionID: string
  readonly agent: string
  readonly messageID: string
  readonly id: string
  readonly progress: () => Effect.Effect<void>
}

/** The queue tool as the host's editor receives it: only what the laws call. */
interface Added {
  execute(input: QueueInput, context: CallContext): Effect.Effect<{ readonly metadata?: { readonly record?: Schema.Json } }, { readonly message: string }>
}

interface Synthetic {
  readonly metadata: { readonly record?: Schema.Json }
}

type Handler = (input: Schema.Json) => Effect.Effect<Schema.Json>
type Asks = Map<string, "open" | "answered">

/** The queue plugin started on a stand-in host over `store`: its tool, its RPC, the host's events, what it sent. */
const start = Effect.fn("Lv2bQueue.start")(function* (store: Layer.Layer<QueueStore>, asks: Asks) {
  const rpc = new Map<string, Readonly<Record<string, Handler>>>()
  const tools: Array<Added> = []
  const synthetic: Array<Synthetic> = []
  const deletions = yield* Queue.unbounded<{ readonly type: "session.deleted"; readonly data: { readonly sessionID: string } }>()
  const replies = yield* Queue.unbounded<{ readonly type: "form.replied"; readonly data: { readonly sessionID: string; readonly answer: Readonly<Record<string, string>> } }>()
  const client = (definition: { readonly id: string }) => ({
    // The questions plugin's `answered`: an ask is open, answered, or unknown to it.
    answered: (input: { readonly sessionID: string; readonly id: string }) =>
      Effect.succeed({ state: Option.getOrElse(Option.filter(Option.fromUndefinedOr(asks.get(`${input.sessionID}:${input.id}`)), () => definition.id === QUESTIONS_ANSWERED.id), () => "unknown"), id: input.id }),
    // The digest plugin's `append`: the lines go nowhere.
    append: () => Effect.succeed({}),
  })
  const host = hostOf({
    options: {},
    tool: {
      transform: (callback: (editor: { readonly add: (tool: Added) => void }) => void) =>
        Effect.sync(() => {
          callback({ add: (tool) => void tools.push(tool) })
          return { dispose: Effect.void }
        }),
    },
    event: {
      subscribe: ({ types }: { readonly types: ReadonlyArray<string> }) =>
        Option.match(Option.liftPredicate(types, (each) => each.includes("form.replied")), {
          onSome: () => Stream.fromQueue(replies),
          onNone: () => Stream.fromQueue(deletions),
        }),
    },
    session: { synthetic: (input: Synthetic) => Effect.sync(() => void synthetic.push(input)) },
    rpc: Object.assign(client, {
      register: (definition: { readonly id: string }, handlers: Readonly<Record<string, Handler>>) =>
        Effect.sync(() => {
          rpc.set(definition.id, handlers)
          return { dispose: Effect.void, events: { emit: () => Effect.void } }
        }),
    }),
  })
  yield* make(() => store).effect(host)
  const tool = yield* Effect.orDie(Effect.fromOption(Arr.head(tools)))
  const answer = yield* Effect.orDie(Effect.fromOption(Option.flatMapNullishOr(Option.fromUndefinedOr(rpc.get(QUEUE.id)), (handlers) => handlers.answer)))
  return { tool, answer, synthetic, deletions }
})

/** A store for one run: the plugin's own, and how many removes it has done (a deletion is handled in the background). */
interface Kind {
  readonly name: string
  readonly layer: Effect.Effect<Layer.Layer<QueueStore>, never, Scope.Scope | FileSystem.FileSystem>
}

const memoryKind: Kind = { name: "memory", layer: Effect.sync(() => MemoryStore.layer(MemoryStore.empty())) }
/** The store `cmd/queue/server.ts` `live` gives: a JSON file per session, here under a scratch directory. */
const fileKind: Kind = {
  name: "file",
  layer: Effect.map(
    Effect.orDie(Effect.flatMap(FileSystem.FileSystem, (files) => files.makeTempDirectoryScoped({ prefix: "lv2b-queue-" }))),
    FileStore.layer,
  ),
}

/** One step of a queue's life. */
type Step = Data.TaggedEnum<{
  Call: { readonly input: QueueInput }
  OwnerAnswersAsk: { readonly ask: string }
  AnswerItem: { readonly id: string; readonly answer: string }
  Sweep: {}
  DeleteSession: {}
}>
const Step = Data.taggedEnum<Step>()

/** What a run leaves after one step: the records in the session's log, their fold, and the store's own read. */
interface Checkpoint {
  readonly label: string
  readonly records: ReadonlyArray<Schema.Json>
  readonly folded: Schema.Json
  readonly stored: Schema.Json
}

const EMPTY_JSON = jsonOf(EMPTY)

/** A running plugin over one store, with the session's log so far. */
interface Run {
  readonly store: QueueStore["Service"]
  readonly layer: Layer.Layer<QueueStore>
  readonly plugin: Effect.Success<ReturnType<typeof start>>
  readonly asks: Asks
  readonly log: Array<Schema.Json>
  readonly removes: { count: number }
  readonly calls: { count: number }
}

const open = Effect.fn("Lv2bQueue.open")(function* (kind: Kind) {
  const inner = Context.get(yield* Layer.build(yield* kind.layer), QueueStore)
  const removes = { count: 0 }
  const store = QueueStore.of({ ...inner, remove: (sessionID) => Effect.tap(inner.remove(sessionID), () => Effect.sync(() => void (removes.count += 1))) })
  const layer = Layer.succeed(QueueStore, store)
  const asks: Asks = new Map([[`${ROOT}:q1`, "open"], [`${ROOT}:q2`, "open"], [`${ROOT}:q3`, "open"]])
  const plugin = yield* start(layer, asks)
  const run: Run = { store, layer, plugin, asks, log: [], removes, calls: { count: 0 } }
  return run
})

/** The records the plugin's messages carried from the `from`th on. */
const noted = (run: Run, from: number): ReadonlyArray<Schema.Json> =>
  run.plugin.synthetic.slice(from).flatMap((each) => Option.toArray(Option.fromUndefinedOr(each.metadata.record)))

/** A tool call of its own (its own message and call id): the record its result carries, none when refused. */
const call = (run: Run, input: QueueInput) =>
  Effect.suspend(() => {
    run.calls.count += 1
    return run.plugin.tool.execute(input, { sessionID: ROOT, agent: "build", messageID: `msg_${run.calls.count}`, id: `call_${run.calls.count}`, progress: () => Effect.void })
  }).pipe(
    Effect.map((result) => Option.toArray(Option.flatMapNullishOr(Option.fromUndefinedOr(result.metadata), (metadata) => metadata.record))),
    Effect.orElseSucceed((): ReadonlyArray<Schema.Json> => []),
  )

/** One staleness pass over the root's queue as the plugin runs it, on the same store; its notes carry no record. */
const sweep = Effect.fn("Lv2bQueue.sweep")(function* (run: Run) {
  const now = yield* Clock.currentTimeMillis
  const host = Layer.succeed(
    QueueHost,
    QueueHost.of({
      roots: Effect.succeed([{ id: ROOT, busy: false, updated: now }]),
      linked: () => Effect.succeed(Option.none()),
      wakes: () => Effect.succeed(Option.none()),
      questions: () => Effect.succeed(Option.none()),
      lost: () => Effect.succeed(Option.none()),
      note: () => Effect.void,
    }),
  )
  const freshness = Context.get(yield* Layer.build(Layer.provide(Fresh.layer, Layer.merge(host, run.layer))), Fresh.Freshness)
  yield* freshness.sweep
})

/** Wait, by yielding, until the plugin's background fiber has removed the session's queue. */
const removed = (run: Run, from: number): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (run.removes.count > from) return Effect.void
    return Effect.andThen(Effect.yieldNow, removed(run, from))
  })

const play = (run: Run, step: Step) =>
  Step.$match(step, {
    Call: ({ input }) => Effect.map(call(run, input), (records) => void run.log.push(...records)),
    OwnerAnswersAsk: ({ ask }) => Effect.sync(() => void run.asks.set(`${ROOT}:${ask}`, "answered")),
    AnswerItem: ({ id, answer }) =>
      Effect.suspend(() => {
        const from = run.plugin.synthetic.length
        return Effect.map(run.plugin.answer({ sessionID: ROOT, id, answer }), () => void run.log.push(...noted(run, from)))
      }),
    Sweep: () => Effect.orDie(sweep(run)),
    // The session's log goes with the session: the store forgets its queue, and no record of it is left to fold.
    DeleteSession: () =>
      Effect.suspend(() => {
        const from = run.removes.count
        return Queue.offer(run.plugin.deletions, { type: "session.deleted", data: { sessionID: ROOT } }).pipe(
          Effect.andThen(removed(run, from)),
          Effect.andThen(Effect.sync(() => void run.log.splice(0))),
        )
      }),
  })

const checkpoint = (run: Run, label: string) =>
  Effect.map(Effect.orDie(run.store.read(ROOT)), (stored): Checkpoint => {
    const records = [...run.log]
    return { label, records, folded: entryOf(storesObserved(records).queues, ROOT, EMPTY_JSON), stored: jsonOf(stored) }
  })

/** Play `steps` on a fresh plugin over `kind`: the checkpoint after each. */
const played = (kind: Kind, label: string, steps: ReadonlyArray<Step>) =>
  Effect.flatMap(open(kind), (run) =>
    Effect.forEach(steps, (step, at) => Effect.andThen(play(run, step), checkpoint(run, `${kind.name} ${label} step ${at + 1} ${step._tag}`)), { concurrency: 1 }).pipe(
      Effect.map((checkpoints) => ({ run, checkpoints })),
    ),
  )

const AT = DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2099, 0, 1)))

/** Every field an item can hold, written; then the verifier's I1 (done keeps no ask), an answer, a restating patch. */
const script: ReadonlyArray<Step> = [
  Step.Call({
    input: {
      set: [
        { id: "task-1", text: "First", state: "next", detail: "pane 3", unit: "lv-2b", level: "amber", on: { accepted: "land", changes: "fix round 2" }, wake: "w0ab12c", commits: ["c0ffee1"] },
        { id: "task-2", text: "Wait for owner", state: "needs-you", ask: "q1", choices: [{ label: "Yes", description: "Ship it" }, { label: "No" }] },
        { id: "task-3", text: "Theirs", state: "waiting", owner: "other", who: "wC:p6", session: "ses_child", after: ["task-1"] },
        { id: "task-4", text: "Nightly", state: "scheduled", at: AT },
      ],
    },
  }),
  Step.AnswerItem({ id: "task-2", answer: "Yes" }),
  Step.OwnerAnswersAsk({ ask: "q1" }),
  Step.Call({ input: { upsert: [{ id: "task-2", state: "done" }], remove: ["task-1"] } }),
  Step.Call({ input: { upsert: [{ id: "task-4" }] } }),
  Step.Sweep(),
]

/** A small seeded generator (mulberry32), so a failing sequence replays from its seed. */
const randomOf = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const IDS: Arr.NonEmptyReadonlyArray<string> = ["a", "b", "c"]
const ASKS: Arr.NonEmptyReadonlyArray<string> = ["q1", "q2", "q3"]
const STATES: Arr.NonEmptyReadonlyArray<string> = ["needs-you", "running", "waiting", "scheduled", "next", "done"]

interface Dice {
  readonly random: () => number
  readonly pick: <A>(values: Arr.NonEmptyReadonlyArray<A>) => A
  /** `fields` with chance `chance`, else none. */
  readonly sometimes: <A extends object>(chance: number, fields: A) => Partial<A>
}

const diceOf = (seed: number): Dice => {
  const random = randomOf(seed)
  return {
    random,
    pick: (values) => Option.getOrElse(Arr.get(values, Math.floor(random() * values.length)), () => Arr.headNonEmpty(values)),
    sometimes: (chance, fields) => Option.getOrElse(Option.liftPredicate(fields, () => random() < chance), () => ({})),
  }
}

/** The fields beside the state an item may carry, each written some of the time (a patch keeps what it leaves out). */
const extrasOf = (dice: Dice): Partial<ItemInput> => ({
  ...dice.sometimes(0.3, { owner: dice.pick(["mine", "other"]), who: dice.pick(["wC:p6", "codex", ""]) }),
  ...dice.sometimes(0.3, { detail: dice.pick(["pane 3", " two  words ", ""]) }),
  ...dice.sometimes(0.2, { unit: dice.pick(["lv-2b", ""]) }),
  ...dice.sometimes(0.2, { level: dice.pick(["red", "amber", "green", ""]) }),
  ...dice.sometimes(0.2, { on: dice.pick<Readonly<Record<string, string>>>([{ accepted: "land" }, { accepted: "land", changes: "fix round 2" }, {}]) }),
  ...dice.sometimes(0.2, { wake: dice.pick(["w0ab12c", ""]) }),
  ...dice.sometimes(0.2, { commits: dice.pick([["c0ffee1", "abc1234"], []]) }),
  ...dice.sometimes(0.2, { choices: dice.pick([[{ label: "Yes", description: "Ship it" }, { label: "No" }], [{ label: "Later" }], []]) }),
})

/** What the item's state waits on, as that state asks (sometimes left out, which a patch may keep). */
const waitsOf = (dice: Dice, state: string): Partial<ItemInput> => {
  if (state === "needs-you") return dice.sometimes(0.8, { ask: dice.pick(ASKS) })
  if (state === "scheduled") return { at: AT }
  if (state === "waiting") return dice.pick<Partial<ItemInput>>([{ ask: dice.pick(ASKS) }, { after: [dice.pick(IDS)] }, { session: "ses_child" }, { at: AT }, { wake: "w0ab12c" }, {}])
  // Leaving an ask state: sometimes clear the ask, mostly leave it for the item to keep.
  return dice.sometimes(0.2, { ask: "" })
}

const itemIn = (dice: Dice, id: string, patch: boolean): ItemInput => {
  const state = dice.pick(STATES)
  const text = `Item ${id} ${Math.floor(dice.random() * 3)}`
  return { id, state, ...dice.sometimes(Number(!patch) * 0.5 + 0.5, { text }), ...waitsOf(dice, state), ...extrasOf(dice) }
}

const stepOf = (dice: Dice): Step => {
  const roll = dice.random()
  if (roll < 0.15) return Step.Call({ input: { set: IDS.filter(() => dice.random() < 0.6).map((id) => itemIn(dice, id, false)) } })
  if (roll < 0.55) {
    const ids = IDS.filter(() => dice.random() < 0.5)
    return Step.Call({ input: { upsert: ids.map((id) => itemIn(dice, id, true)), remove: IDS.filter((id) => !ids.includes(id) && dice.random() < 0.15) } })
  }
  if (roll < 0.65) return Step.Call({ input: { remove: [dice.pick(IDS)] } })
  if (roll < 0.75) return Step.OwnerAnswersAsk({ ask: dice.pick(ASKS) })
  if (roll < 0.9) return Step.AnswerItem({ id: dice.pick(IDS), answer: dice.pick(["Yes", "No", " Rotate\n it "]) })
  if (roll < 0.96) return Step.Sweep()
  return Step.DeleteSession()
}

const generated = (seed: number, length: number): ReadonlyArray<Step> => {
  const dice = diceOf(seed)
  return Array.from({ length }, () => stepOf(dice))
}

const SEEDS = Array.from({ length: 12 }, (_, at) => at + 1)

/** The fixed script, then every seed's sequence: every checkpoint of every run over `kind`. */
const everyCheckpoint = (kind: Kind) =>
  Effect.gen(function* () {
    const fixed = yield* played(kind, "script", script)
    const runs = yield* Effect.forEach(SEEDS, (seed) => played(kind, `seed ${seed}`, generated(seed, 20)), { concurrency: 1 })
    return [fixed, ...runs].flatMap((each) => each.checkpoints)
  })

const ITEMS = ["revision", "items"]
const TOUCHED = ["touched"]

for (const kind of [fileKind, memoryKind]) {
  describe(`LV-2b queue on the ${kind.name} store`, () => {
    it.scopedLive("T1: after every step the fold of the records equals the store's own read: the revision and EVERY field of every item", () =>
      Effect.gen(function* () {
        const checkpoints = yield* everyCheckpoint(kind)
        expect(checkpoints.length).toBeGreaterThan(200)
        for (const each of checkpoints) expect([each.label, fieldsOf(each.folded, ITEMS)]).toEqual([each.label, fieldsOf(each.stored, ITEMS)])
      }).pipe(Effect.provide(BunServices.layer)),
    )

    it.scopedLive("T1 (touched): after every step the fold of the records gives the touch times the store's own read gives", () =>
      Effect.gen(function* () {
        const checkpoints = yield* everyCheckpoint(kind)
        for (const each of checkpoints) expect([each.label, fieldsOf(each.folded, TOUCHED)]).toEqual([each.label, fieldsOf(each.stored, TOUCHED)])
      }).pipe(Effect.provide(BunServices.layer)),
    )

    it.scopedLive("T5: wiped and written back from the records alone, the store reads byte for byte as before the wipe", () =>
      Effect.gen(function* () {
        const { run, checkpoints } = yield* played(kind, "script", script)
        const last = yield* Effect.orDie(Effect.fromOption(Arr.last(checkpoints)))
        const before = bytesOf(yield* run.store.read(ROOT))
        yield* run.store.remove(ROOT)
        // The rebuild: what the records fold to, written by the store's own write; a fold that is no queue writes nothing.
        const rebuilt = Schema.decodeUnknownOption(Snapshot)(entryOf(storesObserved(last.records).queues, ROOT, EMPTY_JSON))
        yield* Effect.forEach(Option.toArray(rebuilt), (snapshot) => run.store.write(ROOT, snapshot), { discard: true, concurrency: 1 })
        expect(bytesOf(yield* run.store.read(ROOT))).toBe(before)
      }).pipe(Effect.provide(BunServices.layer)),
    )

    it.scopedLive("T6: the v1 reader (the LV-2 fold at a60a3276) folds the same records without error to the old projection of the store", () =>
      Effect.gen(function* () {
        const { run, checkpoints } = yield* played(kind, "script", script)
        const last = yield* Effect.orDie(Effect.fromOption(Arr.last(checkpoints)))
        const stored = yield* run.store.read(ROOT)
        // ORACLE: the v1 projection of the store (plan 7.2's queue.set fields), as the LV-2 laws state it.
        const projection = {
          revision: stored.revision,
          items: stored.items.map((item) => ({
            id: item.id,
            text: item.text,
            state: item.state,
            ...Option.match(Option.fromUndefinedOr(item.ask), { onNone: () => ({}), onSome: (ask) => ({ ask }) }),
            ...Option.match(Option.fromUndefinedOr(item.answered), { onNone: () => ({}), onSome: (answered) => ({ answer: answered.answer }) }),
          })),
        }
        const folded = yield* foldAtV1(last.records)
        expect(entryOf(folded.queues, ROOT, EMPTY_JSON)).toEqual(jsonOf(projection))
        // The reader is not vacuous: a record it cannot read (another version) folds to no queue.
        const unread = yield* foldAtV1(last.records.map((record) => ({ ...fieldsOf(record, ["t", "sessionID", "rev", "items", "at", "id", "seq"]), v: 2 })))
        expect(entryOf(unread.queues, ROOT, EMPTY_JSON)).toEqual(EMPTY_JSON)
      }).pipe(Effect.provide(BunServices.layer)),
    )
  })
}
