// A subagent asks its orchestrator, not the owner (owner, 2026-11-19: "the
// orchestrator has more higher level knowledge … the questions it asks are too
// contextual for me to answer"). The two tools as the agents see them, their
// inputs and descriptions, what each answers and refuses, which tool a session
// may use, and the nudge both sides read: check the documents first.
//
// - `ask_orchestrator`: a session with a parent asks the root of its tree, at
//   any depth (owner, 2026-12-13: a grandchild's ask skips its parent and goes
//   to the orchestrator), which reads one letter per ask naming where the asker
//   stands: its depth and the chain from the root (questions' ancestry.ts).
//   A hand-back still goes to the session that started it. The ask blocks (owner, 2026-12-10: "questions should
//   probably be blocking … synchronous rather than async"): the call waits for
//   the answer, which is its result, so the asker's turn and its period go on
//   and no report reaches its parent meanwhile. A question takes no options
//   (owner: "there is no multiple choice"): the asker proposes an assumption,
//   which the orchestrator accepts or answers in its own words. A call that
//   still passes options is refused. A root is refused: it asks the owner.
// - `answer_subagent`: the session a question is put to answers it by its ref;
//   the answer reaches the subagent as the owner's would. A parent that cannot
//   answer asks upward itself, in its own words: a root with
//   `ask_user_async`, a subagent with `ask_orchestrator`. Nothing forwards.
//
// The store, the letters and the answer path are the questions plugin's
// (`put`, `reply`, `answered`); this module only words and routes, and reads
// what `answered` says of an owner question a decision names (`questionSeenOf`).
import { Match, Option, Schema } from "effect"
import { toolInput } from "@dotfiles/decider/tool-input"
import type { AnsweredSeen } from "./commitments-tool.ts"
import type { QuestionSeen } from "./reasons.ts"

export const ASK_ORCHESTRATOR = "ask_orchestrator"
export const ANSWER_SUBAGENT = "answer_subagent"
/** The questions plugin's tool a root asks the owner with. */
export const ASK_OWNER = "ask_user_async"
/** The answer by which an orchestrator accepts the assumption its subagent proposed. */
export const ACCEPT = "accept"

/** Who a subagent's question goes to: its orchestrator (the default), or the owner as before. */
export const Subagents = Schema.Literals(["orchestrator", "owner"])
export type Subagents = typeof Subagents.Type

const MAX_ASKED = 3
const MAX_HEADER = 30
const MAX_OPEN = 8

const AskedQuestion = Schema.Struct({
  question: Schema.String.annotate({
    description: "The question, self-contained, saying what you already checked (which documents) and why they do not settle it",
  }),
  header: Schema.optional(Schema.String).annotate({ description: `A short label for the question (at most ${MAX_HEADER} characters; a longer one is cut to fit)` }),
  assume: Schema.String.annotate({
    description: "The answer you propose: what you would do. Your orchestrator accepts it or answers in its own words; if no answer can come, the call returns it",
  }),
})

export const AskOrchestratorInput = toolInput(
  Schema.Struct({
    questions: Schema.optional(Schema.Array(AskedQuestion)).annotate({ description: `1-${MAX_ASKED} questions to ask your orchestrator; the call waits for the answers` }),
    withdraw: Schema.optional(Schema.Array(Schema.String)).annotate({ description: "Ids of your open questions that no longer matter (q1, q2, …)" }),
  }),
)
export type AskOrchestratorInput = typeof AskOrchestratorInput.Type

/**
 * The call with each header cut to MAX_HEADER characters (its whitespace flattened first, as the questions plugin
 * reads it): the plugin refuses the whole call over a longer one, and a label is no reason to drop a question.
 */
export const fitted = (input: AskOrchestratorInput): AskOrchestratorInput =>
  Option.match(Option.fromUndefinedOr(input.questions), { onNone: () => input, onSome: (questions) => ({ ...input, questions: questions.map(fittedQuestion) }) })

type Asked = typeof AskedQuestion.Type
const fittedQuestion = (asked: Asked): Asked =>
  Option.match(Option.fromUndefinedOr(asked.header), { onNone: () => asked, onSome: (header) => ({ ...asked, header: [...header.replace(/\s+/g, " ").trim()].slice(0, MAX_HEADER).join("").trimEnd() }) })

