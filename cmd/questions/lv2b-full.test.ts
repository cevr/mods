// LV-2b, the question sheets (mods/log-view/SPEC.md, section LV-2b; laws T2, T5, T6).
//
// The questions plugin runs in the simulated host over the store production uses (mods/questions/opencode/store.ts on
// the host's key-value storage: cmd/questions/server.ts `live`) and over the memory store. Generated sequences of
// calls are played: ask_user_async asking and withdrawing (valid and refused), the owner's answer from the tray and
// the page, a dismissal, another plugin's askFor, its answer and its withdrawFor, a subagent's question put to its
// root (`put`), and a session's deletion. After every step the fold of the records in the logs of the sessions that
// still exist must equal what the store's own `read` returns, with NO projection: the counter, every field of every
// row, the kept answers, and the rev.
//
// - T2: fold(records) deep-equals `QuestionStore.read` after every step (rows, `next`, `kept`; then `rev`, its own
//   test); and the question.ask record of an askFor says the stored row, not the call's input.
// - T5: wipe a session's sheet, write back what the records alone fold to, and the store reads byte for byte as before;
//   a compare-and-set made with a rev read before the wipe does not succeed against the rebuilt sheet.
// - T6: the v1 reader (the LV-2 fold at a60a3276, by `git show`) folds the same records as today's projection does.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, test } from "bun:test"
import { Array as Arr, Context, Data, Effect, Equal, Layer, Option, Schema } from "effect"
import { expect, it } from "effect-bun-test"
import type { AskInput } from "@dotfiles/opencode-questions/ask"
import * as MemoryStore from "@dotfiles/opencode-questions/memory/store"
import * as OpenCodeCourier from "@dotfiles/opencode-questions/opencode/courier"
import * as OpenCodeFamily from "@dotfiles/opencode-questions/opencode/family"
import * as OpenCodeStore from "@dotfiles/opencode-questions/opencode/store"
import * as OpenCodeWaits from "@dotfiles/opencode-questions/opencode/waits"
import { EMPTY, QUESTIONS, Sheet } from "@dotfiles/opencode-questions/question"
import { QuestionStore } from "@dotfiles/opencode-questions/service"
import { foldLogRecords } from "../../mods/log-view/fold.ts"
import { makeLogCollector } from "../../mods/log-view/lv2-laws.ts"
import { bytesOf, entryOf, fieldsOf, foldAtV1, jsonOf, liveRecordsIn, storesObserved } from "../../mods/log-view/lv2b-laws.ts"
import { isoOf } from "../../mods/log-view/envelope.ts"
import { QuestionAskRecord } from "../../mods/log-view/record.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as World from "../../sim/world.ts"
import { make } from "./server.ts"

const WORK = "/scratch/lv2b-questions"
const POOL = "dotfiles-opencode.pool"
const EMPTY_JSON = jsonOf(EMPTY)

const decodeRev = Schema.decodeUnknownOption(Schema.Struct({ rev: Schema.Number }))

/** The plugin's storage in the world as the store reads it: the fork's KV, `setIf` over the stored `rev` (none counts as 0). */
const storageOf = (world: World.World): OpenCodeStore.Storage => {
  const entries = () =>
    Option.getOrElse(Option.fromUndefinedOr(world.storage.get(QUESTIONS.id)), () => {
      const created = new Map<string, Schema.Json>()
      world.storage.set(QUESTIONS.id, created)
      return created
    })
  return {
    get: (key) => Effect.sync(() => entries().get(key)),
    set: (key, value) => Effect.sync(() => void entries().set(key, value)),
    setIf: (key, value, rev) =>
      Effect.sync(() => {
        const stored = Option.map(Option.fromUndefinedOr(entries().get(key)), (each) => Option.getOrElse(Option.map(decodeRev(each), (found) => found.rev), () => 0))
        if (!Equal.equals(stored, Option.fromUndefinedOr(rev))) return false
        entries().set(key, value)
        return true
      }),
    remove: (key) => Effect.sync(() => void entries().delete(key)),
    scan: ({ prefix }) => Effect.sync(() => ({ entries: [...entries().keys()].flatMap((key) => Arr.filter([{ key }], () => key.startsWith(prefix))) })),
  }
}

