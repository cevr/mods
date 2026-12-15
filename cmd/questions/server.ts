/**
 * Background questions as an OpenCode server plugin. The composition root: it
 * builds the questions model (`@dotfiles/opencode-questions/model`) on the
 * plugin's storage and the session inbox, registers the `ask_user_async` tool
 * and answers the questions RPC (`@dotfiles/opencode-questions/question`,
 * `QUESTIONS`) the tray and the /answer pane read.
 *
 * - `ask_user_async({ questions?, withdraw? })` asks in the calling session and
 *   returns at once with the ids and assumptions; the agent carries on. A
 *   subagent's questions are its own, and its answer goes to it; they show,
 *   and are answered, in the root session's tray and form with its own. A
 *   direct tool, so a kernel cell reaches it as `tools.ask_user_async(...)`.
 * - `open({ sessionIDs })`, `answer(...)`, `dismiss(...)` for the TUI; every
 *   change publishes `changed({ sessionID })`.
 * - `askFor`, `asked`, `withdrawFor` for another plugin (the pool): it asks
 *   the owner in a session under its own key, once per key; the question shows
 *   in the tray and form like the agent's, but its answer is no message: it
 *   waits on the row until the plugin reads it (`asked`, on a `changed`) and
 *   withdraws it. The agent cannot withdraw, replace or drop it.
 * - The TUI's /answer opens the host's question form, in the session on
 *   screen, for its open questions and its subagents'
 *   (`@dotfiles/opencode-questions/form`); its submit comes back as the host's
 *   `form.replied` event, and the answers each asking session was given
 *   arrive in it as one synthetic steer message that wakes it when idle. The
 *   root of a subagent's tree gets a notice of the subagent's answers, which
 *   does not wake it. ctrl+x on a tab dismisses its question (the form's one
 *   action): beside answers the message names it; alone, nothing is sent.
 *   Answers recorded but not delivered go with the session's next answer, and
 *   when the plugin starts.
 * - `answered({ sessionID, id })` for the orchestrate plugin: the owner
 *   question as a decision reads it; the sheet keeps the owner's answers
 *   (id, question, answer, time; the newest `MAX_KEPT`) after they are sent.
 *   `kept({ sessionID })` lists them, for a commitments refusal's call.
 * - A deleted or archived session's questions go, its kept answers with them.
 */
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Array as Arr, Context, Effect, Layer, Match, Option, Predicate, Ref, Schedule, Schema, Semaphore, Stream } from "effect"
import { callKey, isoOf, makeCallTracker, makeSequencer, nowIso, withRecords } from "../../mods/log-view/envelope.ts"
import { type QuestionAnswerRecord, type QuestionAskRecord, type QuestionDismissRecord, QuestionSheetRecord, type QuestionWithdrawRecord } from "../../mods/log-view/record.ts"
import type { Asked } from "@dotfiles/opencode-questions/ask"
import type { Letter } from "@dotfiles/opencode-questions/reply"
import { DIGEST } from "@dotfiles/opencode-digest/event"
import * as Relay from "@dotfiles/opencode-digest/relay"
import { AskedQuestion, AskInput, DESCRIPTION, explain, NAME, receipt } from "@dotfiles/opencode-questions/ask"
import * as Report from "@dotfiles/opencode-questions/ledger/report"
import * as Model from "@dotfiles/opencode-questions/model"
import * as OpenCodeCourier from "@dotfiles/opencode-questions/opencode/courier"
import * as OpenCodeFamily from "@dotfiles/opencode-questions/opencode/family"
import * as OpenCodeStore from "@dotfiles/opencode-questions/opencode/store"
import * as OpenCodeWaits from "@dotfiles/opencode-questions/opencode/waits"
import { replyOf } from "@dotfiles/opencode-questions/form"
import { AskFor, Choice, Given, type Row, Sheet, Via, type Open, type OwnerQuestion, type PluginAsked, type Put, QUESTIONS, type Rejection, type Reply } from "@dotfiles/opencode-questions/question"
import { Changes, Courier, type DeliveryRefused, type Family, QuestionStore, type QuestionsUnreadable, type Waits } from "@dotfiles/opencode-questions/service"
import { ASK_ORCHESTRATOR_TOOL, HANDLES_LIST, KERNEL_TOOL, Listed, untold } from "@dotfiles/opencode-questions/kept"

/** The live externals: the plugin's storage, the session inbox, and who each session is. */
export const live = (ctx: Plugin.Context): Layer.Layer<QuestionStore | Courier | Family | Waits, OpenCodeStore.NoConditionalWrite> =>
  Layer.mergeAll(OpenCodeStore.fromContext(ctx), OpenCodeCourier.fromContext(ctx), OpenCodeFamily.fromContext(ctx), OpenCodeWaits.fromContext(ctx))

/**
 * How often the due pass looks for owed questions past due (REASK_MS after they were last put to the owner): one is
 * put again at most this long after it is due, and a question due during the rest, once, this long after it ends.
 */
export const PASS_EVERY = "10 minutes"

/** How often a hold reads whether the subagent still waits on its question (the hooks below). */
export const HOLD_EVERY = "1 second"

/** The sessions that made a blocking ask in this process, whose kept call the hold reads; one set for every location's copy. */
const blockers = new Set<string>()

/**
 * The storage key that marks a session that made a blocking ask, kept across a restart: the hold reads its questions
 * only then, since a question put without blocking (the RPC's `block` absent) lets its asker go on.
 */