export const AnswerSubagentInput = toolInput(
  Schema.Struct({
    answers: Schema.Array(
      Schema.Struct({
        id: Schema.String.annotate({ description: "The question's ref as its letter gives it: <asking session id>:<question id>" }),
        text: Schema.String.annotate({ description: `Your answer in your own words, in the subagent's terms, citing the document it rests on; or exactly "${ACCEPT}" to accept the assumption it proposed` }),
      }),
    ).annotate({ description: "One answer per question; a subagent's several go to it as one message" }),
  }),
)
export type AnswerSubagentInput = typeof AnswerSubagentInput.Type

/** The run's ledger, named in words: finding a run's plan.md is the run's own business. */
const LEDGER = "the run's ledger (plan.md, the queue)"

/** The principles, named by the tool that reads them (principles.ts): they are skills, not one file to name. */
export const PRINCIPLES_NAMED = "the principles (the principles tool: list, search, get)"

/** `a, b, the principles (…), and the run's ledger (…)`: the documents, the principles and the ledger, as one list. */
const listed = (paths: ReadonlyArray<string>, ledger: string): string => `${[...paths, PRINCIPLES_NAMED].join(", ")}, and ${ledger}`

export const ASK_ORCHESTRATOR_DESCRIPTION = [
  "Ask your orchestrator (the root session of your tree, the one the owner talks to, however deep you are) a question and wait for its answer. The call blocks: you do not continue meanwhile, and its result is the answer.",
  "Your orchestrator has the wider context: the plan, the other units and the owner's earlier answers. First check the documents yourself (NORTH_STAR.md, AGENTS.md, the principles with the principles tool, and the run's ledger, plan.md and the queue) and ask only what they do not settle; say in the question what you checked.",
  "A question takes no options: write the question, and in assume the answer you propose. Your orchestrator answers in its own words or accepts your assumption; the result names the question, your assumption and the answer, and whether they differ. If no answer can come (its session is gone or its run is over), the call returns at once on your proposed assumption and says so. " +
    `Asking the same open question again waits on it again (after a restart); withdraw one with withdraw: [id]. At most ${MAX_OPEN} stay open.`,
].join("\n\n")

export const ANSWER_SUBAGENT_DESCRIPTION = [
  `Answer a question a subagent of your tree put to you (ask_orchestrator), at any depth (its letter says where it stands), by the ref its letter gives (<session id>:<question id>). The subagent is blocked until you answer: answer in your own words, or accept the assumption it proposed with text: "${ACCEPT}". The answer is the result of its waiting call, naming its assumption and whether yours differs.`,
  "Answer from the documents (NORTH_STAR.md, AGENTS.md, the principles through the principles tool, the run's ledger) and your wider context, and cite what you used. What only the owner can decide, ask the owner yourself (ask_user_async, or ask_orchestrator when you have an orchestrator of your own), in your own words, then answer the subagent with what they say.",
  "Only questions put to you can be answered here; anything else is refused and nothing is recorded.",
].join("\n\n")

/** What a session reads when it calls the tool that is not its own. */
export const HAS_ORCHESTRATOR = `You have an orchestrator: ask it with ${ASK_ORCHESTRATOR}.`
export const NO_ORCHESTRATOR = `You have no orchestrator: ask the owner with ${ASK_OWNER}.`

/** The tool a session asks with: a subagent its orchestrator, a root the owner. */
export const toolFor = (parent: Option.Option<string>): string => Option.match(parent, { onNone: () => ASK_OWNER, onSome: () => ASK_ORCHESTRATOR })

/** Why `tool` is not the session's to call, when it is not. */
export const wrongTool = (tool: string, parent: Option.Option<string>): Option.Option<string> =>
  Option.match(parent, {
    onNone: () => Option.liftPredicate(NO_ORCHESTRATOR, () => tool === ASK_ORCHESTRATOR),
    onSome: () => Option.liftPredicate(HAS_ORCHESTRATOR, () => tool === ASK_OWNER),
  })