/** A store for one run: the plugin on it, and the store's own read and writes over what the plugin keeps. */
interface Kind {
  readonly name: string
  readonly plugin: (world: World.World) => { readonly plugin: Parameters<World.World["load"]>[0]; readonly store: Layer.Layer<QuestionStore> }
}

/** Production's store: cmd/questions/server.ts's default export, its sheets in the host's storage. */
const storageKind: Kind = {
  name: "OpenCode storage",
  plugin: (world) => ({ plugin: Plugins.questions, store: OpenCodeStore.layer(storageOf(world)) }),
}
const memoryKind: Kind = {
  name: "memory",
  plugin: () => {
    const store = MemoryStore.layer(MemoryStore.empty())
    return { plugin: make((ctx) => Layer.mergeAll(store, OpenCodeCourier.fromContext(ctx), OpenCodeFamily.fromContext(ctx), OpenCodeWaits.fromContext(ctx))), store }
  },
}

/** One step of the sheets' life. `child`: whether it is the subagent's sheet, else the root's. */
type Step = Data.TaggedEnum<{
  Ask: { readonly input: AskInput; readonly child: boolean }
  Answer: { readonly id: string; readonly answer: string; readonly via: Option.Option<string>; readonly child: boolean }
  Dismiss: { readonly id: string }
  AskFor: { readonly key: string; readonly question: string; readonly assume: string }
  WithdrawFor: { readonly key: string }
  Put: { readonly question: string }
  DeleteChild: {}
}>
const Step = Data.taggedEnum<Step>()

interface Run {
  readonly world: World.World
  readonly collector: ReturnType<typeof makeLogCollector>
  readonly store: QuestionStore["Service"]
  readonly root: string
  readonly sessions: { child: string; readonly gone: Array<string> }
}

const open = Effect.fn("Lv2bQuestions.open")(function* (kind: Kind, seed: number) {
  const collector = makeLogCollector()
  const world = World.make({ seed, script: () => World.say("Noted.") })
  const made = kind.plugin(world)
  yield* world.load(Plugins.queue(), { directory: WORK })
  yield* world.load(made.plugin, { directory: WORK })
  yield* world.load(collector.plugin, { directory: WORK })
  const root = yield* world.session(WORK, { title: "LV-2b root" })
  const child = yield* world.session(WORK, { title: "LV-2b worker", parentID: root })
  const store = Context.get(yield* Layer.build(made.store), QuestionStore)
  const run: Run = { world, collector, store, root, sessions: { child, gone: [] } }
  return run
})

const idle = (run: Run) => () => [...run.world.sessions.values()].every((session) => !session.running)
const sessionOf = (run: Run, child: boolean): string => Option.getOrElse(Option.liftPredicate(run.sessions.child, () => child), () => run.root)

const play = (run: Run, step: Step) =>
  Step.$match(step, {
    Ask: ({ input, child }) => run.world.tool(sessionOf(run, child), "ask_user_async", jsonOf(input)),
    Answer: ({ id, answer, via, child }) =>
      run.world.rpc(QUESTIONS.id, "answer", { sessionID: sessionOf(run, child), answers: [{ id, answer }], ...Option.match(via, { onNone: () => ({}), onSome: (where) => ({ via: where }) }) }),
    Dismiss: ({ id }) => run.world.rpc(QUESTIONS.id, "dismiss", { sessionID: run.root, id }),
    AskFor: ({ key, question, assume }) =>
      run.world.rpc(QUESTIONS.id, "askFor", { sessionID: run.root, plugin: POOL, key, question, options: [{ label: "Claim it" }, { label: "Don't claim", description: "Leave it" }], assume }),
    WithdrawFor: ({ key }) => run.world.rpc(QUESTIONS.id, "withdrawFor", { plugin: POOL, key }),
    Put: ({ question }) =>
      run.world.rpc(QUESTIONS.id, "put", { sessionID: run.sessions.child, to: run.root, nudge: "A subagent asks; answer it.", questions: [{ question, header: "Worker", assume: "go on" }] }),
    // The session's log goes with it: the store forgets its sheet, and no record of it is left to fold. A new worker starts.
    DeleteChild: () =>
      Effect.gen(function* () {
        yield* run.world.remove(run.sessions.child)
        run.sessions.gone.push(run.sessions.child)
        run.sessions.child = yield* run.world.session(WORK, { title: "LV-2b worker", parentID: run.root })
      }),
  }).pipe(Effect.andThen(run.world.until(idle(run), 60_000)))