const blockingKeyOf = (sessionID: string) => `blocking:${sessionID}`

/** The value of that key for an ask a kernel cell made (a cut may keep it as a handle): a wake holds its asker then. */
const KEPT_MARK = "kept"

/** The sessions whose own kernel call runs now, in this process: an ask made then is a cell's. */
const inKernel = new Set<string>()

/** The sessions whose running kernel call's cell made a blocking ask: only that call's end is held. */
const cellAsks = new Set<string>()

/** A host session id, as the host's session API takes it. */
const SessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))


/** What the agent or the user reads when a call fails. */
/** The questions one session's part of a form submit names: those answered, then those dismissed. */
const idsOf = (reply: { readonly answers: ReadonlyArray<{ readonly id: string }>; readonly dismissed: ReadonlyArray<string> }) => [...reply.answers.map((given) => given.id), ...reply.dismissed]

const messageOf = (failure: Rejection | QuestionsUnreadable | DeliveryRefused) => {
  if (failure._tag === "QuestionsUnreadable") return `The questions could not be read: ${failure.message}`
  if (failure._tag === "DeliveryRefused")
    return failure.gone ? "The session that asked is gone." : `The answer is saved and goes when the session takes it: ${failure.message}`
  return explain(failure)
}

const OpenInput = Schema.Struct({ sessionIDs: Schema.Array(Schema.String) })
const AnswerInput = Schema.Struct({ sessionID: Schema.String, answers: Schema.Array(Given), via: Schema.optional(Via) })
const DismissInput = Schema.Struct({ sessionID: Schema.String, id: Schema.String })
/** One question of one session, by its id: what `answered` reads. */
const AnsweredInput = DismissInput
/** One session: what `kept` reads. */
const KeptInput = Schema.Struct({ sessionID: Schema.String })
const AskForInput = Schema.Struct({
  sessionID: Schema.String,
  plugin: Schema.String,
  key: Schema.String,
  question: Schema.String,
  header: Schema.optional(Schema.String),
  options: Schema.optional(Schema.Array(Choice)),
  assume: Schema.String,
})
const PutInput = Schema.Struct({
  sessionID: Schema.String,
  to: Schema.String,
  nudge: Schema.String,
  questions: Schema.optional(Schema.Array(AskedQuestion)),
  withdraw: Schema.optional(Schema.Array(Schema.String)),
  block: Schema.optional(Schema.Boolean),
})
const ReplyInput = Schema.Struct({ by: Schema.String, answers: Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.String })) })
const PluginInput = Schema.Struct({ plugin: Schema.String })
const WithdrawForInput = Schema.Struct({ plugin: Schema.String, key: Schema.String })

const done: Reply = { ok: true }
const refused = (failure: Rejection | QuestionsUnreadable | DeliveryRefused): Reply => ({ ok: false, message: messageOf(failure) })
/** A refusal because none of it was open any more: another answer closed it first. */
const closedOf = (failure: Rejection | QuestionsUnreadable | DeliveryRefused): Pick<Reply, "closed"> =>
  Match.value(failure).pipe(
    Match.tag("NotOpen", (): Pick<Reply, "closed"> => ({ closed: true })),
    Match.orElse(() => ({})),
  )

class InvalidOptions extends Schema.TaggedError<InvalidOptions>()("InvalidOptions", { message: Schema.String }) {}

const malformed = (error: Schema.SchemaError): Reply => ({ ok: false, message: `malformed request: ${error.message}` })

const encodeLogJson = Schema.decodeUnknownSync(Schema.Json)

const encodeSheet = Schema.encodeSync(Sheet)
const decodeSheetRecord = Schema.decodeUnknownSync(QuestionSheetRecord)
const decodeFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

/** A sheet as the store read it back, in the form a record carries it (LV-2b). */
type StoredSheet = typeof QuestionSheetRecord.Type

/** The sheet the store holds, as a record carries it; none when it does not read. */
const storedSheetOf = (store: QuestionStore["Service"], sessionID: string): Effect.Effect<Option.Option<StoredSheet>> =>
  store.read(sessionID).pipe(
    Effect.map((sheet) => Option.some(decodeSheetRecord(encodeSheet(sheet)))),
    Effect.orElseSucceed(() => Option.none<StoredSheet>()),
  )

/**
 * `records` each with the sheet as stored (LV-2b), and on a letter's records the letter's id (`delivered`): what a
 * record says of the sheet is what the store read back after the write, never the call's input.
 */
const withSheet = (records: ReadonlyArray<Schema.Json>, sheet: Option.Option<StoredSheet>, delivered: Option.Option<string> = Option.none()): ReadonlyArray<Schema.Json> =>
  records.map((record) =>
    Option.match(decodeFields(record), {
      onNone: () => record,
      onSome: (fields) =>
        encodeLogJson({
          ...fields,
          ...Option.match(sheet, { onNone: () => ({}), onSome: (stored) => ({ sheet: stored }) }),
          ...Option.match(delivered, { onNone: () => ({}), onSome: (id) => ({ delivered: id }) }),
        }),
    }),
  )

