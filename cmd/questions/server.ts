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
 * - A deleted or archived session's questions go, its kept answers with them.
 */
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Context, Effect, Layer, Match, Option, Ref, Schedule, Schema, Stream } from "effect"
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
import { AskFor, Choice, Given, Via, type Open, type OwnerQuestion, type PluginAsked, type Put, QUESTIONS, type Rejection, type Reply } from "@dotfiles/opencode-questions/question"
import { Changes, type Courier, type DeliveryRefused, type Family, QuestionStore, type QuestionsUnreadable, type Waits } from "@dotfiles/opencode-questions/service"

/** The live externals: the plugin's storage, the session inbox, and who each session is. */
export const live = (ctx: Plugin.Context): Layer.Layer<QuestionStore | Courier | Family | Waits, OpenCodeStore.NoConditionalWrite> =>
  Layer.mergeAll(OpenCodeStore.fromContext(ctx), OpenCodeCourier.fromContext(ctx), OpenCodeFamily.fromContext(ctx), OpenCodeWaits.fromContext(ctx))

/**
 * How often the due pass looks for owed questions past due (REASK_MS after they were last put to the owner): one is
 * put again at most this long after it is due, and a question due during the rest, once, this long after it ends.
 */
export const PASS_EVERY = "10 minutes"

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
      const base = yield* Layer.build(externals(ctx)).pipe(Effect.orDie)
      const store = Context.get(base, QuestionStore)
      const wrapped = Context.add(base, QuestionStore, Report.wrapStore(store, reporter))
      const services = yield* Layer.build(Model.layer.pipe(Layer.provide(Layer.mergeAll(Layer.succeedContext(wrapped), changes, digest)))).pipe(Effect.orDie)
      const questions = Context.get(services, Model.QuestionsModel)

      yield* ctx.tool.transform((editor) => {
        editor.add({
          name: NAME,
          description: DESCRIPTION,
          input: AskInput,
          // A direct tool beside the others, so it is offered without code mode and reached from a kernel cell.
          options: { codemode: false },
          execute: (input, context) =>
            questions.ask(context.sessionID, input).pipe(
              Effect.map((asked) => ({ content: [{ type: "text" as const, text: receipt(asked) }] })),
              Effect.mapError((failure) => new Tool.Error({ message: messageOf(failure), error: failure })),
            ),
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

      // A deleted or archived (ended) session's questions go, so none lingers in its root's tray.
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: ["session.deleted", "session.archived"] }).pipe(
          Stream.runForEach((event) => questions.forget(event.data.sessionID).pipe(Effect.ignoreCause)),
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
                onSuccess: ({ sessionID, to, nudge, ...asked }) =>
                  questions.put(sessionID, asked, to, nudge).pipe(
                    Effect.map((done): Put => ({ ok: true, opened: [...done.opened], closed: [...done.closed] })),
                    Effect.catch((failure) => Effect.succeed(refused(failure))),
                  ),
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
                  questions.askFor(AskFor.make({ ...asked, from: { plugin, key } })).pipe(
                    Effect.as(done),
                    Effect.catch((failure) => Effect.succeed(refused(failure))),
                  ),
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
          withdrawFor: (input) =>
            Schema.decodeUnknownEffect(WithdrawForInput)(input).pipe(
              Effect.matchEffect({
                onFailure: (error) => Effect.succeed(malformed(error)),
                onSuccess: (from) => questions.withdrawFor(from).pipe(Effect.as(done)),
              }),
            ),
          dismiss: (input) =>
            Schema.decodeUnknownEffect(DismissInput)(input).pipe(
              Effect.matchEffect({
                onFailure: (error) => Effect.succeed(malformed(error)),
                onSuccess: ({ sessionID, id }) =>
                  questions.dismiss(sessionID, id).pipe(
                    Effect.as(done),
                    Effect.catch((failure) => Effect.succeed(refused(failure))),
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