/**
 * The nudge the questions' letter carries to the orchestrator: answer from the documents that exist (`paths`) and
 * the ledger, citing one; and whom to ask when they do not settle it: the owner for a root, its own orchestrator for
 * an orchestrator that has one.
 */
export const letterNudge = (paths: ReadonlyArray<string>, upward: Option.Option<string>): string =>
  [
    `Answer from the documents, not from memory alone, and cite the one you used: ${listed(paths, "the run's ledger (plan.md, your queue)")}.`,
    Option.match(upward, {
      onNone: () =>
        `If they do not settle it and it is the owner's to decide, ask the owner yourself with ${ASK_OWNER}, in your words and with the context they need, then answer the subagent with what they say.`,
      onSome: () =>
        `If they do not settle it and it is your orchestrator's to decide, ask your orchestrator yourself with ${ASK_ORCHESTRATOR}, in your words and with the context it needs, then answer the subagent with what it says.`,
    }),
  ].join("\n")

/** One question as `put` answers it. */
export const Opened = Schema.Struct({ id: Schema.String, question: Schema.String, assume: Schema.String })

/**
 * How one question of a blocking ask ended: answered (in the orchestrator's words, or its assumption accepted:
 * `matches`), closed unanswered (dismissed, dropped, withdrawn), or released: no answer can come.
 */
export const Settled = Schema.Union([
  Schema.Struct({ id: Schema.String, question: Schema.String, assume: Schema.String, state: Schema.Literal("answered"), answer: Schema.String, matches: Schema.Boolean }),
  Schema.Struct({ id: Schema.String, question: Schema.String, assume: Schema.String, state: Schema.Literals(["closed", "released"]), reason: Schema.String }),
])
export type Settled = typeof Settled.Type

/** What the questions plugin's `put` answers; with `block`, how each question asked ended. */
export const Put = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.optional(Schema.String),
  opened: Schema.optional(Schema.Array(Opened)),
  closed: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String, reason: Schema.String }))),
  settled: Schema.optional(Schema.Array(Settled)),
})
export type Put = typeof Put.Type

/** What the questions plugin's `reply` answers. */
export const Reply = Schema.Struct({ ok: Schema.Boolean, message: Schema.optional(Schema.String) })
export type Reply = typeof Reply.Type

/** What the questions plugin's `answered` answers (its `OwnerQuestion`): the owner question answered (the commitment it names, and whether he picked the option that closes it), open or unknown. */
export const Answered = Schema.Union([
  Schema.Struct({ state: Schema.Literal("answered"), answer: Schema.String, at: Schema.Number, commitment: Schema.optional(Schema.String), closes: Schema.optional(Schema.Literal(true)) }),
  Schema.Struct({ state: Schema.Literals(["open", "unknown"]) }),
])
export type Answered = typeof Answered.Type
/** `answered`'s output read at the RPC's boundary: none when it does not decode, so it is never taken as an answer. */
export const decodeAnswered = Schema.decodeUnknownOption(Answered)

/** What the questions plugin's `kept` answers: the session's answered owner questions, each its id, the commitment it names and when. */
export const Kept = Schema.Struct({ answered: Schema.Array(Schema.Struct({ id: Schema.String, commitment: Schema.optional(Schema.String), at: Schema.Number })) })
/** `kept`'s output read at the RPC's boundary: none when it does not decode, so nothing is taken as an answer. */
export const decodeKept = Schema.decodeUnknownOption(Kept)

/** The answered owner questions of `sessionID` as a refusal's help reads them, from what `kept` said: their refs, commitments and when. */
export const keptSeenOf = (sessionID: string, read: typeof Kept.Type): ReadonlyArray<AnsweredSeen> =>
  read.answered.map((each) => ({ ref: `${sessionID}:${each.id}`, commitment: Option.fromUndefinedOr(each.commitment), at: each.at }))

/** The session and question id an owner question's ref (`<session>:<q id>`) names, for the questions plugin's `answered`. */
export const answeredInput = (ref: string) => {
  const at = ref.lastIndexOf(":")
  return { sessionID: ref.slice(0, Math.max(0, at)), id: ref.slice(at + 1) }
}