/** An asked question as its record says it: the row the store keeps (trimmed, its assumption on one line, its time). */
const askedItemOf = (row: Pick<Row, "id" | "question" | "assume" | "askedAt" | "sessionID" | "header" | "options" | "asks">): (typeof QuestionAskRecord.Type)["asked"][number] => ({
  id: row.id,
  question: row.question,
  assume: row.assume,
  askedAt: isoOf(row.askedAt),
  asks: Option.getOrElse(Option.fromUndefinedOr(row.asks), () => 1),
  sessionID: row.sessionID,
  ...Option.match(Option.fromUndefinedOr(row.header), { onNone: () => ({}), onSome: (header) => ({ header }) }),
  ...Option.match(Option.fromUndefinedOr(row.options), { onNone: () => ({}), onSome: (options) => ({ options: options.map((option) => ({ label: option.label, ...Option.match(Option.fromUndefinedOr(option.description), { onNone: () => ({}), onSome: (description) => ({ description }) }) })) }) }),
})

/** The rows of the sheet as stored, by id. */
const storedRows = (sheet: Option.Option<StoredSheet>): ReadonlyMap<string, Row> =>
  new Map(Option.match(Option.flatMap(sheet, (stored) => Schema.decodeUnknownOption(Sheet)(stored)), { onNone: () => [], onSome: (decoded) => decoded.rows.map((row): readonly [string, Row] => [row.id, row]) }))

const buildAskWithdrawRecords = Effect.fn("Questions.buildAskWithdrawRecords")(function* (
  sessionID: string,
  callID: string,
  asked: Asked,
  nextSeq: (sid: string) => Effect.Effect<number>,
  sheet: Option.Option<StoredSheet>,
  /** The ids' own part: the sheet's rev after the write, for the tool's calls (one cell's calls share a call id). */
  written: Option.Option<string> = Option.none(),
) {
  const at = yield* nowIso
  const idOf = (kind: string) => Option.match(written, { onNone: () => `${callID}:${kind}`, onSome: (rev) => `${callID}:r${rev}:${kind}` })
  const rows = storedRows(sheet)
  const records: Array<Schema.Json> = []
  if (asked.opened.length > 0) {
    const seq = yield* nextSeq(sessionID)
    const askRecord: typeof QuestionAskRecord.Type = {
      v: 1,
      t: "question.ask",
      id: idOf("ask"),
      callID,
      seq,
      sessionID,
      asked: asked.opened.map((q) => askedItemOf(Option.getOrElse(Option.fromUndefinedOr(rows.get(q.id)), () => q))),
      at,
    }
    records.push(encodeLogJson(askRecord))
  }
  if (asked.closed.length > 0) {
    const seq = yield* nextSeq(sessionID)
    const withdrawRecord: typeof QuestionWithdrawRecord.Type = {
      v: 1,
      t: "question.withdraw",
      id: idOf("withdraw"),
      callID: `${callID}:withdraw`,
      seq,
      sessionID,
      ids: asked.closed.map((closed) => closed.id),
      at,
    }
    records.push(encodeLogJson(withdrawRecord))
  }
  return withSheet(records, sheet)
})

const attachAnswerRecords = Effect.fn("Questions.attachAnswerRecords")(function* (
  sessionID: string,
  delivery: string,
  letter: Letter,
  nextSeq: (sid: string) => Effect.Effect<number>,
  sheet: Option.Option<StoredSheet>,
) {
  const answersList = Option.fromUndefinedOr(letter.metadata.answers)
  const dismissedList = Option.fromUndefinedOr(letter.metadata.dismissed)
  const hasAnswers = Option.exists(answersList, (items) => items.length > 0)
  const hasDismissed = Option.exists(dismissedList, (items) => items.length > 0)
  if (!hasAnswers && !hasDismissed) return letter
  const at = yield* nowIso
  const records: Array<Schema.Json> = []
  if (Option.isSome(answersList) && answersList.value.length > 0) {
    const seq = yield* nextSeq(sessionID)
    const answersMap: Record<string, string> = {}
    for (const item of answersList.value) {
      answersMap[item.id] = item.answer
    }
    const answerRecord: typeof QuestionAnswerRecord.Type = {
      v: 1,
      t: "question.answer",
      id: delivery,
      callID: delivery,
      seq,
      sessionID,
      answers: answersMap,
      via: "owner",
      at,
    }
    records.push(encodeLogJson(answerRecord))
  }
  if (Option.isSome(dismissedList) && dismissedList.value.length > 0) {
    const seq = yield* nextSeq(sessionID)
    const dismissRecord: typeof QuestionDismissRecord.Type = {
      v: 1,
      t: "question.dismiss",
      id: `${delivery}:dismiss`,
      callID: `${delivery}:dismiss`,
      seq,
      sessionID,
      ids: [...dismissedList.value],
      dismissed: true,
      via: "tray",
      at,
    }
    records.push(encodeLogJson(dismissRecord))
  }
  return { ...letter, metadata: withRecords(letter.metadata, withSheet(records, sheet, Option.some(delivery))) }
})

