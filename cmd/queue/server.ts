/**
 * The queue as an OpenCode server plugin. The composition root: it decodes the
 * options, builds the queue model (`@dotfiles/opencode-queue/model`) on its
 * file store, registers the `queue` tool and answers the queue RPC
 * (`@dotfiles/opencode-queue/queue`, `QUEUE`) the sidebar reads.
 *
 * - `queue({ set } | { upsert?, remove? })` changes the calling session's
 *   queue and answers with the open items' counts and the items it changed; a
 *   call with nothing answers with the whole queue. A subagent keeps its own queue; the sidebar
 *   shows the root session's. The tool is an ordinary tool, so a kernel cell
 *   reaches it as `tools.queue(...)`; such a call leaves no tool part in the
 *   transcript, which is why the queue lives in the store and not in parts.
 * - `get({ sessionID })` answers `{ revision, items }`; the revision goes up
 *   with every change, so a reader polls cheaply.
 * - A deleted session's queue goes.
 * - A write that names an ask (an item's `ask`, written or kept by a patch,
 *   on a needs-you or waiting item) goes through only while that ask is an
 *   open owner question: the questions plugin's `answered({ sessionID, id })`
 *   says so, for the calling session or the one the ref `<session>:<id>`
 *   names. An answered, closed or unknown ask, or a questions plugin that does
 *   not answer, refuses the whole call and says what to do. Items already
 *   stored are never checked: they load and show as they were.
 * - Pressing an item in the Queue tab opens the host's question form for it
 *   (`@dotfiles/opencode-queue/answer`); its submit comes back as the host's
 *   `form.replied` event, and the owner's answer goes to the session that
 *   owns the queue as one message that wakes it. The item only records that
 *   an answer went; the agent decides what follows.
 * - Every few minutes a sweep (`@dotfiles/opencode-queue/fresh`) reads this
 *   location's recently active root sessions' queues and sends a session whose
 *   items look stale one short note asking its agent to check them: at most
 *   one an hour per session, never changing a queue itself.
 *
 * Options (all optional; an absent one takes its default, a malformed one stops the plugin):
 * - `dir`: where the queues are kept, default `$XDG_STATE_HOME/opencode-queue`
 *   (`~/.local/state/opencode-queue`), one JSON file per session.
 */
import { Plugin, Tool } from "@opencode/plugin/effect"
import * as TuiDirs from "@dotfiles/decider/tui-dirs"
import { join } from "node:path"
import { Array as Arr, Context, Effect, Layer, Option, Schedule, Schema, Stream } from "effect"
import { DIGEST } from "@dotfiles/opencode-digest/event"
import * as Relay from "@dotfiles/opencode-digest/relay"
import { answersOf } from "@dotfiles/opencode-queue/answer"
import { answerText, DESCRIPTION } from "@dotfiles/opencode-queue/description"
import * as FileStore from "@dotfiles/opencode-queue/filestore/store"
import * as Fresh from "@dotfiles/opencode-queue/fresh"
import * as Model from "@dotfiles/opencode-queue/model"
import * as Host from "@dotfiles/opencode-queue/opencode/host"
import type { Item, ItemInput } from "@dotfiles/opencode-queue/item"
import { AnswerInput, type AnswerReply, explain, QUEUE, QueueInput, type Rejection } from "@dotfiles/opencode-queue/queue"
import { type NoteRefused, QueueHost, type QueueStore, type QueueUnreadable, type QueueUnwritable } from "@dotfiles/opencode-queue/service"
import { callKey, makeCallTracker, makeSequencer, nowIso } from "../../mods/log-view/envelope.ts"
import type { QueueItemRecord, QueueSetRecord } from "../../mods/log-view/record.ts"

/**
 * An option that takes `fallback` when absent. A present value must decode.
 * `undefined` counts as absent: a host passing options in-process leaves an
 * unset one undefined, and a JSON config cannot write it.
 */
const withDefault =
  <A>(fallback: A) =>
  <S extends Schema.Codec<A, any, never, never>>(schema: S) =>
    schema.pipe(Schema.withDecodingDefaultType(Effect.succeed(fallback)))

const stateHome = () => TuiDirs.dirs().state