/** What a run leaves after one step, for one session: the fold of the live records and the store's own read. */
interface Checkpoint {
  readonly label: string
  readonly records: ReadonlyArray<Schema.Json>
  readonly folded: Schema.Json
  readonly stored: Schema.Json
}

const checkpoints = (run: Run, label: string) =>
  Effect.suspend(() => {
    const records = liveRecordsIn(run.collector, run.world)
    const folded = storesObserved(records).questions
    return Effect.forEach(
      [run.root, run.sessions.child, ...run.sessions.gone],
      (sessionID, at) => Effect.map(run.store.read(sessionID), (stored): Checkpoint => ({ label: `${label} session ${at}`, records, folded: entryOf(folded, sessionID, EMPTY_JSON), stored: jsonOf(stored) })),
      { concurrency: 1 },
    )
  })

const played = (kind: Kind, label: string, seed: number, steps: ReadonlyArray<Step>) =>
  Effect.flatMap(open(kind, seed), (run) =>
    Effect.forEach(steps, (step, at) => Effect.andThen(play(run, step), checkpoints(run, `${kind.name} ${label} step ${at + 1} ${step._tag}`)), { concurrency: 1 }).pipe(
      Effect.map((all) => ({ run, checkpoints: all.flat() })),
    ),
  )

const port = { question: "  Which port should the dev server use?  ", header: "Port", options: [{ label: "8080", description: "The default" }, { label: "3000" }], assume: "8080\nuntil told otherwise" }