/** The plugin on `externals`: the plugin's storage and inbox in OpenCode, the memory doubles in the seam test. */
export const make = (
  externals: (ctx: Plugin.Context) => Layer.Layer<QuestionStore | Courier | Family, OpenCodeStore.NoConditionalWrite>,
  ledger?: (ctx: Plugin.Context, options: Report.Options) => Parameters<typeof Report.buildReport>[2],
) =>
  Plugin.define({
    id: QUESTIONS.id,
    effect: Effect.fn("Questions.plugin")(function* (ctx) {
      const options = yield* Schema.decodeUnknownEffect(Report.Options)(Option.getOrElse(Option.fromUndefinedOr(ctx.options), () => ({}))).pipe(
        Effect.mapError((error) => new InvalidOptions({ message: `dotfiles-opencode.questions: invalid options: ${error.message}` })),
        Effect.orDie,
      )
      const directory = Option.match(Option.fromUndefinedOr(ctx.location), { onNone: () => "", onSome: (loc) => loc.directory })
      const override = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(ledger), (build) => build(ctx, options)))
      const reporter = yield* Report.buildReport(options, directory, override)
      // Changes are announced once the RPC is registered; one before then has no reader to tell.
      const announce = yield* Ref.make<(sessionID: string) => Effect.Effect<void>>(() => Effect.void)
      const changes = Layer.succeed(Changes, { changed: (sessionID) => Effect.flatMap(Ref.get(announce), (emit) => emit(sessionID)) })
      // The owner's questions go to the digest through its RPC, held while the digest plugin is not up.
      const digest = Relay.layer((line) => ctx.rpc(DIGEST).append({ line }))
      // A fork without storage.setIf cannot close a question once: the plugin does not start, and its error says why.
      const sequencer = yield* makeSequencer(ctx)
      const calls = yield* makeCallTracker()
      const base = yield* Layer.build(externals(ctx)).pipe(Effect.orDie)
      const store = Context.get(base, QuestionStore)
      const baseCourier = Context.get(base, Courier)
      // One record is made at a time, its time, its seq and the sheet it carries read together, so a later seq never
      // carries an older sheet.
      const emitting = yield* Semaphore.make(1)
      const recording = <A, E, R>(effect: Effect.Effect<A, E, R>) => emitting.withPermits(1)(effect)
      /** The line that a question was put to the owner again carries the sheet that write left (LV-2b). */
      const attachReaskRecord = Effect.fn("Questions.attachReaskRecord")(function* (sessionID: string, delivery: string, letter: Letter) {
        const reasked = Option.fromUndefinedOr(letter.metadata.reasked)
        if (Option.isNone(reasked)) return letter
        const sheet = yield* storedSheetOf(store, sessionID)
        const row = Option.fromUndefinedOr(storedRows(sheet).get(reasked.value.id))
        if (Option.isNone(row)) return letter
        const seq = yield* sequencer.next(sessionID)
        const at = yield* nowIso
        const record: typeof QuestionAskRecord.Type = { v: 1, t: "question.ask", id: `reask:${delivery}`, callID: `reask:${delivery}`, seq, sessionID, asked: [askedItemOf(row.value)], at }
        return { ...letter, metadata: withRecords(letter.metadata, withSheet([encodeLogJson(record)], sheet)) }
      })
      const wrappedCourier = Courier.of({
        ...baseCourier,
        deliver: (sessionID, delivery, letter) =>
          recording(Effect.flatMap(storedSheetOf(store, sessionID), (sheet) => attachAnswerRecords(sessionID, delivery, letter, sequencer.next, sheet))).pipe(
            Effect.flatMap((enriched) => baseCourier.deliver(sessionID, delivery, enriched)),
          ),
        notify: (sessionID, delivery, letter) =>
          recording(attachReaskRecord(sessionID, delivery, letter)).pipe(Effect.flatMap((enriched) => baseCourier.notify(sessionID, delivery, enriched))),
      })
      const wrapped = Context.add(
        Context.add(base, QuestionStore, Report.wrapStore(store, reporter)),
        Courier,
        wrappedCourier,
      )
      const services = yield* Layer.build(Model.layer.pipe(Layer.provide(Layer.mergeAll(Layer.succeedContext(wrapped), changes, digest)))).pipe(Effect.orDie)
      const questions = Context.get(services, Model.QuestionsModel)

      const notifySilent = Effect.fn("Questions.notifySilent")(function* (
        sessionID: string,
        text: string,
        description: string,
        records: ReadonlyArray<Schema.Json>,
      ) {
        if (records.length === 0) return
        const delivery = yield* baseCourier.newDelivery
        const letter: Letter = {
          text,
          description,
          metadata: withRecords({ source: "questions" as const }, records),
        }
        yield* baseCourier.notify(sessionID, delivery, letter).pipe(Effect.ignore)
      })

      const emitDismiss = (sessionID: string, ids: ReadonlyArray<string>, dismissed: boolean, via: string) => recording(dismissRecord(sessionID, ids, dismissed, via))
      const dismissRecord = Effect.fn("Questions.emitDismiss")(function* (
        sessionID: string,
        ids: ReadonlyArray<string>,
        dismissed: boolean,
        via: string,
      ) {
        if (ids.length === 0) return
        const seq = yield* sequencer.next(sessionID)
        const at = yield* nowIso
        const token = `dismiss:${sessionID}:${ids.join(",")}:${seq}`
        const record: typeof QuestionDismissRecord.Type = {
          v: 1,
          t: "question.dismiss",
          id: token,
          callID: token,
          seq,
          sessionID,
          ids: [...ids],
          dismissed,
          via,
          at,
        }
        const label = Match.value(dismissed).pipe(
          Match.when(true, () => `${ids.join(", ")} dismissed (assumption stands)`),
          Match.orElse(() => `${ids.join(", ")} stays open (owed)`),
        )
        yield* notifySilent(sessionID, label, `questions · ${label}`, withSheet([encodeLogJson(record)], yield* storedSheetOf(store, sessionID)))
      })

      /**
       * The owner's answers to plugins' questions only (askFor rows): no letter goes, so no letter carries their record;
       * one silent line does, with the sheet as stored (LV-2b). An answer that sent a letter is carried by it.
       */
      const emitPluginAnswers = (sessionID: string, answered: ReadonlyArray<string>, via: string) =>
        recording(
          Effect.gen(function* () {
            if (answered.length === 0) return
            const sheet = yield* storedSheetOf(store, sessionID)
            const rows = storedRows(sheet)
            const theirs = answered.flatMap((id) => Option.toArray(Option.filter(Option.fromUndefinedOr(rows.get(id)), (row) => Predicate.isNotUndefined(row.from) && Predicate.isNotUndefined(row.answered))))
            if (theirs.length === 0 || theirs.length < answered.length) return
            const seq = yield* sequencer.next(sessionID)
            const at = yield* nowIso
            const token = `answer:${sessionID}:${theirs.map((row) => row.id).join(",")}:${seq}`
            const record: typeof QuestionAnswerRecord.Type = {
              v: 1,
              t: "question.answer",
              id: token,
              callID: token,
              seq,
              sessionID,
              answers: Object.fromEntries(theirs.map((row) => [row.id, row.answered?.answer ?? ""])),
              via,
              at,
            }
            const ids = theirs.map((row) => row.id).join(", ")
            yield* notifySilent(sessionID, `${ids} answered`, `questions · ${ids} answered`, withSheet([encodeLogJson(record)], sheet))
          }),
        )

      yield* ctx.tool.transform((editor) => {
        editor.add({
          name: NAME,
          description: DESCRIPTION,
          input: AskInput,
          // A direct tool beside the others, so it is offered without code mode and reached from a kernel cell.
          options: { codemode: false },
          execute: (input, context) =>
            Effect.gen(function* () {
              const asked = yield* questions.ask(context.sessionID, input).pipe(
                Effect.mapError((failure) => new Tool.Error({ message: messageOf(failure), error: failure })),
              )
              // One record per write the store made: every call of a kernel cell shares the cell's call id, so the claim
              // and the records' ids carry the sheet's rev after the write. A call that wrote nothing (a host's retry of
              // a write already recorded) claims a key already claimed and adds no record.
              const records = yield* recording(
                Effect.gen(function* () {
                  const sheet = yield* storedSheetOf(store, context.sessionID)
                  const rev = Option.match(sheet, { onNone: () => "none", onSome: (stored) => String(Option.getOrElse(Option.fromUndefinedOr(stored.rev), () => 0)) })
                  const fresh = yield* calls.claim(callKey(context.sessionID, context.messageID, context.id, NAME) + "\u0000" + rev)
                  if (!fresh) return []
                  return yield* buildAskWithdrawRecords(context.sessionID, context.id, asked, sequencer.next, sheet, Option.some(rev))
                }),
              )
              if (records.length === 0) return { content: [{ type: "text" as const, text: receipt(asked) }] }
              return { content: [{ type: "text" as const, text: receipt(asked) }], metadata: withRecords({}, records) }
            }),
        })
      })

      // The /answer form's submit: the answers each asking session was given (the form's own session and its
      // subagents') go to it as one message, naming the questions dismissed beside them; a session given only
      // dismissals is sent nothing. The subagents' go first, and each tells the root of its tree.
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: ["form.replied"] }).pipe(
          Stream.runForEach((event) =>
            Effect.forEach(
              replyOf(event.data.answer, event.data.sessionID) ?? [],
              (reply) =>
                questions.answer(reply.sessionID, reply.answers, reply.dismissed, Option.none(), "tray").pipe(
                  Effect.tap((outcome) => Effect.when(emitPluginAnswers(reply.sessionID, outcome.answered, "tray"), Effect.succeed(outcome.dismissed.length === 0))),
                  Effect.tap((outcome) =>
                    Effect.when(
                      emitDismiss(reply.sessionID, outcome.dismissed, true, "tray"),
                      Effect.succeed(outcome.answered.length === 0 && outcome.dismissed.length > 0),
                    ),
                  ),
                  // Every question of this submit closed elsewhere first (the digest page, another form): a refusal
                  // per question, quiet, as the page is told "not open"; nothing is wrong with the server.
                  Effect.catchTag("NotOpen", () => Effect.forEach(idsOf(reply), (id) => Effect.logDebug(`questions: ${reply.sessionID}:${id} was not open when the form was submitted; nothing sent`), { discard: true })),
                  Effect.catchCause((cause) => Effect.logWarning("questions: the form's answers were not recorded", { sessionID: reply.sessionID, cause })),
                ),
              { discard: true },
            ),
          ),
          Effect.ignoreCause,
        ),
      )

      // A blocked ask outlives its call: a kernel cell's cut keeps a subagent's `ask_orchestrator` call running as a
      // handle in the wakes plugin's registry. The asker must not be asked anything until its answer is in, or its reply
      // meanwhile joins its one report (the fork's report joins every answer of the task). Two holds, each read once a
      // second, at the two places a model step can start:
      // - the model's own kernel call whose cell left the ask kept (tool `execute.after`, below): the cut, and every
      //   case while it waits. The answer (or a release: the orchestrator archived or gone, a withdrawal) ends the
      //   kept call; once its letter is admitted the call returns and the next step starts with it. The owner's
      //   interrupt or the asker's archive stops the execution, the hold with it.
      // - a wake (`experimental.wake`, before anything is delivered) of an asker whose ask a kernel cell made: a restart loses
      //   the kept call, and its letter ("its server went") wakes the asker with its question still open; it waits
      //   there on the question itself, kept across the restart by its mark, until its answer is admitted. An asker
      //   that asked in its own call is not held there: woken after a restart it asks again and rejoins the question.
      const storage = Option.fromUndefinedOr(ctx.storage)
      const marked = (sessionID: string) =>
        Option.match(storage, {
          onNone: () => Effect.succeed(false),
          onSome: (kept) => kept.get(blockingKeyOf(sessionID)).pipe(Effect.map(Predicate.isNotUndefined)),
        })
      const mark = (sessionID: string) =>
        Effect.sync(() => blockers.add(sessionID)).pipe(
          Effect.andThen(
            Option.match(storage, {
              onNone: () => Effect.void,
              onSome: (kept) =>
                Effect.suspend(() =>
                  Option.match(Option.liftPredicate(sessionID, (id) => inKernel.has(id)), {
                    onSome: () => Effect.andThen(Effect.sync(() => cellAsks.add(sessionID)), kept.set(blockingKeyOf(sessionID), KEPT_MARK)),
                    onNone: () => Effect.asVoid(kept.setIf(blockingKeyOf(sessionID), true)),
                  }),
                ),
            }),
          ),
        )
      const unmark = (sessionID: string) =>
        Effect.sync(() => blockers.delete(sessionID)).pipe(Effect.andThen(Option.match(storage, { onNone: () => Effect.void, onSome: (kept) => kept.remove(blockingKeyOf(sessionID)) })))
      /** Whether the cut kept the session's ask as a handle, as stored: a restart loses that handle, not the mark. */
      const keptMarked = (sessionID: string) =>
        Option.match(storage, {
          onNone: () => Effect.succeed(false),
          onSome: (kept) => kept.get(blockingKeyOf(sessionID)).pipe(Effect.map((value) => value === KEPT_MARK)),
        })
      const isArchived = (sessionID: string) =>
        ctx.session.get({ sessionID: SessionID.make(sessionID) }).pipe(
          Effect.map((session) => Predicate.isNotUndefined(session.time.archived)),
          Effect.orElseSucceed(() => false),
        )
      const keptCall = (sessionID: string) =>
        ctx.rpc(HANDLES_LIST).list({ sessionID }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Listed)),
          Effect.map((listed) => untold(listed, ASK_ORCHESTRATOR_TOOL)),
          // A registry that is not up, or a list that does not read, names no kept call.
          Effect.orElseSucceed(() => false),
        )
      const waiting = (sessionID: string) =>
        Effect.gen(function* () {
          if (!blockers.has(sessionID) && !(yield* marked(sessionID))) return false
          // An archived asker is never held: nobody can answer it, and its kept call's letter is refused.
          if (yield* isArchived(sessionID)) return yield* Effect.as(unmark(sessionID), false)
          if (yield* questions.waitsOn(sessionID)) return true
          if (blockers.has(sessionID) && (yield* keptCall(sessionID))) return true
          // Nothing left to wait on: the next ask marks it again.
          yield* unmark(sessionID)
          return false
        })
      const hold = (sessionID: string) => waiting(sessionID).pipe(Effect.repeat({ schedule: Schedule.spaced(HOLD_EVERY), while: (still) => still }), Effect.asVoid)
      // A wake holds only an asker whose ask a kernel cell made: one that asked in its own call and was woken after a restart
      // (by its owner, say) goes on and asks again, and its call rejoins the open question.
      yield* ctx.session.hook("experimental.wake", (event) => Effect.when(hold(event.sessionID), keptMarked(event.sessionID)).pipe(Effect.asVoid))
      // The kernel call's hold: while the ask its cell made is open (the cut may not have kept the call yet), then until
      // the kept call's letter is told. Only the model's own kernel call is held: a call a
      // cell made carries that kernel call's context (on the server its `codemode` is false), and the kept ask's own
      // end, held, would wait on itself forever.
      const keptAsk = (sessionID: string) =>
        Effect.gen(function* () {
          if (yield* isArchived(sessionID)) return false
          // Its question still open (the cut may not have kept the call yet), or a kept call not yet told. held() reads
          // only the questions it put to a session (ask_orchestrator's), never one put to the owner.
          return (yield* questions.held([sessionID])).length > 0 || (yield* keptCall(sessionID))
        })
      /** Nothing kept and nothing to wait on: its asks are over, so its mark goes (the next ask marks it again). */
      const unmarkIfDone = (sessionID: string) =>
        Effect.gen(function* () {
          if (blockers.has(sessionID) && !(yield* questions.waitsOn(sessionID))) yield* unmark(sessionID)
        })
      /** The end of the model's own kernel call: held only when its cell made a blocking ask. */
      const kernelEnded = (sessionID: string) =>
        Effect.suspend(() =>
          Option.match(Option.liftPredicate(sessionID, (id) => cellAsks.has(id)), {
            onSome: () => keptAsk(sessionID).pipe(Effect.repeat({ schedule: Schedule.spaced(HOLD_EVERY), while: (still) => still }), Effect.asVoid),
            onNone: () => Effect.void,
          }),
        ).pipe(
          Effect.andThen(unmarkIfDone(sessionID)),
          // Only the model's own kernel call's end clears these: a call its cell made ends with the same session and
          // context, and must not.
          Effect.ensuring(Effect.sync(() => (inKernel.delete(sessionID), cellAsks.delete(sessionID)))),
        )
      const ownKernelCall = (event: { readonly tool: string; readonly codemode: boolean }) => event.tool === KERNEL_TOOL && !event.codemode
      yield* ctx.tool.hook("execute.before", (event) => Effect.sync(() => void Option.liftPredicate(event, ownKernelCall).pipe(Option.map(() => inKernel.add(event.sessionID)))))
      yield* ctx.tool.hook("execute.after", (event) =>
        Effect.when(kernelEnded(event.sessionID), Effect.succeed(ownKernelCall(event))).pipe(Effect.asVoid),
      )

      // A deleted or archived (ended) session's questions go, so none lingers in its root's tray; and the questions
      // put to it are released: its subagents blocked on them go on their assumptions.
      // A blocked asker archived stops, as an owner's interrupt stops it: its question went with it (its blocked call
      // ended, told why), nobody can answer it, and its parent is told once.
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: ["session.deleted", "session.archived"] }).pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              const sessionID = event.data.sessionID
              const blocked = blockers.has(sessionID) || (yield* marked(sessionID))
              yield* questions.forget(sessionID)
              yield* questions.release(sessionID)
              if (blocked && event.type === "session.archived") yield* ctx.session.stop({ sessionID: SessionID.make(sessionID) }).pipe(Effect.ignoreCause)
            }).pipe(Effect.ignoreCause),
          ),
          Effect.ignoreCause,
        ),
      )


      // The owner interrupted a subagent: its questions to its orchestrator are withdrawn (its waiting call ended with
      // the interrupt). A shutdown's interrupt keeps them: after the restart they stay answerable.
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: ["session.execution.interrupted"] }).pipe(
          Stream.filter((event) => event.data.reason === "user"),
          Stream.runForEach((event) => questions.withdrawHeld(event.data.sessionID).pipe(Effect.ignoreCause)),
          Effect.ignoreCause,
        ),
      )

      const registration = yield* ctx.rpc
        .register(QUESTIONS, {
          open: (input) =>
            Schema.decodeUnknownEffect(OpenInput)(input).pipe(
              Effect.flatMap(({ sessionIDs }) => Effect.zipWith(questions.open(sessionIDs), questions.held(sessionIDs), (open, held): Open => ({ questions: [...open], held: [...held], complete: true, covers: "host" }))),
              Effect.orElseSucceed((): Open => ({ questions: [], held: [] })),
            ),
          put: (input) =>
            Schema.decodeUnknownEffect(PutInput)(input).pipe(
              Effect.matchEffect({
                onFailure: (error) => Effect.succeed(malformed(error)),
                onSuccess: ({ sessionID, to, nudge, block, ...asked }) => {
                  const record = (result: Asked) =>
                    Effect.gen(function* () {
                      const token = yield* baseCourier.newDelivery
                      yield* recording(
                        Effect.flatMap(storedSheetOf(store, sessionID), (sheet) => buildAskWithdrawRecords(sessionID, token, result, sequencer.next, sheet)).pipe(
                          Effect.flatMap((records) => notifySilent(sessionID, "questions updated", "questions · put", records)),
                        ),
                      )
                    })
                  // A blocking put answers once every question it asked has ended: the asker's call waits on it.
                  const done = (result: Asked): Put => ({ ok: true, opened: [...result.opened], closed: [...result.closed] })
                  const put: Effect.Effect<Put, Rejection | QuestionsUnreadable> = Option.match(Option.filter(Option.fromUndefinedOr(block), (blocks) => blocks), {
                    onSome: () => mark(sessionID).pipe(Effect.andThen(Effect.map(questions.putBlocking(sessionID, asked, to, nudge, record), (result) => ({ ...done(result), settled: [...result.settled] })))),
                    onNone: () => questions.put(sessionID, asked, to, nudge).pipe(Effect.tap(record), Effect.map(done)),
                  })
                  return put.pipe(Effect.catch((failure) => Effect.succeed(refused(failure))))
                },
              }),
            ),
          reply: (input) =>
            Schema.decodeUnknownEffect(ReplyInput)(input).pipe(
              Effect.matchEffect({
                onFailure: (error) => Effect.succeed(malformed(error)),
                onSuccess: ({ by, answers }) =>
                  questions.reply(by, answers).pipe(
                    Effect.map((refs): Reply => ({ ok: true, message: `Answered ${refs.join(", ")}; each answer went to the subagent that asked.` })),
                    Effect.catch((failure) => Effect.succeed(refused(failure))),
                  ),
              }),
            ),
          answer: (input) =>
            Schema.decodeUnknownEffect(AnswerInput)(input).pipe(
              Effect.matchEffect({
                onFailure: (error) => Effect.succeed(malformed(error)),
                onSuccess: ({ sessionID, answers, via }) =>
                  questions.answer(sessionID, answers, [], Option.none(), via).pipe(
                    Effect.tap(({ answered }) => emitPluginAnswers(sessionID, answered, Option.getOrElse(Option.fromUndefinedOr(via), () => "owner"))),
                    Effect.map(({ skipped }): Reply => (skipped.length === 0 ? done : { ok: true, message: `No longer open, so not sent: ${skipped.join(", ")}.` })),
                    // Another answer (the tray's, or the page's) closed it first: say so, so the caller can tell whose.
                    Effect.catch((failure) => Effect.succeed<Reply>({ ...refused(failure), ...closedOf(failure) })),
                  ),
              }),
            ),
          askFor: (input) =>
            Schema.decodeUnknownEffect(AskForInput)(input).pipe(
              Effect.matchEffect({
                onFailure: (error) => Effect.succeed(malformed(error)),
                onSuccess: ({ plugin, key, ...asked }) =>
                  Effect.gen(function* () {
                    const before = yield* questions.asked(plugin)
                    const existed = before.some((row) => row.sessionID === asked.sessionID && row.key === key)
                    yield* questions.askFor(AskFor.make({ ...asked, from: { plugin, key } }))
                    if (!existed) {
                      const after = yield* questions.asked(plugin)
                      const created = Arr.findFirst(after, (row) => row.sessionID === asked.sessionID && row.key === key)
                      // The record says the row as the store keeps it (question trimmed, assumption on one line, its
                      // askedAt), never the call's input.
                      yield* Effect.forEach(Option.toArray(created), (made) =>
                        recording(
                          Effect.gen(function* () {
                            const sheet = yield* storedSheetOf(store, asked.sessionID)
                            const row = Option.fromUndefinedOr(storedRows(sheet).get(made.id))
                            if (Option.isNone(row)) return
                            const seq = yield* sequencer.next(asked.sessionID)
                            const at = yield* nowIso
                            const token = `askFor:${plugin}:${key}:${seq}`
                            const record: typeof QuestionAskRecord.Type = {
                              v: 1,
                              t: "question.ask",
                              id: token,
                              callID: token,
                              seq,
                              sessionID: asked.sessionID,
                              asked: [askedItemOf(row.value)],
                              at,
                            }
                            yield* notifySilent(asked.sessionID, `${made.id} asked (${plugin})`, `questions · ${made.id}`, withSheet([encodeLogJson(record)], sheet))
                          }),
                        ),
                      )
                    }
                    return done
                  }).pipe(Effect.catch((failure) => Effect.succeed(refused(failure)))),
              }),
            ),
          asked: (input) =>
            Schema.decodeUnknownEffect(PluginInput)(input).pipe(
              Effect.flatMap(({ plugin }) => questions.asked(plugin)),
              Effect.map((asked): PluginAsked => ({ questions: [...asked] })),
              Effect.orElseSucceed((): PluginAsked => ({ questions: [] })),
            ),
          answered: (input) =>
            Schema.decodeUnknownEffect(AnsweredInput)(input).pipe(
              Effect.matchEffect({
                onFailure: () => Effect.succeed<OwnerQuestion>({ state: "unknown", id: "" }),
                onSuccess: ({ sessionID, id }) => questions.answered(sessionID, id),
              }),
            ),
          kept: (input) =>
            Schema.decodeUnknownEffect(KeptInput)(input).pipe(
              Effect.flatMap(({ sessionID }) => questions.kept(sessionID)),
              Effect.map((answered) => ({ answered: [...answered] })),
              Effect.orElseSucceed(() => ({ answered: [] })),
            ),
          withdrawFor: (input) =>
            Schema.decodeUnknownEffect(WithdrawForInput)(input).pipe(
              Effect.matchEffect({
                onFailure: (error) => Effect.succeed(malformed(error)),
                onSuccess: (from) =>
                  Effect.gen(function* () {
                    const existing = (yield* questions.asked(from.plugin)).filter((row) => row.key === from.key)
                    yield* questions.withdrawFor(from)
                    const bySession = Arr.groupBy(existing, (row) => row.sessionID)
                    for (const [sid, rows] of Object.entries(bySession)) yield* recording(Effect.gen(function* () {
                      const ids = rows.map((row) => row.id)
                      const seq = yield* sequencer.next(sid)
                      const at = yield* nowIso
                      const token = `withdrawFor:${from.plugin}:${from.key}:${seq}`
                      const record: typeof QuestionWithdrawRecord.Type = {
                        v: 1,
                        t: "question.withdraw",
                        id: token,
                        callID: token,
                        seq,
                        sessionID: sid,
                        ids,
                        at,
                      }
                      yield* notifySilent(sid, `${ids.join(", ")} withdrawn`, `questions · withdrawn`, withSheet([encodeLogJson(record)], yield* storedSheetOf(store, sid)))
                    }))
                    return done
                  }),
              }),
            ),
          dismiss: (input) =>
            Schema.decodeUnknownEffect(DismissInput)(input).pipe(
              Effect.matchEffect({
                onFailure: (error) => Effect.succeed(malformed(error)),
                onSuccess: ({ sessionID, id }) =>
                  questions.dismiss(sessionID, id).pipe(
                    Effect.tap(() => emitDismiss(sessionID, [id], true, "tui")),
                    Effect.as(done),
                    Effect.catch((failure) =>
                      Effect.gen(function* () {
                        if (failure._tag === "Owed") {
                          yield* emitDismiss(sessionID, [id], false, "tui")
                        }
                        return refused(failure)
                      }),
                    ),
                  ),
              }),
            ),
        })
        .pipe(Effect.orDie)
      yield* Ref.set(announce, (sessionID) => registration.events.emit("changed", { sessionID }).pipe(Effect.ignore))

      // Answers a stopped server recorded and never sent go now, without holding up the start.
      yield* Effect.forkScoped(questions.resend.pipe(Effect.ignoreCause))

      // The due pass: an owed question past due is put to the owner again, at the start and every PASS_EVERY. When it
      // was last put is kept on the question, so a restart neither asks early nor twice. A source of what waits that
      // does not answer puts nothing again this pass, and says which in one debug line.
      yield* Effect.forkScoped(
        questions.reask.pipe(
          Effect.catchTag("WaitsUnread", (unread) => Effect.logDebug("questions: the due pass put nothing again: " + unread.source + " did not answer")),
          Effect.catchCause((cause) => Effect.logWarning("questions: the due pass failed", { cause })),
          Effect.repeat(Schedule.spaced(PASS_EVERY)),
        ),
      )
    }),
  })

export default make(live)