export const Options = Schema.Struct({
  dir: Schema.NonEmptyString.pipe(withDefault(join(stateHome(), "opencode-queue"))),
})
export type Options = typeof Options.Type

/** The live store: a JSON file per session under `dir`. */
export const live = (options: Options): Layer.Layer<QueueStore> => FileStore.layer(options.dir)

/** What the agent reads when a change fails: why it was refused, or what went wrong with the store. */
const messageOf = (failure: Rejection | QueueUnreadable | QueueUnwritable | NoteRefused) => {
  if (failure._tag === "NoteRefused") return `The answer did not reach the session: ${failure.message}`
  if (failure._tag === "QueueUnreadable") return `The queue could not be read: ${failure.message}`
  if (failure._tag === "QueueUnwritable") return `The queue could not be saved: ${failure.message}`
  return explain(failure)
}

/** The one method of the questions plugin's RPC the ask check calls, as it defines it (id kept in step with `QUESTIONS`). */
export const QUESTIONS_ANSWERED = {
  id: "dotfiles-opencode.questions",
  methods: { answered: { input: { type: "object", properties: { sessionID: { type: "string" }, id: { type: "string" } }, required: ["sessionID", "id"] }, output: { type: "object" } } },
  events: {},
} as const

/** What `answered` says of an owner question: only `state` is read. */
const Seen = Schema.Struct({ state: Schema.Literals(["answered", "open", "unknown"]) })

/** A stored item as its record says it: every field the store wrote (`text` as `title`, `answered` as `answer` and `answeredAt`). */
export const itemRecordOf = (item: Item): typeof QueueItemRecord.Type => {
  const { text, answered, ...rest } = item
  return {
    ...rest,
    title: text,
    ...Option.match(Option.fromUndefinedOr(answered), { onNone: () => ({}), onSome: (given) => ({ answer: given.answer, answeredAt: given.at }) }),
  }
}

/** The states whose items wait on something, and so may name an ask. */
const WAITS: ReadonlyArray<string> = ["needs-you", "waiting"]

/** A field as a write leaves it: as written, '' clearing it, else as it was. */
const kept = (written: Option.Option<string>, had: Option.Option<string>) =>
  Option.filter(
    Option.map(Option.orElse(written, () => had), (value) => value.trim()),
    (value) => value !== "",
  )

/**
 * The asks a change makes its items wait on, each with the first item naming it: a needs-you or waiting item's `ask`,
 * written or kept by a patch. A removed or done item names none.
 */
export const asksOf = (input: QueueInput, stored: ReadonlyArray<Item>): ReadonlyArray<{ readonly ask: string; readonly item: string }> => {
  const written = Option.getOrElse(Option.orElse(Option.fromNullishOr(input.set), () => Option.fromNullishOr(input.upsert)), Arr.empty<ItemInput>)
  const named = written.flatMap((each) => {
    const item = each.id.trim()
    const had = Arr.findFirst(stored, (one) => one.id === item)
    const state = kept(Option.fromNullishOr(each.state), Option.map(had, (one) => one.state))
    const ask = kept(Option.fromNullishOr(each.ask), Option.flatMapNullishOr(had, (one) => one.ask))
    return Option.toArray(Option.map(Option.filter(Option.zipWith(state, ask, (state, ask) => ({ state, ask })), (both) => WAITS.includes(both.state)), (both) => ({ ask: both.ask, item })))
  })
  return Arr.dedupeWith(named, (left, right) => left.ask === right.ask)
}

/** The session and question id an ask names: a ref `<session>:<id>`, else a question of the calling session. */
const questionOf = (ask: string, sessionID: string) =>
  Option.match(Option.liftPredicate(ask.lastIndexOf(":"), (at) => at > 0), {
    onNone: () => ({ sessionID, id: ask }),
    onSome: (at) => ({ sessionID: ask.slice(0, at), id: ask.slice(at + 1) }),
  })

/** What each state of an item's ask lets the write do: go on while open; else why not, and what to do. */
const askOutcome = (item: string, ask: string) => ({
  open: () => Effect.void,
  answered: () =>
    Effect.fail(`Nothing changed: item "${item}" waits on ask ${ask}, which the owner has answered. Act on the answer, then set the item done, or ask again (ask_user_async) and set ask to the new id.`),
  unknown: () =>
    Effect.fail(
      `Nothing changed: item "${item}" names ask ${ask}, which is not an open question of yours (never asked here, withdrawn, dismissed or put to another session). Ask it (ask_user_async) and set ask to its id, or say what the item waits on: after, session or at.`,
    ),
})