/** The owner question `ref` as a decision takes it from what `answered` said: answered with the owner's answer, when, and the commitment his pick closes, open, or none for an unknown one. */
export const questionSeenOf = (ref: string, read: Answered): Option.Option<QuestionSeen> =>
  Match.value(read).pipe(
    Match.when({ state: "answered" }, ({ answer, at, commitment, closes }) =>
      Option.some<QuestionSeen>({ ref, answered: Option.some({ answer, at, closes: Option.filter(Option.fromUndefinedOr(commitment), () => closes === true) }) }),
    ),
    Match.when({ state: "open" }, () => Option.some<QuestionSeen>({ ref, answered: Option.none() })),
    Match.orElse(() => Option.none<QuestionSeen>()),
  )

const CLOSED: ReadonlyArray<readonly [string, string]> = [
  ["withdrawn", "Withdrew"],
  ["superseded", "Replaced (asked again)"],
  ["dropped", `Dropped (more than ${MAX_OPEN} open)`],
]

/** What a call that passes options reads. */
export const OPTIONS_REFUSED =
  "A question to your orchestrator takes no options: ask it in your own words and put the answer you propose in assume; your orchestrator answers in its own words or accepts that assumption. Nothing was asked."

/** A call's raw input as far as the refusal reads it: its questions, each with whatever fields it passed. */
const RawAsk = Schema.Struct({ questions: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) })
export type RawAsk = typeof RawAsk.Type

/** A call's raw input (the tool's input before decoding, which would drop an unknown field silently), read as `RawAsk`. */
export const rawAskOf = Schema.decodeUnknownOption(RawAsk)

/** The refusal of a call that passes options on any question. */
export const optionsRefusal = (raw: Option.Option<RawAsk>): Option.Option<string> =>
  Option.flatMap(raw, (input) => Option.liftPredicate(OPTIONS_REFUSED, () => input.questions.some((question) => Object.hasOwn(question, "options"))))

/** One settled question as the asker reads it. */
const settledLines = (settled: Settled): ReadonlyArray<string> =>
  Match.value(settled).pipe(
    Match.when({ state: "answered" }, (done) => [
      `Answer to your question ${done.id}:`,
      `Q: ${done.question}`,
      `You proposed: ${done.assume}`,
      `A: ${done.answer}`,
      Match.value(done.matches).pipe(
        Match.when(true, () => "Your orchestrator accepted your assumption: go on with it."),
        Match.orElse(() => "This differs from your assumption: go on with the answer."),
      ),
    ]),
    Match.when({ state: "released" }, (done) => [
      `Your question ${done.id} was released: ${done.reason}.`,
      `Q: ${done.question}`,
      `So no answer can come: go on with your assumption: ${done.assume}`,
    ]),
    Match.orElse((done) => [`Your question ${done.id} closed unanswered (${done.reason}).`, `Q: ${done.question}`, `Your assumption stands: go on with your assumption: ${done.assume}`]),
  )

/** What the asker reads when its blocking ask ends: each question and how it ended. */
export const settledText = (settled: ReadonlyArray<Settled>): string => settled.map((each) => settledLines(each).join("\n")).join("\n\n")

/**
 * What the subagent reads after an ask: how each question ended, then what a withdrawal or replacement closed, and
 * the nudge: check the documents that exist (`paths`) and the ledger next time, and say what was checked.
 */
export const receipt = (put: Put, paths: ReadonlyArray<string>): string => {
  const opened = put.opened ?? []
  const closed = put.closed ?? []
  const asked = opened.length > 0
  const settled = put.settled ?? []
  return [
    ...[settledText(settled)].filter(() => settled.length > 0),
    ...opened.filter((question) => !settled.some((each) => each.id === question.id)).map((question) => `- ${question.id}: ${question.question} · assuming ${question.assume} (still open)`),
    ...CLOSED.flatMap(([reason, verb]) => {
      const ids = closed.filter((entry) => entry.reason === reason).map((entry) => entry.id)
      return [`${verb}: ${ids.join(", ")}.`].filter(() => ids.length > 0)
    }),
    ...[`Before your next question, check these and say in it what you checked: ${listed(paths, LEDGER)}.`].filter(() => asked),
  ].join("\n")
}