/** Every way a row is written, once: asked, answered (tray and page), dismissed, a plugin's, a subagent's put to its root, withdrawn, gone with its session. */
const script: ReadonlyArray<Step> = [
  Step.Ask({ input: { questions: [port, { question: "Keep telemetry?", assume: "yes" }] }, child: false }),
  Step.Ask({ input: { questions: [] }, child: false }),
  Step.Answer({ id: "q1", answer: "3000", via: Option.some("page"), child: false }),
  Step.AskFor({ key: "hold-1", question: "  Claim it?  ", assume: "Don't\nclaim" }),
  Step.Answer({ id: "q3", answer: "Claim it", via: Option.none(), child: false }),
  Step.Put({ question: "Rebase first?" }),
  Step.Ask({ input: { questions: [{ question: "Third?", assume: "x" }], withdraw: ["q9"] }, child: false }),
  Step.Dismiss({ id: "q2" }),
  Step.WithdrawFor({ key: "hold-1" }),
  Step.Answer({ id: "q1", answer: "yes, rebase", via: Option.some("tray"), child: true }),
  Step.Ask({ input: { questions: [{ question: "Fourth?", assume: "y" }] }, child: true }),
  Step.DeleteChild(),
  Step.Ask({ input: { questions: [{ question: "Fifth?", assume: "z" }, port] }, child: false }),
  Step.Ask({ input: { withdraw: ["q4"], why: "no longer matters" }, child: false }),
  Step.AskFor({ key: "hold-2", question: "Claim the second?", assume: "Don't claim" }),
  Step.Answer({ id: "q6", answer: "Claim it", via: Option.some("tray"), child: false }),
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

interface Dice {
  readonly random: () => number
  readonly pick: <A>(values: Arr.NonEmptyReadonlyArray<A>) => A
}
const diceOf = (seed: number): Dice => {
  const random = randomOf(seed)
  return { random, pick: (values) => Option.getOrElse(Arr.get(values, Math.floor(random() * values.length)), () => Arr.headNonEmpty(values)) }
}

const IDS: Arr.NonEmptyReadonlyArray<string> = ["q1", "q2", "q3", "q4", "q5"]
const KEYS: Arr.NonEmptyReadonlyArray<string> = ["hold-1", "hold-2"]
const ASKED: Arr.NonEmptyReadonlyArray<NonNullable<AskInput["questions"]>[number]> = [
  port,
  { question: "Keep telemetry?", assume: "yes" },
  { question: "Ship on Friday?", header: "Ship", options: [{ label: "Yes (Recommended)" }, { label: "No" }], assume: "Yes" },
  { question: " Two  spaces? ", assume: " keep\n both " },
]

const askOf = (dice: Dice): AskInput => {
  const roll = dice.random()
  if (roll < 0.1) return { questions: [] }
  if (roll < 0.2) return { withdraw: [dice.pick(IDS)], why: "no longer matters" }
  if (roll < 0.3) return { questions: [dice.pick(ASKED)], withdraw: [dice.pick(IDS)] }
  if (roll < 0.6) return { questions: [dice.pick(ASKED), dice.pick(ASKED)] }
  return { questions: [dice.pick(ASKED)] }
}

const stepOf = (dice: Dice): Step => {
  const roll = dice.random()
  const child = dice.random() < 0.25
  if (roll < 0.3) return Step.Ask({ input: askOf(dice), child })
  if (roll < 0.55) return Step.Answer({ id: dice.pick(IDS), answer: dice.pick(["yes", " 3000 ", "Claim it", "no\nnot yet"]), via: dice.pick([Option.none(), Option.some("tray"), Option.some("page")]), child })
  if (roll < 0.65) return Step.Dismiss({ id: dice.pick(IDS) })
  if (roll < 0.77) return Step.AskFor({ key: dice.pick(KEYS), question: dice.pick(["Claim it?", "  Claim it?  "]), assume: dice.pick(["Don't claim", "Don't\nclaim"]) })
  if (roll < 0.84) return Step.WithdrawFor({ key: dice.pick(KEYS) })
  if (roll < 0.95) return Step.Put({ question: dice.pick(["Rebase first?", " Rebase  first? "]) })
  return Step.DeleteChild()
}

const generated = (seed: number, length: number): ReadonlyArray<Step> => {
  const dice = diceOf(seed)
  return Array.from({ length }, () => stepOf(dice))
}

const SEEDS = Array.from({ length: 10 }, (_, at) => at + 1)

/** The fixed script, then every seed's sequence: every checkpoint of every run over `kind`. */
const everyCheckpoint = (kind: Kind) =>
  Effect.gen(function* () {
    const fixed = yield* played(kind, "script", 1, script)
    const runs = yield* Effect.forEach(SEEDS, (seed) => played(kind, `seed ${seed}`, seed, generated(seed, 18)), { concurrency: 1 })
    return [fixed, ...runs].flatMap((each) => each.checkpoints)
  })

const ROWS = ["next", "rows", "kept"]
const REV = ["rev"]
/** Every field a question record has but its version. */
const RECORD_FIELDS = ["t", "id", "callID", "seq", "sessionID", "asked", "ids", "answers", "dismissed", "via", "at"]

const decodeAsk = Schema.decodeUnknownOption(QuestionAskRecord)

for (const kind of [storageKind, memoryKind]) {
  describe(`LV-2b questions on the ${kind.name} store`, () => {
    it.scopedLive("T2: after every step the fold of the records equals the store's own read: the counter, EVERY field of every row, the kept answers", () =>
      Effect.gen(function* () {
        const all = yield* everyCheckpoint(kind)
        expect(all.length).toBeGreaterThan(400)
        for (const each of all) expect([each.label, fieldsOf(each.folded, ROWS)]).toEqual([each.label, fieldsOf(each.stored, ROWS)])
      }),
    )

    it.scopedLive("T2 (rev): after every step the fold of the records gives the rev the store's own read gives", () =>
      Effect.gen(function* () {
        const all = yield* everyCheckpoint(kind)
        for (const each of all) expect([each.label, fieldsOf(each.folded, REV)]).toEqual([each.label, fieldsOf(each.stored, REV)])
      }),
    )

    it.scopedLive("T2 (askFor): the question.ask record of a plugin's question says the stored row (question trimmed, assumption on one line, its askedAt), not the call's input", () =>
      Effect.gen(function* () {
        const { run } = yield* played(kind, "askFor", 1, [Step.AskFor({ key: "hold-1", question: "  Claim it?  ", assume: "Don't\nclaim" })])
        const sheet = yield* run.store.read(run.root)
        const recorded = liveRecordsIn(run.collector, run.world).flatMap((record) => Option.toArray(decodeAsk(record))).flatMap((record) => record.asked)
        expect(recorded.map((asked) => ({ id: asked.id, question: asked.question, assume: asked.assume, askedAt: asked.askedAt }))).toEqual(
          sheet.rows.map((row) => ({ id: row.id, question: row.question, assume: row.assume, askedAt: isoOf(row.askedAt) })),
        )
      }),
    )

    it.scopedLive("T5: a sheet wiped and written back from the records alone reads byte for byte as before the wipe (the rev set aside: see the todo)", () =>
      Effect.gen(function* () {
        const { run, checkpoints: all } = yield* played(kind, "script", 1, script)
        const last = yield* Effect.orDie(Effect.fromOption(Arr.last(all)))
        const before = bytesOf(fieldsOf(jsonOf(yield* run.store.read(run.root)), ROWS))
        yield* run.store.remove(run.root)
        // The rebuild: what the records fold to, written by the store's own replace; a fold that is no sheet writes nothing.
        const rebuilt = Schema.decodeUnknownOption(Sheet)(entryOf(storesObserved(last.records).questions, run.root, EMPTY_JSON))
        yield* Effect.forEach(Option.toArray(rebuilt), (sheet) => run.store.replace(run.root, sheet), { discard: true, concurrency: 1 })
        expect(bytesOf(fieldsOf(jsonOf(yield* run.store.read(run.root)), ROWS))).toBe(before)
      }),
    )

    it.scopedLive("T5 (no lost update): after a wipe and a rebuild, a compare-and-set made with a rev read before the wipe does not succeed against different content", () =>
      Effect.gen(function* () {
        const { run } = yield* played(kind, "cas", 1, [Step.Ask({ input: { questions: [port] }, child: false })])
        // A writer reads the sheet (one question, its rev) and holds it.
        const held = yield* run.store.read(run.root)
        yield* play(run, Step.Ask({ input: { questions: [{ question: "Keep telemetry?", assume: "yes" }] }, child: false }))
        const current = yield* run.store.read(run.root)
        expect(current.rows.length).toBe(2)
        // The rebuild, whatever folded its content: the sheet as it read before the wipe, written by the store's own replace.
        yield* run.store.remove(run.root)
        yield* run.store.replace(run.root, current)
        // The held rev is older than the content now stored: its write must lose, as it would have without the rebuild.
        const wrote = yield* run.store.writeIf(run.root, { ...held, rows: [] }, Option.fromUndefinedOr(held.rev))
        expect([wrote, (yield* run.store.read(run.root)).rows.length]).toEqual([false, 2])
      }),
    )

    it.scopedLive("T6: the v1 reader (the LV-2 fold at a60a3276) folds the same records without error, as today's projection does", () =>
      Effect.gen(function* () {
        const { run, checkpoints: all } = yield* played(kind, "script", 1, script)
        const last = yield* Effect.orDie(Effect.fromOption(Arr.last(all)))
        expect(last.records.length).toBeGreaterThan(5)
        const folded = yield* foldAtV1(last.records)
        expect(jsonOf(folded.questions)).toEqual(jsonOf(foldLogRecords(last.records).questions))
        expect(Object.keys(folded.questions)).toContain(run.root)
        // The reader is not vacuous: records it cannot read (another version) fold to no sheet.
        const unread = yield* foldAtV1(last.records.map((record) => ({ ...fieldsOf(record, RECORD_FIELDS), v: 2 })))
        expect(unread.questions).toEqual({})
      }).pipe(Effect.provide(BunServices.layer)),
    )
  })
}

test.todo(
  "LV-2b open question (sheet rev): after a wipe and a rebuild, must the sheet read at the exact rev it had (QuestionStore.replace restarts at 1, so the store would need a write that sets it), or is it enough that no rev read before the wipe matches after it?",
)

test.todo(
  "LV-2b open question (refused delivery): an answer recorded on the sheet whose delivery the session refuses has no message to carry a record, so the store holds an answer no log names: where does the record of that write live?",
)

test.todo(
  "LV-2b open question (archived session): an archived (ended) session's sheet is forgotten while its log stays and admits no synthetic message: where is the record of that forget, so the fold of its log is empty too?",
)