const sessionOf = (input: unknown) =>
  typeof input === "object" && input !== null && "sessionID" in input && typeof input.sessionID === "string" ? input.sessionID : ""

/** The plugin on `externals`: the file store in OpenCode, the memory store in the seam test. */
export const make = (externals: (options: Options) => Layer.Layer<QueueStore>) =>
  Plugin.define({
    id: "dotfiles-opencode.queue",
    effect: Effect.fn("Queue.plugin")(function* (ctx) {
      // A malformed option is a mistake in the config: the plugin does not start, and says which.
      const options = yield* Schema.decodeUnknownEffect(Options)(ctx.options).pipe(
        Effect.mapError((error) => new Error(`dotfiles-opencode.queue: invalid options: ${error.message}`)),
        Effect.orDie,
      )
      // One store for the model and the sweep, so the sweep reads what the tool wrote. The model sends the owner's
      // answers through the host, a plain view of the context: building it reads nothing of the host.
      const store = Layer.succeedContext(yield* Layer.build(externals(options)))
      // Each change's items go to the digest through its RPC, held while the digest plugin is not up.
      const digest = Relay.layer((line) => ctx.rpc(DIGEST).append({ line }))
      const sequencer = yield* makeSequencer(ctx)
      const calls = yield* makeCallTracker()
      const baseHost = Context.get(yield* Layer.build(Host.fromContext(ctx)), QueueHost)
      const stampedHost = Layer.succeed(
        QueueHost,
        QueueHost.of({
          ...baseHost,
          note: (sessionID, text, description, wake, kind, record) =>
            Option.match(Option.fromUndefinedOr(record), {
              onNone: () => baseHost.note(sessionID, text, description, wake, kind),
              onSome: (rec) =>
                Effect.gen(function* () {
                  const seq = yield* sequencer.next(sessionID)
                  const stamped = Option.match(Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))(rec), {
                    onNone: () => rec,
                    onSome: (obj) => ({ ...obj, seq }),
                  })
                  return yield* baseHost.note(sessionID, text, description, wake, kind, stamped)
                }),
            }),
        }),
      )
      const queue = Context.get(yield* Layer.build(Model.layer.pipe(Layer.provide(stampedHost), Layer.provide(store), Layer.provide(digest))), Model.QueueModel)

      // A queue that cannot be read fails the call, and the sidebar keeps what it drew.
      // `answer` is the Queue tab's form submit by another way (the digest page): the same send, and it says when it
      // replaced an answer the item already had.
      const answer: Parameters<typeof ctx.rpc.register<typeof QUEUE>>[1]["answer"] = (input) =>
        Schema.decodeUnknownEffect(AnswerInput)(input).pipe(
          Effect.matchEffect({
            onFailure: (error) => Effect.succeed<AnswerReply>({ ok: false, message: `malformed request: ${error.message}` }),
            onSuccess: ({ sessionID, id, answer: given }) =>
              Effect.gen(function* () {
                const before = Option.flatMap(Arr.findFirst((yield* queue.get(sessionID)).items, (item) => item.id === id), (item) => Option.fromUndefinedOr(item.answered))
                yield* queue.answer(sessionID, id, given)
                return Option.match(before, { onNone: (): AnswerReply => ({ ok: true }), onSome: (replaced): AnswerReply => ({ ok: true, replaced }) })
              }).pipe(Effect.catch((failure) => Effect.succeed<AnswerReply>({ ok: false, message: messageOf(failure) }))),
          }),
        )
      // `complete`: the snapshot read whole (a failed read dies, so the caller sees an error, never an empty queue).
      // `covers`: "host": the queues are files under one state dir per host, every session's.
      yield* ctx.rpc.register(QUEUE, { get: (input) => queue.get(sessionOf(input)).pipe(Effect.map((snapshot) => ({ ...snapshot, complete: true as const, covers: "host" as const })), Effect.orDie), answer }).pipe(Effect.orDie)

      // Each ask a write names is an open owner question, read from the questions plugin now; else the refusal says what to do.
      const askHeld = (sessionID: string, input: QueueInput) =>
        Effect.gen(function* () {
          const stored = yield* queue.get(sessionID).pipe(
            Effect.map((snapshot) => snapshot.items),
            Effect.orElseSucceed((): ReadonlyArray<Item> => []),
          )
          yield* Effect.forEach(asksOf(input, stored), ({ ask, item }) =>
            Effect.suspend(() => ctx.rpc(QUESTIONS_ANSWERED).answered(questionOf(ask, sessionID))).pipe(
              Effect.timeout("5 seconds"),
              Effect.flatMap(Schema.decodeUnknownEffect(Seen)),
              Effect.mapError(() => `Nothing changed: the questions plugin did not answer, so ask ${ask} of item "${item}" cannot be checked now; try again.`),
              Effect.flatMap(({ state }) => askOutcome(item, ask)[state]()),
            ),
          { discard: true })
        })

      yield* ctx.tool.transform((editor) => {
        editor.add({
          name: "queue",
          description: DESCRIPTION,
          input: QueueInput,
          // A direct tool beside the others, so it is offered without code mode and reached from a kernel cell.
          options: { codemode: false },
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* askHeld(context.sessionID, input).pipe(Effect.mapError((message) => new Tool.Error({ message })))
              const { snapshot, difference } = yield* queue.change(context.sessionID, input).pipe(
                Effect.mapError((failure) => new Tool.Error({ message: messageOf(failure), error: failure })),
              )
              const content = [{ type: "text" as const, text: answerText(input, snapshot.items, difference) }]
              // One record per write the store made: every call of a kernel cell shares the cell's call id, so the claim
              // and the record's id carry the queue's revision after the write. A call that wrote nothing (a host's retry
              // of a write already recorded) claims a key already claimed and adds no record.
              const fresh = yield* calls.claim(callKey(context.sessionID, context.messageID, context.id, "queue") + "\u0000" + snapshot.revision)
              if (!fresh) return { content }
              const seq = yield* sequencer.next(context.sessionID)
              const at = yield* nowIso
              const items = snapshot.items.map(itemRecordOf)
              const record: typeof QueueSetRecord.Type = {
                v: 1,
                t: "queue.set",
                id: context.id + ":r" + snapshot.revision,
                callID: context.id,
                seq,
                sessionID: context.sessionID,
                rev: snapshot.revision,
                items,
                ...Option.match(Option.fromUndefinedOr(snapshot.touched), { onNone: () => ({}), onSome: (touched) => ({ touched }) }),
                at,
              }
              return { content, metadata: { record } }
            }),
        })
      })

      // A deleted session's queue goes.
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: ["session.deleted"] }).pipe(
          Stream.runForEach((event) => queue.forget(event.data.sessionID).pipe(Effect.ignoreCause)),
          Effect.ignoreCause,
        ),
      )

      // The owner's answer to an item, off the host's form: one message to the session that owns the queue.
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: ["form.replied"] }).pipe(
          Stream.runForEach((event) =>
            Effect.forEach(
              answersOf(event.data.answer),
              (given) =>
                queue.answer(given.root, given.id, given.answer).pipe(
                  Effect.catchCause((cause) => Effect.logWarning("queue: the owner's answer did not reach its session", { sessionID: given.root, id: given.id, cause })),
                ),
              { discard: true },
            ),
          ),
          Effect.ignoreCause,
        ),
      )

      // The staleness sweep, last and on its own fiber: nothing of it runs or can fail before the tool and the RPC
      // answer. A pass every few minutes after a first wait, each on its own, so a failure is logged and skips only it.
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          const freshness = Context.get(yield* Layer.build(Fresh.layer.pipe(Layer.provide(Host.fromContext(ctx)), Layer.provide(store))), Fresh.Freshness)
          yield* Effect.sleep(Fresh.FIRST_AFTER)
          yield* freshness.sweep.pipe(
            Effect.ignoreCause({ log: "Warn", message: "queue: a staleness pass failed" }),
            Effect.repeat(Schedule.spaced(Fresh.SWEEP_EVERY)),
          )
        }).pipe(Effect.ignoreCause({ log: "Warn", message: "queue: the staleness sweep stopped" })),
      )
    }),
  })

export default make(live)
