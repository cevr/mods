// The `commitments` tool (the root's) and the `follow_up` tool (a worker's), pure: their inputs, their descriptions,
// each call's command for the record (record.ts), and the words of every answer, the record's section among them (what
// `orchestrate status`, every land and the queue check say of the record). The plugin (cmd/orchestrate/server.ts) runs
// the commands on the CommitmentRecord and reads the facts a standing needs (`factsOf`) at each call; nothing of a run
// is kept between calls. Nothing here reads prose: every field is the call's own.
import { Array as Arr, Boolean as Bool, Effect, Exit, flow, Hash, Match, Option, Order, Predicate, Ref, Result, Schema, SchemaIssue, SchemaParser, SchemaTransformation, Struct } from "effect"
import { toolInput } from "@dotfiles/decider/tool-input"
import { joined, prefixOf, printed, type Printable, printable, printableJson, secretFree } from "./printable.ts"
import {
  AfterItem,
  Command,
  type Commitment,
  EvidenceData,
  PartInput,

  idRefusal,
  lineRefusal,
  msOf,
  noticesOf,
  laneOf,
  OWNER_KINDS,
  RANKS,
  ROOT,
  type RecordEvent,
  type RecordRefused,
  type Actor,
  contextForFiling,
  EMPTY,
  fold,

  type Snapshot,
  SOURCE_KINDS,
  type StoredEvent,
  TEXT_MAX,
  tokenRefusal,
} from "./record.ts"
import { CommitmentRecord, Evidence, type EvidenceRefused, type MainLine, type RecordFailed } from "./service.ts"
import { dataOf, type DocumentSeen, EVIDENCE_ROOT, KINDS_OF, lineOf, type Referent, referentOf, type QuestionSeen, type Reason, REASON_CLASSES, type ReasonClass, type ReasonData, type ReceiptSeen, ReferentInput, reasonFrom, referentIn } from "./reasons.ts"
import { type Lane, lanesOf } from "./tools.ts"
import { asked, decideCommand, type Facts, LISTED, ownersOf, type Standing, STANDINGS, standingOf, standingsOf, unroutedOf } from "./standing.ts"

export const COMMITMENTS = "commitments"
export const FOLLOW_UP = "follow_up"
/** The run a call names none of: one record holds every run of its repository, `run` a column. */
export const DEFAULT_RUN = "default"
/** The ids the section names of each standing, at most. */
export const SECTION_IDS = 10

export const ACTIONS = ["add", "assign", "order", "release", "decide", "defer", "reopen", "seen", "word", "route", "landed", "invariant", "list", "history", "import"] as const
export type Action = (typeof ACTIONS)[number]

const Part = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  part: Schema.optional(Schema.String),
  rank: Schema.optional(Schema.Literals(RANKS)),
  owner_lane: Schema.optional(Schema.String),
  after: Schema.optional(Schema.Array(AfterItem)),
  review_by: Schema.optional(Schema.String),
})

/** One thing wrong with a call, where it is: a key it does not take, a key it lacks, or a value its field does not take. */
interface Flaw {
  readonly kind: "stray" | "missing" | "value"
  readonly path: ReadonlyArray<PropertyKey>
}

/** The flaws an issue holds, by their places: what a union or a check wanted stays with the schema, never with the call. */
const flawsOf = (issue: SchemaIssue.Issue, path: ReadonlyArray<PropertyKey>): ReadonlyArray<Flaw> =>
  Match.value(issue).pipe(
    Match.tag("Pointer", (pointer) => flawsOf(pointer.issue, [...path, ...pointer.path])),
    Match.tag("Composite", (composite) => composite.issues.flatMap((each) => flawsOf(each, path))),
    // A union none of whose forms took the value: the flaws inside the forms that came closest, else the value itself.
    Match.tag("AnyOf", (any) => Arr.match(any.issues, { onEmpty: (): ReadonlyArray<Flaw> => [{ kind: "value", path }], onNonEmpty: (issues) => issues.flatMap((each) => flawsOf(each, path)) })),
    Match.tag("UnexpectedKey", (): ReadonlyArray<Flaw> => [{ kind: "stray", path }]),
    Match.tag("MissingKey", (): ReadonlyArray<Flaw> => [{ kind: "missing", path }]),
    Match.orElse((): ReadonlyArray<Flaw> => [{ kind: "value", path }]),
  )

/**
 * A call's refusal in words that repeat nothing the caller wrote: a declared field by its name, an element by its index,
 * and a key the input does not take by its position among its object's keys, never by its text or its value.
 */
export const decodeRefusal = (issue: SchemaIssue.Issue, keysAt: (path: ReadonlyArray<PropertyKey>) => ReadonlyArray<string>): Printable => {
  // A path's keys are the struct's own: a key the input does not take is a stray, named by its position under its
  // parent, and no field is a record of free keys (commitments-tool.test.ts), so no issue sits under a key the caller chose.
  const segment = (key: PropertyKey) =>
    Match.value(key).pipe(
      Match.when(Match.number, (index) => `[${index}]`),
      Match.orElse((name) => `.${String(name)}`),
    )
  const where = (path: ReadonlyArray<PropertyKey>) => Arr.match(path, { onEmpty: () => "the call", onNonEmpty: (keys) => `the call's ${keys.map(segment).join("").slice(1)}` })
  const flaws = flawsOf(issue, [])
  const strays = Arr.groupBy(Arr.filter(flaws, (flaw) => flaw.kind === "stray"), (flaw) => flaw.path.slice(0, -1).map(String).join("\u0000"))
  const stray = Object.values(strays).map((group) => {
    const parent = group[0].path.slice(0, -1)
    const keys = keysAt(parent)
    const positions = group.map((flaw) => keys.indexOf(String(flaw.path.at(-1))) + 1)
    return `${where(parent)} takes no key at position ${positions.join(", ")} of its ${keys.length} (${group.length} refused); a key's text is not repeated`
  })
  const rest = Arr.filter(flaws, (flaw) => flaw.kind !== "stray").map((flaw) =>
    Match.value(flaw.kind).pipe(
      Match.when("missing", () => `${where(flaw.path)} is missing`),
      Match.orElse(() => `${where(flaw.path)} is not a value it takes; the value is not repeated`),
    ),
  )
  return printable([...stray, ...rest].join("; "))
}

/**
 * A tool input that refuses a key its struct does not take, where a plain one drops it: a caller's `validated: true` or
 * any word of its own beside a reason is refused, never read as part of one (reasons.ts). Its JSON Schema is the struct's.
 * Every refusal of its decode is `decodeRefusal`'s, on the tool and the CLI alike: no key or value the caller wrote.
 * With `topLevel` "ignore", a key the call's top level does not know is dropped before the decode, never read: it
 * changes nothing the call does (the root's `commitments`); a key inside a value (a referent, a part) is still refused.
 */
const exactInput = <S extends Schema.Struct<Schema.Struct.Fields>>(struct: S, topLevel: "refuse" | "ignore" = "refuse") =>
  Schema.declareConstructor<S["Type"], S["Encoded"]>()(
    [toolInput(struct)],
    ([codec]) => {
      return (input, _ast, options) => {
        const keysAt = (path: ReadonlyArray<PropertyKey>) =>
          Arr.reduce(path, Option.some(input), (at, key) => Option.flatMap(at, (value) => Option.liftPredicate(Predicate.isObjectOrArray)(value).pipe(Option.flatMap((held) => Arr.findFirst(Object.entries(held), ([name]) => name === String(key))), Option.map(([, inner]) => inner)))).pipe(
            Option.filter(Predicate.isObject),
            Option.match({ onNone: () => [], onSome: (held) => Object.keys(held) }),
          )
        const known = Object.keys(struct.fields)
        const taken = Option.match(Option.liftPredicate(input, (value): value is object => topLevel === "ignore" && Predicate.isObject(value) && !Array.isArray(value)), {
          onNone: () => input,
          onSome: (held) => Object.fromEntries(Object.entries(held).filter(([key]) => known.includes(key))),
        })
        return Effect.mapError(
          SchemaParser.decodeUnknownEffect(codec)(taken, { ...options, onExcessProperty: "error", errors: "all" }),
          (issue) => new SchemaIssue.InvalidValue({ message: decodeRefusal(issue, keysAt) }),
        )
      }
    },
    {
      expected: "object",
      toCodecJson: () => Schema.link<S["Type"]>()(struct, SchemaTransformation.passthrough({ strict: false })),
    },
  )

export const CommitmentsInput = exactInput(
  Schema.Struct({
    action: Schema.Literals(ACTIONS).annotate({
      description:
        "add: N commitments from an approval or a plan, one per part (the call that records an owner's approval). assign: own or re-own one, with its waits and review-by time. order: start an owner's commitments; answers all its open ones. release: give one up. decide: close one by decision, the owner's included (the root's alone: no question to the owner first), with why (a few words: what was done, or why it is dropped) and the evidence it rests on (referent: another commitment, a receipt, a unit of the run, a commit on the default branch, an invariant, or an owner question he answered); refused while his latest answer about it is not a yes. defer: keep one open with why it waits (a dependency, an open owner question, or a measurement) and, with review_by, when it is looked at again; it closes nothing. reopen: undo a decision: it is back as its decision found it, its history kept. seen: record that the owner has now seen decisions the record told him of, the ids the section's notices line names; it closes nothing. invariant: declare a named invariant of this repository (id, doc_path of a committed document, anchor), which a guarantee then names. word: give a manual wait's word. route: answer a hand-back. landed: the commit on the default branch that holds one's work, when no land recorded it (a land by hand, another tool's). list, history: read. import: an Ergo register, table to table.",
    }),
    run: Schema.optional(Schema.String).annotate({ description: `add, word, list: the run (default "${DEFAULT_RUN}").` }),
    source_kind: Schema.optional(Schema.Literals(SOURCE_KINDS)).annotate({ description: "add: where the commitments come from. owner-answer and owner-ask are the owner's: closing one by decision tells the owner." }),
    source_ref: Schema.optional(Schema.String).annotate({ description: "add: a pointer to the source: `<session>:<question id>`, `plan.md:12`, a spec's path. An owner-ask or owner-answer with none: your newest user turn (or the turn ref names)." }),
    quote: Schema.optional(Schema.String).annotate({ description: "add: the owner's words, one line of at most 200 characters (owner-answer, owner-ask only). Where this host reads the session's turns, the words are read from his turn (ref) or his answer (source_ref a question) and this field is not used." }),
    ref: Schema.optional(Schema.String).annotate({
      description: "add (owner-ask, owner-answer): his turn the words are from, `<session>/<message>`; default your newest user turn.",
    }),
    plan: Schema.optional(Schema.String).annotate({ description: "add: the plan or placeholder commitment the parts split." }),
    parts: Schema.optional(Schema.Array(Part)).annotate({
      description: "add: the parts, one commitment each: { id (a slug), title (one line), part?, rank? (A-D), owner_lane?, after? [{ kind, ref }], review_by? (ISO time) }.",
    }),
    id: Schema.optional(Schema.String).annotate({ description: "assign, release, decide, reopen, landed, history: the commitment." }),
    head: Schema.optional(Schema.String).annotate({ description: "landed: the commit (7 to 40 hex digits) that holds its work; it lands once git has it on the default branch." }),
    owner_lane: Schema.optional(Schema.String).annotate({ description: "assign, order: the owner (a unit, or `root`; a lane's workspace path names its unit). assign by the root with none: `root`." }),
    owner_session: Schema.optional(Schema.String).annotate({ description: "assign: the owner's session, when one holds it." }),
    after: Schema.optional(Schema.Array(AfterItem)).annotate({
      description: "assign: what it waits on, each { kind: commit-on-main | commitment-closed | date | manual, ref }; empty: due now.",
    }),
    review_by: Schema.optional(Schema.String).annotate({ description: "assign: when it is overdue if still open (ISO time; default 7 days). defer: when it is looked at again (ISO time, ahead of now; none keeps the one it has)." }),
    ids: Schema.optional(Schema.Array(Schema.String)).annotate({ description: "order: the commitments to start. seen: the decided commitments, from the notices line, that the owner has now seen." }),
    why: Schema.optional(Schema.String).annotate({ description: "decide: why it closes, one line of at least three words: what was done, or why it is dropped. The owner reads it on the notices line." }),
    reason_class: Schema.optional(Schema.Literals(REASON_CLASSES)).annotate({
      description: "decide, defer: guarantee (decide: the evidence the close rests on; a decide's class when none is named), dependency (defer: an open commitment, a unit or an open owner question it waits on), measured (defer: a receipt that orders it; never closes).",
    }),
    referent: Schema.optional(ReferentInput).annotate({
      description: `decide, defer: what the reason points at, checked by the plugin: { kind: "commitment", id } (decide: another commitment that carries or supersedes it; defer: an open one it waits on) | { kind: "unit", id } (a unit of the run: a lane that owns one of its commitments) | { kind: "commit", id } (decide: a commit git has on the default branch, 7 to 40 hex) | { kind: "receipt", path } (a receipt envelope under ${EVIDENCE_ROOT}/ of this checkout) | { kind: "invariant", id } | { kind: "owner-question", id } (id "q<n>" for a question asked in this session with ask_user_async, else "<session>:q<n>"; a guarantee needs the owner's answer, kept with the decision; a dependency needs it open; an unknown, withdrawn or dismissed one is refused). spec-item is refused until its unit ships.`,
    }),
    doc_path: Schema.optional(Schema.String).annotate({ description: "invariant: the document that states it, a path in this checkout committed at HEAD." }),
    anchor: Schema.optional(Schema.String).annotate({ description: "invariant: its heading's anchor in that document (a slug)." }),
    word: Schema.optional(Schema.String).annotate({ description: "word: the word a manual wait names." }),
    hand_back: Schema.optional(Schema.Int).annotate({ description: "route: the hand-back's number." }),
    as: Schema.optional(Schema.Literals(["routed", "rejected"])).annotate({ description: "route: routed (acted on) or rejected." }),
    owner: Schema.optional(Schema.String).annotate({ description: "list: one owner's (`-` for unowned)." }),
    standing: Schema.optional(Schema.Literals(STANDINGS)).annotate({ description: "list: one standing's." }),
    age: Schema.optional(Schema.Finite).annotate({ description: "list: only those older than this many days." }),
    all: Schema.optional(Schema.Boolean).annotate({ description: "list: closed ones too." }),
    from: Schema.optional(Schema.String).annotate({ description: "import: the register's SQLite file (a copy)." }),
    map: Schema.optional(Schema.Literals(["ergo-register"])).annotate({ description: "import: the mapping, ergo-register." }),
  }),
  "ignore",
)
export type CommitmentsInput = typeof CommitmentsInput.Type
type Field = Exclude<keyof CommitmentsInput, "action">

/** The fields each action takes, and the ones it needs. */
export const FIELDS = {
  add: ["run", "source_kind", "source_ref", "quote", "ref", "plan", "parts"],
  assign: ["id", "owner_lane", "owner_session", "after", "review_by"],
  order: ["owner_lane", "ids"],
  release: ["id"],
  decide: ["id", "why", "reason_class", "referent"],
  defer: ["id", "reason_class", "referent", "review_by"],
  reopen: ["id"],
  seen: ["ids"],
  word: ["run", "word"],
  route: ["hand_back", "as"],
  landed: ["id", "head"],
  invariant: ["id", "doc_path", "anchor"],
  list: ["owner", "standing", "run", "age", "all"],
  history: ["id"],
  import: ["run", "from", "map"],
} as const satisfies { readonly [A in Action]: ReadonlyArray<Field> }
export const REQUIRED = {
  add: ["source_kind", "source_ref", "parts"],
  assign: ["id", "owner_lane"],
  order: ["owner_lane", "ids"],
  release: ["id"],
  // reason_class is the one its referent allows when not named (`classOf`): a referent is what a reason needs.
  decide: ["id", "why", "referent"],
  defer: ["id", "referent"],
  reopen: ["id"],
  seen: ["ids"],
  word: ["word"],
  route: ["hand_back", "as"],
  landed: ["id", "head"],
  invariant: ["id", "doc_path", "anchor"],
  list: [],
  history: ["id"],
  import: ["from", "map"],
} as const satisfies { readonly [A in Action]: ReadonlyArray<Field> }

const ALL_FIELDS: ReadonlyArray<Field> = Arr.dedupe(ACTIONS.flatMap((action): ReadonlyArray<Field> => FIELDS[action]))

/** A call as its arguments are written, for an answer that names the next one. */
export const callOf = (action: Action, fields: ReadonlyArray<readonly [string, string]> = []): string =>
  `${COMMITMENTS}({ action: "${action}"${fields.map(([field, value]) => `, ${field}: ${value}`).join("")} })`

/** The call that lists every open commitment of `standing`. */
export const listCallOf = (standing: Standing): string => callOf("list", [["standing", `"${standing}"`]])

export const COMMITMENTS_DESCRIPTION = [
  "The record of what this repository's runs owe: one commitment per promised outcome, kept in a SQLite file on this host, never in prose.",
  `Record an owner's approval in the same turn: ${callOf("add", [["source_kind", '"owner-answer"'], ["source_ref", '"<session>:<q id>"'], ["quote", '"<their words>"'], ["parts", '[{ id: "auth-1", title: "…" }, …]']])}: one commitment per part, so no later part is lost.`,
  "Each open commitment has one standing, computed at each read: unowned, orphaned (its owner's lane is gone), overdue (past its review-by time), due (every wait met, not started) or held. orchestrate status, every land and the queue check list all but held.",
  "assign owns it (re-owning keeps it open; every owned one has a review-by time, 7 days by default). order starts an owner's and answers all its open ones. decide closes one with why and its evidence, the owner's included: no question to him first. A close of the owner's is on the notices line (who, when, why, evidence) until he has seen it, and reopen puts it back as it was. Only his no holds it: when he was asked about it and his latest answer is not a yes, it stays open until he says yes. seen records that he has now seen closings the section listed (his answer to a question is not that record): the line names it with the ids it lists. A unit's commitment lands when a land (orchestrate land, the work tool's) or the root's landed names the commit that holds its work, and git has that commit on the default branch; no read claims a commit. A lane removed with no land is orphaned until the root says landed, decide or assign.",
  "The root's tool: a subagent files what it finds with follow_up instead, and hands an owner's commitment it would close to its orchestrator.",
].join("\n")

export const FollowUpInput = exactInput(
  Schema.Struct({
    id: Schema.String.annotate({ description: "A slug for it, unique in the repository: letters, digits, ., _ and -." }),
    title: Schema.String.annotate({ description: "What is owed, one line of at most 200 characters." }),
    rank: Schema.optional(Schema.Literals(RANKS)).annotate({ description: "A (most) to D, only to sort." }),
    reason_class: Schema.Literals(["dependency", "measured"]).annotate({
      description: "Why it is not done now: dependency (it waits on an open commitment) or measured (a receipt orders it). Difficulty, effort and size are not reasons.",
    }),
    referent: ReferentInput.annotate({
      description: `What the reason points at, checked by the plugin: { kind: "commitment", id } for a dependency, { kind: "receipt", path } (a receipt envelope under ${EVIDENCE_ROOT}/) for a measurement.`,
    }),
    suggest_owner: Schema.optional(Schema.String).annotate({ description: "The lane you think should own it; the root decides." }),
    key: Schema.optional(Schema.String).annotate({ description: "An idempotency key of your own for this filing (a slug): a retry with the same key files nothing again. Default: the call's id." }),
    run: Schema.optional(Schema.String).annotate({ description: `The run (default "${DEFAULT_RUN}").` }),
  }),
)
export type FollowUpInput = typeof FollowUpInput.Type

export const FOLLOW_UP_DESCRIPTION = [
  "File one follow-up you found and will not do now (a missing test, a bug beside your scope, work outside your spec's Owns): one unowned commitment in the run's record, listed to the root at every status and land until it owns or decides it.",
  "It replaces a Follow-ups line in state.md or findings: file it here and name its id there.",
].join("\n")

// ── Input → command ──

const fieldsIn = (input: CommitmentsInput): ReadonlyArray<Field> => ALL_FIELDS.filter((field) => Predicate.isNotUndefined(input[field]))

/** The fields a call carries that its action does not use: the call ignores them and its answer names them. */
export const unusedOf = (input: CommitmentsInput): ReadonlyArray<Field> => {
  const takes: ReadonlyArray<Field> = FIELDS[input.action]
  return fieldsIn(input).filter((field) => !takes.includes(field))
}

/** The call without the fields its action does not use. */
const usedOf = (input: CommitmentsInput, unused: ReadonlyArray<Field>): CommitmentsInput => Struct.omit(input, unused)

/**
 * Why a call's fields do not fit its action (a field it needs is missing), else none. A field it does not use is no
 * refusal: it changes nothing the call does, so the call ignores it (`unusedOf`); a value that would change meaning (an id
 * the record does not hold, a reason_class it does not know) is still refused, by the record or the input's schema.
 */
export const inputRefusal = (input: CommitmentsInput): Option.Option<string> => {
  const needs: ReadonlyArray<Field> = REQUIRED[input.action]
  return Option.map(Arr.findFirst(needs, (field) => Predicate.isUndefined(input[field])), (field) => `${COMMITMENTS}: ${input.action} needs ${field}.`)
}

/** The parent's refusal of a subagent's call. */
export const PARENT_REFUSAL = `${COMMITMENTS}: the root's tool. A subagent files what it finds with ${FOLLOW_UP}({ id, title, suggest_owner? }) and names the rest in its hand-back.`

/**
 * The refusal of a subagent's call, at any depth: a close or reopen of the owner's commitment names it and hands it to
 * the caller's orchestrator, which alone closes it; any other call is `PARENT_REFUSAL`.
 */
export const childRefusalOf = (input: CommitmentsInput) =>
  Effect.gen(function* () {
    const id = (input.id ?? "").trim()
    const closes = input.action === "decide" || input.action === "reopen" || input.action === "defer"
    if (!closes || id === "" || Option.isSome(idRefusal(id))) return printable(PARENT_REFUSAL)
    const record = yield* CommitmentRecord
    const row = yield* Effect.orElseSucceed(
      Option.match(Option.fromUndefinedOr(record.get), {
        onNone: () => Effect.map(record.read, (snapshot) => Option.fromUndefinedOr(snapshot.commitments.get(id))),
        onSome: (get) => get(id),
      }),
      () => Option.none<Commitment>(),
    )
    const owners = Option.filter(row, isOwnerSourced)
    return Option.match(owners, {
      onNone: () => printable(PARENT_REFUSAL),
      onSome: (row) => printed`${TOOL}: ${printable(row.id)} is the owner's: only the root orchestrator closes it. Hand it to your orchestrator: name ${printable(row.id)}, why it is done or dropped, and its evidence (a commit, a receipt, a unit, another commitment) in your hand-back.`,
    })
  })


/** An ISO time as epoch ms, or why not; none when none is given. */
const msIn = (what: string, iso: Option.Option<string>): Result.Result<Option.Option<number>, string> =>
  Option.match(iso, {
    onNone: () => Result.succeed(Option.none()),
    onSome: (text) =>
      Result.fromOption(
        Option.liftPredicate(msOf(text), (ms) => !Number.isNaN(ms)).pipe(Option.map(Option.some)),
        () => `${COMMITMENTS}: ${what} is not an ISO time; the value is not repeated`,
      ),
  })

const partOf = (part: typeof Part.Type): Result.Result<PartInput, string> =>
  Result.map(msIn("the part's review_by", Option.fromUndefinedOr(part.review_by)), (reviewBy) =>
    PartInput.make({ id: part.id, title: part.title, part: Option.fromUndefinedOr(part.part), rank: Option.fromUndefinedOr(part.rank), ownerLane: Option.fromUndefinedOr(part.owner_lane), after: Option.fromUndefinedOr(part.after), reviewBy }),
  )

const addOf = (input: CommitmentsInput): Result.Result<Command, string> =>
  Result.map(Result.all((input.parts ?? []).map(partOf)), (parts) =>
    Command.cases.add.make({
      run: input.run ?? DEFAULT_RUN,
      sourceKind: input.source_kind ?? "plan-part",
      sourceRef: input.source_ref ?? "",
      quote: Option.fromUndefinedOr(input.quote),
      plan: Option.fromUndefinedOr(input.plan),
      parts,
    }),
  )

const assignOf = (input: CommitmentsInput): Result.Result<Command, string> =>
  Result.map(msIn("the review_by", Option.fromUndefinedOr(input.review_by)), (reviewBy) =>
    Command.cases.assign.make({ id: input.id ?? "", ownerLane: input.owner_lane ?? "", ownerSession: Option.fromUndefinedOr(input.owner_session), after: input.after ?? [], reviewBy }),
  )

/** A writing action's command for the record, or why the input does not make one; the record refuses what it does not take. */
export const commandOf = (input: CommitmentsInput, action: Exclude<Action, "list" | "history" | "import" | "landed" | "defer" | "invariant" | "seen">): Result.Result<Command, string> => {
  const id = input.id ?? ""
  return Match.value(action).pipe(
    Match.when("add", () => addOf(input)),
    Match.when("assign", () => assignOf(input)),
    Match.when("order", () => Result.succeed(Command.cases.order.make({ ownerLane: input.owner_lane ?? "", ids: input.ids ?? [] }))),
    Match.when("release", () => Result.succeed(Command.cases.release.make({ id }))),
    Match.when("decide", () => Result.map(reasonOfInput(COMMITMENTS, "decide", input), (reason) => Command.cases.decide.make({ id, why: input.why ?? "", reason: dataOf(reason) }))),
    Match.when("reopen", () => Result.succeed(Command.cases.reopen.make({ id }))),
    Match.when("word", () => Result.succeed(Command.cases.word.make({ run: input.run ?? DEFAULT_RUN, word: input.word ?? "" }))),
    Match.when("route", () => Result.succeed(Command.cases.route.make({ handBack: input.hand_back ?? 0, as: input.as ?? "routed" }))),
    Match.exhaustive,
  )
}

/** What each reason class needs, in one line: a refusal for a missing reason carries it, so the retry needs no docs read. */
const REASON_NEEDS =
  "a reason names reason_class and referent: guarantee (decide: the evidence, referent { kind: 'commitment', id }, { kind: 'unit', id }, { kind: 'commit', id }, { kind: 'receipt', path }, { kind: 'invariant', id } or an answered { kind: 'owner-question', id }), dependency (defer; referent { kind: 'commitment', id }, { kind: 'unit', id } or an open { kind: 'owner-question', id }), measured (defer; referent { kind: 'receipt', path })"

/**
 * The class a reason with none named takes: a decide's, which closes only by a guarantee, is a guarantee; a defer's is
 * the only class its referent's kind goes with, a guarantee set aside when the kind also waits (a commitment, a unit, an
 * owner question: a dependency; a receipt: a measurement). A class
 * derived here is the one the call could have named and been taken; it lets nothing through that naming it would not.
 */
const classOf = (action: "decide" | "defer", referent: ReferentInput): Option.Option<ReasonClass> => {
  const classes = REASON_CLASSES.filter((each) => KINDS_OF[each].includes(referent.kind))
  return Match.value(action).pipe(
    Match.when("decide", () => Option.liftPredicate("guarantee" as const, (each) => classes.includes(each))),
    // A defer keeps it open: of a kind's classes, the one that waits when it has one besides a guarantee.
    Match.orElse(() => Option.flatMap(Option.liftPredicate(Match.value(classes.length > 1).pipe(Match.when(true, () => classes.filter((each) => each !== "guarantee")), Match.orElse(() => classes)), (each) => each.length === 1), Arr.head)),
  )
}

/**
 * A call's `{ reason_class, referent }`, checked and canonicalised (reasons.ts `reasonFrom`; a bare owner question id is
 * `asker`'s), or why not. A missing class is the one its referent allows (`classOf`); else the refusal says each class's need.
 */
export const reasonOfInput = (
  tool: string,
  action: "decide" | "defer",
  input: Pick<CommitmentsInput, "reason_class" | "referent">,
  asker: Option.Option<string> = Option.none(),
): Result.Result<Reason, string> =>
  Result.mapError(
    Result.flatMap(
      Result.fromOption(
        Option.flatMap(Option.fromUndefinedOr(input.referent), (referent) =>
          Option.map(Option.orElse(Option.fromUndefinedOr(input.reason_class), () => classOf(action, referent)), (reasonClass) => [reasonClass, referent] as const),
        ),
        () => REASON_NEEDS,
      ),
      ([reasonClass, referent]) => reasonFrom(reasonClass, referent, asker),
    ),
    (why) => `${tool}: ${why}`,
  )

/** The owner question a reason names, as the questions plugin answers for it now, its words included (none: it holds no such question); none for another kind. */
const askedOf = (reason: Reason, reads: Reads): Effect.Effect<Option.Option<QuestionRead>, Printable> => {
  const referent = reason.referent
  if (referent.kind !== "owner-question") return Effect.succeed(Option.none())
  return Effect.mapError(reads.question(referent.id), (why) => printed`${TOOL}: ${why}`)
}

/** The commit a reason names when git has it on the default branch, as the host's reader says; a host that reads no git refuses it. */
const landedCommitOf = (reason: Reason, reads: Reads): Effect.Effect<Option.Option<string>, Printable> => {
  const referent = reason.referent
  if (referent.kind !== "commit") return Effect.succeed(Option.none())
  return Option.match(Option.fromUndefinedOr(reads.landed), {
    onNone: () => Effect.fail(printed`${TOOL}: this host reads no git, so a commit cannot be evidence here`),
    onSome: (read) => Effect.map(read(referent.id), (on) => Option.as(Option.liftPredicate(referent.id, () => on), referent.id)),
  })
}

/** What the record keeps of a question read: its ref and his answer, never its words. */
const keptOf = (read: QuestionRead): QuestionSeen => ({ ref: read.ref, answered: read.answered })

/** A reason the record keeps, and the receipt the evidence reader read when it is a measurement: never a caller's word. */
export const observedReason = (tool: string, reason: Reason, checkout: string) =>
  Effect.gen(function* () {
    const referent = reason.referent
    if (referent.kind !== "receipt") return { reason: dataOf(reason), observed: Option.none<ReceiptSeen>() } satisfies Observed
    const evidence = yield* Evidence
    const seen = yield* Effect.mapError(evidence.receipt(checkout, referent.path), (refused: EvidenceRefused) => printed`${printable(tool)}: ${refused.reason}`)
    return { reason: dataOf(reason), observed: Option.some(seen) } satisfies Observed
  })

/** An idempotency key: a slug. */
const KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/

/** A worker's follow-up as the record's `add`: one unowned `follow-up` commitment, its source the call. */
/** A reason as the record takes it: its data, and the receipt the evidence reader read for a measurement. */
export interface Observed {
  readonly reason: ReasonData
  readonly observed: Option.Option<ReceiptSeen>
}

/**
 * A worker's follow-up as the record's `add`: one unowned `follow-up` commitment, its source the session and the call's
 * idempotency key (its `key`, else the call's id), so a retry with the same key files nothing again.
 */
export const followUpCommandOf = (input: FollowUpInput, sessionID: string, callID: string, reason: Observed) =>
  Command.cases.add.make({
    run: input.run ?? DEFAULT_RUN,
    sourceKind: "follow-up",
    sourceRef: `${sessionID}:${input.key ?? callID}`,
    suggestOwner: Option.fromUndefinedOr(input.suggest_owner),
    parts: [PartInput.make({ id: input.id, title: input.title, rank: Option.fromUndefinedOr(input.rank) })],
    reason: Option.some(reason.reason),
    observed: reason.observed,
  })

// ── Facts ──

/** Whether `commit` is on the default branch of `checkout` (an ancestor of its tip `tip`), as git says. */
const onMainOf = (mainLine: MainLine["Service"], checkout: string, tip: string) => (commit: string) =>
  Effect.gen(function* () {
    const known = yield* mainLine.commitOf(checkout, commit)
    if (Option.isNone(known)) return false
    return (yield* mainLine.between(checkout, tip, known.value)).length === 0
  })

/**
 * The facts a read of `snapshot` needs: now, which of the commits it asks about are on the default branch (none when
 * no default branch reads), and which owners are gone (`gone`, the lanes' answer).
 */
export const factsOf = (mainLine: MainLine["Service"], checkout: string, gone: (owners: ReadonlyArray<string>) => Effect.Effect<ReadonlySet<string>>, snapshot: Snapshot, now: number) =>
  factsAcross(mainLine, [checkout], gone, snapshot, now)

/**
 * The facts of `factsOf` over several repositories (repositories.ts): a commit is on the default branch when any of
 * `checkouts` has it there, a unit's head landing in the repository its lane is in.
 */
export const factsAcross = (mainLine: MainLine["Service"], checkouts: ReadonlyArray<string>, gone: (owners: ReadonlyArray<string>) => Effect.Effect<ReadonlySet<string>>, snapshot: Snapshot, now: number) =>
  Effect.gen(function* () {
    const each = yield* Effect.forEach(Arr.dedupe(checkouts), (checkout) => onMainAmong(mainLine, checkout, asked(snapshot)))
    const onMain: ReadonlySet<string> = new Set(each.flatMap((found) => [...found]))
    const owners = ownersOf(snapshot)
    const away = yield* Arr.match(owners, { onEmpty: () => Effect.succeed<ReadonlySet<string>>(new Set()), onNonEmpty: gone })
    return { now, onMain, gone: away } satisfies Facts
  })

/** Which of `commits` git has on the default branch of `checkout`; none when no default branch reads. */
export const onMainAmong = (mainLine: MainLine["Service"], checkout: string, commits: ReadonlyArray<string>) =>
  Bool.match(commits.length === 0, {
    onTrue: () => Effect.succeed(new Set<string>()),
    onFalse: () =>
      Effect.gen(function* () {
        const tip = yield* mainLine.tip(checkout, Option.none())
        const onMain = yield* Option.match(tip, {
          onNone: () => Effect.succeed<ReadonlyArray<string>>([]),
          onSome: (head) => Effect.filter(commits, onMainOf(mainLine, checkout, head.head), { concurrency: 4 }),
        })
        return new Set(onMain)
      }),
  })

/** A workspace a land landed and the head it merged of it, as the land names it (the work tool's `landed`). */
export interface LandedLane {
  readonly path: string
  readonly head: string
}

const WorkLanded = Schema.Struct({ action: Schema.Literal("land"), pushed: Schema.String, landed: Schema.Array(Schema.Struct({ path: Schema.String, head: Schema.String })) })
const decodeWorkLanded = Schema.decodeUnknownOption(WorkLanded)

/**
 * The land event a work tool call's metadata carries: a pushed land's workspaces, each with the head it merged. A land
 * that did not push (no `pushed`, no `landed`), another action, or metadata an older work plugin wrote is none.
 */
export const workLandedOf = flow(decodeWorkLanded, Option.map((pushed) => pushed.landed))

/** A work land's answer: the commit it pushed and each workspace it landed with the head it merged. */
export const workLandOf = decodeWorkLanded

/** One claim: the commitment, its run and owner, and the commit that holds its work. */
export interface Claim {
  readonly id: string
  readonly run: string
  readonly owner: string
  readonly head: string
}

/**
 * The claims a land event makes: for each workspace it landed, the open commitment whose lane that workspace is (as
 * the lane hook recorded it, `lanePath`) and that its own unit owns, with the head the land merged of it. A workspace
 * no commitment recorded claims nothing (nothing is created), and a head the commitment claims already claims nothing
 * again (the same event twice). Nothing else claims: no read does, and git decides only whether a claimed head is on
 * the default branch.
 */
export const landClaimsOf = (snapshot: Snapshot, landed: ReadonlyArray<LandedLane>): ReadonlyArray<Claim> =>
  Arr.dedupeWith(
    landed.flatMap((lane) =>
      [...snapshot.commitments.values()].flatMap((row): ReadonlyArray<Claim> =>
        Arr.filter([{ id: row.id, run: row.run, owner: row.id, head: lane.head }], () => row.state === "open" && Option.contains(row.lanePath, lane.path) && Option.contains(row.ownerLane, row.id) && !Option.contains(row.head, lane.head)),
      ),
    ),
    (a, b) => a.id === b.id,
  )

/** Whether a pass has anything to weigh: an open commitment with a claimed head. */
const claimsStanding = (snapshot: Snapshot): boolean => [...snapshot.commitments.values()].some((row) => row.state === "open" && Option.isSome(row.head))

/**
 * One pass over the claims standing: each open commitment whose claimed head git has on the default branch lands (its
 * facts read now). It claims nothing, so a read may run it; with no claim standing it writes nothing. Answers the rows after.
 */
export const passed = (actor: Actor, now: number, facts: (snapshot: Snapshot) => Effect.Effect<Facts>) =>
  Effect.gen(function* () {
    const record = yield* CommitmentRecord
    const snapshot = yield* record.read
    if (!claimsStanding(snapshot)) return snapshot
    const read = yield* facts(snapshot)
    const done = yield* record.run(Command.cases.pass.make({ onMain: [...read.onMain], gone: [...read.gone], root: Option.none() }), { actor, now })
    return done.snapshot
  })

/** O(open) variant of `passed` for `status`: weighs claims standing on the active snapshot without scanning closed history. */
export const passedActive = (actor: Actor, now: number, facts: (snapshot: Snapshot) => Effect.Effect<Facts>) =>
  Effect.gen(function* () {
    const record = yield* CommitmentRecord
    const snapshot = yield* Option.getOrElse(Option.fromUndefinedOr(record.active), () => record.read)
    if (!claimsStanding(snapshot)) return snapshot
    const read = yield* facts(snapshot)
    const done = yield* record.run(Command.cases.pass.make({ onMain: [...read.onMain], gone: [...read.gone], root: Option.none() }), { actor, now })
    return done.snapshot
  })

/**
 * `claims` recorded, each a hand-back by `by` (`orchestrate-land`, `work-land`, the root's `landed`) from `session`
 * that claims its commitment's head, routed at once; then one pass (`passed`). Answers the rows after.
 */
export const claimsRecorded = (claims: ReadonlyArray<Claim>, by: string, session: string, actor: Actor, now: number, facts: (snapshot: Snapshot) => Effect.Effect<Facts>) =>
  Effect.gen(function* () {
    const record = yield* CommitmentRecord
    for (const claim of claims) {
      const handed = yield* record.run(
        Command.cases.hand_back.make({ run: claim.run, ownerLane: claim.owner, role: by, session, verdict: "done", head: Option.some(claim.head), claims: [claim.id] }),
        { actor, now },
      )
      const ids = handed.events.flatMap((event) => Arr.filter([Number(event.subjectId)], () => event.subjectKind === "hand_back"))
      yield* Effect.forEach(ids, (handBack) => record.run(Command.cases.route.make({ handBack, as: "routed" }), { actor, now }), { discard: true })
    }
    return yield* passed(actor, now, facts)
  })

/** The root's `landed`: where a commitment's work landed when no land event said so (a land by hand, another tool's). */
const landedOf = (input: CommitmentsInput, actor: Actor, now: number, reads: Reads) =>
  Effect.gen(function* () {
    const record = yield* CommitmentRecord
    const id = input.id ?? ""
    const head = input.head ?? ""
    if (actor.role !== ROOT) return yield* Effect.fail(printed`${TOOL}: only the root says where a commitment's work landed`)
    const badId = idRefusal(id)
    if (Option.isSome(badId)) return yield* Effect.fail(printed`${TOOL}: ${printable(badId.value)}`)
    const got = yield* Option.match(Option.fromUndefinedOr(record.get), {
      onNone: () => Effect.map(record.read, (s) => Option.fromUndefinedOr(s.commitments.get(id))),
      onSome: (get) => get(id),
    })
    const row = Option.filter(got, (each) => each.state === "open")
    if (Option.isNone(row)) return yield* Effect.fail(printed`${TOOL}: ${printable(id)} is not an open commitment`)
    if (Option.isNone(row.value.ownerLane)) return yield* Effect.fail(printed`${TOOL}: ${printable(id)} is unowned; own it first: ${printable(callOf("assign", [["id", String(printableJson(id))], ["owner_lane", `"${ROOT}"`]]))}`)
    const claims = Arr.filter([{ id, run: row.value.run, owner: row.value.ownerLane.value, head }], () => !Option.contains(row.value.head, head))
    const after = yield* claimsRecorded(claims, "landed", actor.id, actor, now, reads.facts)
    const landed = Option.exists(Option.fromUndefinedOr(after.commitments.get(id)), (each) => each.state === "landed")
    return Match.value(landed).pipe(
      Match.when(true, () => printed`${TOOL}: ${printable(id)} landed: ${printable(head)} is on the default branch.`),
      Match.orElse(() => printed`${TOOL}: ${printable(id)} claims ${printable(head)}; it lands once git has ${printable(head)} on the default branch (it does not now).`),
    )
  })


/**
 * Which of `owners` are gone: a unit with no lane in the base's list. `root` never is, and with no list (the work
 * plugin did not answer) none is: an unread list orphans nothing.
 */
export const goneOf = (owners: ReadonlyArray<string>, lanes: Option.Option<{ readonly rifts: ReadonlyArray<Lane>; readonly workrift: boolean }>): ReadonlySet<string> =>
  new Set(
    Option.match(lanes, {
      onNone: () => [],
      onSome: (listed) => owners.filter((owner) => owner !== ROOT && lanesOf(owner, listed.rifts, listed.workrift).length === 0),
    }),
  )

// ── Answers ──

const TOOL = printable(COMMITMENTS)
const FOLLOW = printable(FOLLOW_UP)
const LINE = printable("\n")
const EMPTY_LINE = printable("")
const COMMA = printable(", ")
const count = (value: number): Printable => printable(String(value))
const namesOf = (ids: ReadonlyArray<string>): Printable => Arr.match(ids, {
  onEmpty: () => printable("none"),
  onNonEmpty: (each) => joined(each.map(printable), COMMA),
})

const isOwnerSourced = (row: Commitment): boolean => OWNER_KINDS.includes(row.sourceKind)

/** The order the section names a standing's ids in: owner-sourced first, then oldest, then by id. */
export const sectionOrder: Order.Order<Commitment> = Order.combineAll([
  Order.mapInput(Order.Boolean, (row: Commitment) => !isOwnerSourced(row)),
  Order.mapInput(Order.String, (row: Commitment) => row.createdAt),
  Order.mapInput(Order.String, (row: Commitment) => row.id),
])

const idsLine = (standing: Standing, rows: ReadonlyArray<Commitment>): Printable => {
  const named = Arr.sort(rows, sectionOrder).slice(0, SECTION_IDS).map((row) => row.id)
  const more = Arr.filter([`, and ${rows.length - named.length} more: ${listCallOf(standing)}`], () => rows.length > named.length)
  return printed`- ${printable(standing)}: ${namesOf(named)}${printable(more.join(""))}${printable(Option.getOrElse(Option.fromUndefinedOr(RESOLVES[standing]), () => ""))}`
}

/** What a listed standing's line says resolves it, where the standing calls for a tool call the others do not. */
const RESOLVES: Partial<Record<Standing, string>> = {
  orphaned: `. Each lane is gone and no land named its commit: ${callOf("landed", [["id", '"<id>"'], ["head", '"<commit>"']])} when its work is on the default branch, else decide it with why, or assign it to re-own (${callOf("list", [["standing", '"orphaned"']])} shows each one's lane, start and claim).`,
}

/** What the section lists: each listed standing's commitments, the unrouted hand-backs and the unseen notices. */
export interface Listed {
  readonly by: ReadonlyMap<Standing, ReadonlyArray<Commitment>>
  readonly unrouted: ReadonlyArray<number>
  /** Outside-run closes first, then by id. */
  readonly notices: ReadonlyArray<Commitment>
}

export const listedOf = (snapshot: Snapshot, facts: Facts): Listed => ({ by: standingsOf(snapshot, facts), unrouted: unroutedOf(snapshot), notices: noticeRowsOf(snapshot) })

/** The unseen notices' rows (`noticesOf`): those closed by a session with no earlier event in their run first, then by id. */
export const noticeRowsOf = (snapshot: Snapshot): ReadonlyArray<Commitment> =>
  Arr.sort(
    noticesOf(snapshot).flatMap((id) => Option.toArray(Option.fromUndefinedOr(snapshot.commitments.get(id)))),
    Order.combine(Order.mapInput(Order.Boolean, (row: Commitment) => !row.noticeOutsideRun), Order.mapInput(Order.String, (row: Commitment) => row.id)),
  )

/** A notice as the section names it: its id, run and closing session, and whether that session had acted in the run. */
const noticeOf = (row: Commitment): Printable =>
  printed`${printable(row.id)} (${joined([printed`run ${printable(row.run)}`, ...Option.toArray(Option.map(row.noticeBy, (by) => printed`by ${printable(by)}`)), ...Arr.filter([printable("outside its run")], () => row.noticeOutsideRun)], COMMA)})`

/** The call that records the owner's sight of the notices line's rows: exactly the ids it lists, `SECTION_IDS` at most. */
const seenCallOf = (rows: ReadonlyArray<Commitment>): Printable => {
  const ids = rows.slice(0, SECTION_IDS).map((row) => row.id)
  return printed`${printable(COMMITMENTS)}({ action: "seen", ids: ${printableJson(ids)} })`
}

/** At most `SECTION_IDS` of `items`, then how many more and the call that lists them. */
const capped = (items: ReadonlyArray<Printable>, rest: Printable): Printable =>
  joined([joined(items.slice(0, SECTION_IDS), COMMA), ...Arr.filter([printed`and ${count(items.length - SECTION_IDS)} more: ${rest}`], () => items.length > SECTION_IDS)], COMMA)

const countOf = (listed: Listed, standing: Standing): number => (listed.by.get(standing) ?? []).length

/**
 * The record's section: the counts by standing, then each listed standing's ids (at most ten, owner-sourced first,
 * then oldest, with the call that lists the rest), the unrouted hand-backs and the notices the owner has not seen.
 * Nothing when nothing is listed, unrouted or unseen: only held is quiet, so a record of held ones says nothing.
 */
export const sectionOf = (listed: Listed): ReadonlyArray<Printable> => {
  const open = STANDINGS.reduce((sum, standing) => sum + countOf(listed, standing), 0)
  const loud = LISTED.reduce((sum, standing) => sum + countOf(listed, standing), 0)
  if (loud + listed.unrouted.length + listed.notices.length === 0) return []
  const counts = STANDINGS.map((standing) => `${countOf(listed, standing)} ${standing}`).join(", ")
  const lines = LISTED.flatMap((standing) => Arr.match(listed.by.get(standing) ?? [], { onEmpty: () => [], onNonEmpty: (rows) => [idsLine(standing, rows)] }))
  return [
    printed`Commitments: ${count(open)} open (${printable(counts)}). Only held is quiet: own (${printable(callOf("assign"))}), order or decide each listed one.`,
    ...lines,
    ...Arr.match(listed.unrouted, { onEmpty: () => [], onNonEmpty: (ids) => [printed`- unrouted hand-backs: ${capped(ids.map(count), printable("the oldest are named; routing them names the next"))}: ${printable(callOf("route"))}`] }),
    ...Arr.match(listed.notices, { onEmpty: () => [], onNonEmpty: (rows) => [printed`- closed by decision, not yet seen by the owner: ${capped(rows.map(noticeOf), printable(callOf("list", [["all", "true"]])))}. Who, when, why and on what: ${printable(callOf("list", [["all", "true"]]))}; undo one: ${printable(callOf("reopen", [["id", '"<id>"']]))}. Once the owner has seen them, record it: ${seenCallOf(rows)}`] }),
  ]
}

/** Identity for the queue check: compare validated original ids, never the text that renders them. */
export const sectionKeys = (listed: Listed): ReadonlyArray<string> => [
  ...LISTED.flatMap((standing) => (listed.by.get(standing) ?? []).map((row) => `commitment:${standing}:${row.id}`)),
  ...listed.unrouted.map((id) => `hand-back:${id}`),
  ...listed.notices.map((row) => `notice:${row.id}`),
]

const DAY = 86_400_000

const rowLine = (snapshot: Snapshot, facts: Facts) => (row: Commitment): Printable => {
  const where = Match.value(row.state).pipe(
    Match.when("open", () => standingOf(snapshot, row, facts)),
    Match.orElse((state) => state),
  )
  const owner = Option.getOrElse(row.ownerLane, () => "-")
  const review = Option.match(row.reviewBy, { onNone: () => EMPTY_LINE, onSome: (at) => printed` review by ${printable(at)}` })
  // Its last known lane facts: where its lane was, the commit it started at, the commit a land or the root claimed.
  const lastKnown = [
    ...Option.toArray(Option.map(row.lanePath, (path) => printed`lane ${printable(path)}`)),
    ...Option.toArray(Option.map(row.startHead, (head) => printed`started at ${printable(head)}`)),
    ...Option.toArray(Option.map(row.head, (head) => printed`claims ${printable(head)}`)),
  ]
  const known = Arr.match(lastKnown, { onEmpty: () => EMPTY_LINE, onNonEmpty: (each) => printed`; ${joined(each, COMMA)}` })
  return printed`${printable(row.id)} [${printable(where)}] ${printable(owner)}: ${printable(row.title)} (${printable(row.sourceKind)} ${printable(row.sourceRef)}; ${printable(row.run)})${review}${known}${reasonPart(row)}`
}

/** A row's reason, or how a reasonless close was made: an import's is printed "historical, unclassified". */
const reasonPart = (row: Commitment): Printable =>
  Option.match(row.reason, {
    onSome: (reason) => Match.value(row.state).pipe(
      Match.when("decided", () => printed`; closed at ${printable(row.updatedAt)}${printable(Option.match(row.noticeBy, { onNone: () => "", onSome: (by) => ` by ${by}` }))}, why ${printableJson(quoteOf(Option.getOrElse(row.decidedWhy, () => "")))}, on ${lineOf(reason)}`),
      Match.orElse(() => printed`; waits on ${lineOf(reason)}`),
    ),
    onNone: () =>
      Option.match(row.unreasonedClose, {
        onNone: () => EMPTY_LINE,
        onSome: (close) => {
          if (close === "historical") return printable("; historical, unclassified")
          return printable("; placed in its parts")
        },
      }),
  })

/** A row the list's filters keep. */
const kept = (input: CommitmentsInput, snapshot: Snapshot, facts: Facts) => (row: Commitment): boolean =>
  (input.all === true || row.state === "open") &&
  Option.getOrElse(Option.map(Option.fromUndefinedOr(input.owner), (owner) => Option.getOrElse(row.ownerLane, () => "-") === owner), () => true) &&
  Option.getOrElse(Option.map(Option.fromUndefinedOr(input.run), (run) => row.run === run), () => true) &&
  Option.getOrElse(Option.map(Option.fromUndefinedOr(input.age), (days) => facts.now - msOf(row.createdAt) > days * DAY), () => true) &&
  Option.getOrElse(Option.map(Option.fromUndefinedOr(input.standing), (standing) => row.state === "open" && standingOf(snapshot, row, facts) === standing), () => true)

/** The list action's answer: one line per commitment the filters keep, by id. */
export const listAnswer = (input: CommitmentsInput, snapshot: Snapshot, facts: Facts): Printable => {
  const rows = Arr.sort([...snapshot.commitments.values()].filter(kept(input, snapshot, facts)), Order.mapInput(Order.String, (row: Commitment) => row.id))
  return Arr.match(rows, {
    onEmpty: () => printed`${TOOL}: none match.`,
    onNonEmpty: (each) => joined([printed`${TOOL}: ${count(each.length)}`, ...each.map(rowLine(snapshot, facts))], LINE),
  })
}

const eventLine = (event: StoredEvent): Printable => {
  const states = Option.match(Option.all([event.fromState, event.toState]), { onNone: () => EMPTY_LINE, onSome: ([from, to]) => printed` ${printable(from)} → ${printable(to)}` })
  const note = joined(Arr.filter([printed` (${printable(event.note)})`], () => event.note !== ""), EMPTY_LINE)
  // The reason the event carried: history keeps it after a reopen clears the row's.
  const happened = event.happening
  const reason = Match.value(happened).pipe(
    Match.tag("decided", "deferred", (each) => Option.some(each.reason)),
    Match.tag("promised", (each) => each.reason),
    Match.tag("imported", (each) => Option.as(Option.liftPredicate(each.row.state, (state) => state === "decided"), "historical, unclassified")),
    Match.orElse(() => Option.none<ReasonData | string>()),
  )
  const why = Option.match(reason, {
    onNone: () => EMPTY_LINE,
    onSome: (each) => {
      if (Predicate.isString(each)) return printed`; ${printable(each)}`
      return printed`; ${lineOf(each)}`
    },
  })
  // Whose word closed it: the owner's answer the decision kept, as it stood.
  const word = Match.value(happened).pipe(
    Match.tag("decided", (each) => Option.flatMap(each.evidence, (evidence) => Option.map(Option.liftPredicate(evidence, EvidenceData.guards.answer), (given) => given.answer))),
    Match.orElse(() => Option.none<string>()),
  )
  const answered = Option.match(word, { onNone: () => EMPTY_LINE, onSome: (answer) => printed`; the owner answered: ${printableJson(answer)}` })
  return printed`${count(event.seq)} ${printable(event.at)} ${printable(event.happening._tag)}${states} by ${printable(event.actor.role)} ${printable(event.actor.id)}${note}${why}${answered}`
}

/** The history action's answer: every event of the commitment, oldest first. */
export const historyAnswer = (id: string, events: ReadonlyArray<StoredEvent>): Printable =>
  Arr.match(events, {
    onEmpty: () => printed`${TOOL}: ${printable(id)} has no history: no such commitment.`,
    onNonEmpty: (each) => joined([printed`${TOOL}: ${printable(id)}`, ...each.map(eventLine)], LINE),
  })

const idsOf = (events: ReadonlyArray<RecordEvent>, tag: RecordEvent["happening"]["_tag"]): ReadonlyArray<string> =>
  Arr.dedupe(events.flatMap((event) => Arr.filter([event.subjectId], () => event.happening._tag === tag)))

/** What a writing action did, in a line or two: the commitments it touched, and what the root does next. */
export const doneAnswer = (command: Command, events: ReadonlyArray<RecordEvent>, snapshot: Snapshot): Printable =>
  Match.value(command).pipe(
    Match.tag("add", (add) => {
      const unowned = add.parts.filter((part) => Option.isNone(part.ownerLane)).map((part) => part.id)
      const placed = idsOf(events, "placed").map((id) => printed` ${printable(id)} is placed in them: closed, its parts carry it.`)
      return printed`${TOOL}: added ${namesOf(add.parts.map((part) => part.id))}. Unowned until assigned: ${namesOf(unowned)}.${joined(placed, EMPTY_LINE)}`
    }),
    Match.tag("assign", (assign) =>
      Option.match(Option.fromUndefinedOr(snapshot.commitments.get(assign.id)), {
        onNone: () => printed`${TOOL}: ${printable(assign.id)} not found.`,
        onSome: (row) => printed`${TOOL}: ${printable(row.id)} owned by ${printable(assign.ownerLane)}, review by ${printable(Option.getOrElse(row.reviewBy, () => "-"))}; waits on ${Arr.match(row.after, { onEmpty: () => printable("none"), onNonEmpty: (items) => joined(items.map((each) => printed`${printable(each.kind)} ${printable(each.ref)}`), COMMA) })}.`,
      }),
    ),
    Match.tag("order", (order) => {
      const open = [...snapshot.commitments.values()].filter((row) => row.state === "open" && Option.contains(row.ownerLane, order.ownerLane))
      return printed`${TOOL}: started ${namesOf(idsOf(events, "ordered"))}. ${printable(order.ownerLane)}'s open commitments, each placed by this order: ${namesOf(open.map((row) => row.id))}.`
    }),
    Match.tag("decide", (decide) => {
      const noticed = Option.exists(Option.fromUndefinedOr(snapshot.commitments.get(decide.id)), (row) => Option.isSome(row.noticeUntil))
      const told = Arr.filter([` It is the owner's: the notices line tells him who closed it, when, why and on what, and he can have it reopened (${callOf("reopen", [["id", String(printableJson(decide.id))]])}).`], () => noticed)
      return printed`${TOOL}: ${printable(decide.id)} closed by decision, ${lineOf(decide.reason)}.${printable(told.join(""))}`
    }),
    Match.tag("defer", (defer) => printed`${TOOL}: ${printable(defer.id)} stays open, waiting on ${lineOf(defer.reason)}.`),
    Match.tag("invariant", (invariant) =>
      Option.match(Option.fromUndefinedOr(snapshot.invariants.get(invariant.id)), {
        onNone: () => printed`${TOOL}: invariant ${printable(invariant.id)} not found.`,
        onSome: (held) => printed`${TOOL}: invariant ${printable(held.id)} declared: ${printable(held.docPath)}#${printable(held.anchor)} at ${prefixOf(printable(held.commit), 12)}; a guarantee names it as { kind: "invariant", id: ${printableJson(held.id)} }.`,
      }),
    ),
    Match.tag("reopen", (reopen) =>
      Option.match(Option.fromUndefinedOr(snapshot.commitments.get(reopen.id)), {
        onNone: () => printed`${TOOL}: ${printable(reopen.id)} not found.`,
        onSome: (row) => printed`${TOOL}: ${printable(row.id)} is open again as its decision found it: owned by ${printable(Option.getOrElse(row.ownerLane, () => "none"))}, ${Option.match(row.reason, { onNone: () => printable("no reason"), onSome: (reason) => printed`waiting on ${lineOf(reason)}` })}; its history kept.`,
      }),
    ),
    Match.tag("word", (word) => printed`${TOOL}: word ${printable(word.word)} given in ${printable(word.run)}.`),
    Match.tag("route", (route) => printed`${TOOL}: hand-back ${count(route.handBack)} ${printable(route.as)}.`),
    Match.orElse((other) => printed`${TOOL}: ${printable(other._tag)} done (changes: ${count(events.length)}).`),
  )

// ── A call ──

/** What a call reads from outside the record: a standing's facts, and an import's register (read and mapped). */
export interface Reads {
  readonly facts: (snapshot: Snapshot) => Effect.Effect<Facts>
  readonly register: (from: string, run: string, now: number) => Effect.Effect<{ readonly command: Command; readonly counts: string }, Printable>
  /** The checkout the call runs in: where the evidence reader looks for a receipt or a declared document. */
  readonly checkout: string
  /**
   * The owner question `ref` (`<session>:<q id>`) as the questions plugin answers for it now: answered (with the answer),
   * open, or none when it holds no such question; why not when this host cannot ask (the CLI).
   */
  readonly question: (ref: string) => Effect.Effect<Option.Option<QuestionRead>, Printable>
  /**
   * The calling session's user turn `ref` (`<session>/<message>`), or its newest when none is named: never a
   * synthetic message. A host that supplies none keeps the model's quote and source_ref, and its decide needs no turn.
   */
  readonly turn?: (ref: Option.Option<string>) => Effect.Effect<Option.Option<Turn>, Printable>
  /**
   * The calling session's owner questions he answered (oldest first), where the host keeps them: a refusal offers the
   * decide that cites one about the commitment. A host that supplies none offers none.
   */
  readonly answered?: Effect.Effect<ReadonlyArray<AnsweredSeen>>
  /** Whether git has `commit` on the default branch, where the host reads git: a decide's commit evidence. */
  readonly landed?: (commit: string) => Effect.Effect<boolean, Printable>
}

/** An owner question as the questions plugin answers for it: what the record keeps of it, and its words when the host reads them (an owner's drop checks they are about that commitment). */
export interface QuestionRead extends QuestionSeen {
  readonly question?: string
}

/** An owner question he answered, as the questions plugin keeps it: its ref (`<session>:<q id>`), its text and when. */
export interface AnsweredSeen {
  readonly ref: string
  readonly question: string
  readonly at: number
}

/** One user turn as the host's session store holds it: its reference, its text and when it was written (epoch ms). */
export interface Turn {
  readonly ref: string
  readonly text: string
  readonly at: number
  /** On a read of the session's newest turn (no ref named): how many user turns the session holds. */
  readonly among?: number
}

/** The cut mark a quote that is not the whole of his words ends in. */
export const CUT = "…"

/**
 * The words a row quotes of a turn: the text itself when it is one line of at most TEXT_MAX, else its words on one
 * line, secrets redacted, cut to end in CUT within TEXT_MAX, so a cut quote never passes for the whole; the whole is
 * one read of its ref.
 */
export const quoteOf = (text: string): string => {
  if (text.length <= TEXT_MAX && !/[\n\r]/.test(text)) return text
  // Redacted before the cut, so a cut never leaves a fragment of a secret too short for the record's redaction to know.
  const line = secretFree(text.replace(/\s+/g, " ").trim())
  return line.slice(0, TEXT_MAX - CUT.length) + CUT
}

/** A question's ref as the add names it: `<session>:q<n>`, or `q<n>` for one this session asked; none for a turn. */
export const questionRefOf = (sourceRef: string, session: string): Option.Option<string> =>
  Option.orElse(
    Option.map(Option.liftPredicate(sourceRef, (ref) => /^q\d+$/.test(ref)), (id) => `${session}:${id}`),
    () => Option.liftPredicate(sourceRef, (ref) => /^[A-Za-z0-9._-]+:q\d+$/.test(ref)),
  )

type Add = Extract<Command, { _tag: "add" }>
type TurnRead = NonNullable<Reads["turn"]>

/** An add of the owner's: one an owner-ask or owner-answer files. */
const isOwnerAdd = (command: Command): command is Add => command._tag === "add" && OWNER_KINDS.includes(command.sourceKind)

/** The owner's words as the host read them: where they are (his turn, or the question he answered) and their text. */
export interface Words {
  readonly ref: string
  readonly text: string
}

/** An owner's add with his words in place of the call's: it cites them and quotes them (quoteOf); none keeps the add as the call made it. */
export const withWords = (add: Add, words: Option.Option<Words>): Add =>
  Option.match(words, { onNone: () => add, onSome: (each) => Command.cases.add.make({ ...add, sourceRef: each.ref, quote: Option.some(quoteOf(each.text)) }) })

// ── His no ──

/**
 * Whether the owner's question `text` is about `row`: it names its id as a whole word. A title is not a name: one
 * commitment's title can sit inside another's question ("the banner" in "the banner row").
 */
const isAbout = (text: string, row: Pick<Commitment, "id">): boolean => text.split(/[^A-Za-z0-9._-]+/).some((word) => word.replace(/\.+$/, "") === row.id)

const YES = new Set(["yes", "y", "yeah", "yep", "yup", "ok", "okay", "sure", "approved", "approve", "agreed"])
const NOT = new Set(["no", "not", "keep", "don't", "dont", "wait", "never", "stop", "hold"])

/** Whether his answer is a yes: its first word says yes and no word says no, keep or wait. Nothing else is guessed. */
export const isYes = (answer: string): boolean => {
  const words = answer.toLowerCase().match(/[a-z']+/g) ?? []
  return Option.exists(Arr.head(words), (first) => YES.has(first)) && !words.some((word) => NOT.has(word))
}

/**
 * The owner's no, kept: when he was asked about `id` (a question of this session naming it, answered by `now`) and his
 * latest answer about it is not a yes, a decide is refused, naming his answer, until he says yes to a later question. A
 * host that keeps no answered questions holds none.
 */
const ownerNoOf = (id: string, reads: Reads, now: number) =>
  Effect.gen(function* () {
    const answered = yield* Option.match(Option.fromUndefinedOr(reads.answered), { onNone: () => Effect.succeed<ReadonlyArray<AnsweredSeen>>([]), onSome: (read) => read })
    const latest = Arr.last(Arr.sort(answered.filter((each) => each.at <= now && isAbout(each.question, { id })), Order.mapInput(Order.Number, (each: AnsweredSeen) => each.at)))
    if (Option.isNone(latest)) return
    const read = yield* Effect.mapError(reads.question(latest.value.ref), (why) => printed`${TOOL}: ${why}`)
    const given = Option.flatMap(read, (each) => each.answered)
    if (Option.isNone(given) || isYes(given.value.answer)) return
    return yield* Effect.fail(
      printed`${TOOL}: the owner was asked about ${printable(id)}: his latest answer about ${printable(id)} (${printable(latest.value.ref)}) is ${printableJson(quoteOf(given.value.answer))}, not a yes, and his no is never overridden: it stays open. Ask him again (ask_user_async, naming ${printable(id)}); his later yes lifts this.`,
    )
  })

/** The fewest words a decide's why says. */
const WHY_WORDS = 3

/** Why a decide's why is too short to tell the owner why it closed, else none. */
const whyRefusal = (why: string): Option.Option<Printable> =>
  Option.liftPredicate(printed`${TOOL}: a decide's why says in at least ${count(WHY_WORDS)} words why it closes (what was done, or why it is dropped): the owner reads it on the notices line`, () => (why.match(/\S+/g) ?? []).length < WHY_WORDS)

/** A session's message as a turn reader sees it: its id, its type (`user`, `assistant`, `synthetic`, …), text and time (ms). */
export interface MessageSeen {
  readonly id: string
  readonly type: string
  readonly text: string
  readonly at: number
}

/**
 * The user turn `ref` (`<session>/<message>`, a `<host>:` prefix read past) of session `sessionID` among `messages`, or its
 * newest user turn when none is named. Only a `user` message is his: a synthetic one (a harness note, a wake, a
 * subagent's result, even a delivered answer, which counts only through its question) never is.
 */
export const userTurnOf = (messages: ReadonlyArray<MessageSeen>, sessionID: string, ref: Option.Option<string>): Option.Option<Turn> => {
  const turns = Arr.filterMap(messages, (message) => Result.fromOption(Option.as(Option.liftPredicate(message, (each) => each.type === "user"), { ref: `${sessionID}/${message.id}`, text: message.text, at: message.at }), () => message.id))
  return Option.match(ref, {
    onNone: () => Option.map(Arr.last(turns), (newest) => ({ ...newest, among: turns.length })),
    onSome: (named) => Arr.findFirst(turns, (turn) => turn.ref === named.replace(/^[^:/\s]+:/, "")),
  })
}

const turnIn = (read: TurnRead, ref: Option.Option<string>): Effect.Effect<Option.Option<Turn>, Printable> => Effect.mapError(read(ref), (why) => printed`${TOOL}: ${why}`)

/**
 * The owner's words an add of his quotes, read here, never the call's: an owner-answer whose source_ref names a question
 * quotes his answer to it; every other owner add quotes his turn (ref, else the newest).
 */
const wordsOf = (input: CommitmentsInput, add: Add, actor: Actor, reads: Reads, read: TurnRead): Effect.Effect<Words, Printable> =>
  Option.match(Option.flatMap(Option.liftPredicate(add, (each) => each.sourceKind === "owner-answer"), (each) => questionRefOf(each.sourceRef, actor.id)), {
    onSome: (question) =>
      Effect.flatMap(Effect.mapError(reads.question(question), (why) => printed`${TOOL}: ${why}`), (seen) =>
        Option.match(Option.flatMap(seen, (each) => each.answered), {
          onNone: () => Effect.fail(printed`${TOOL}: the owner has not answered ${printable(question)}: an owner-answer quotes his answer`),
          onSome: (answered) => Effect.succeed({ ref: question, text: answered.answer }),
        }),
      ),
    onNone: () =>
      Effect.flatMap(turnIn(read, Option.fromUndefinedOr(input.ref)), (turn) =>
        Option.match(turn, {
          onNone: () => Effect.fail(printed`${TOOL}: ref names no user turn of this session (or it has none); the value is not repeated`),
          onSome: (each) => Effect.succeed({ ref: each.ref, text: each.text }),
        }),
      ),
  })

/** Why a record call failed, in its words. */
export const whyOf = (failed: RecordRefused | RecordFailed | string): Printable =>
  Match.value(failed).pipe(
    Match.when(Predicate.isString, printable),
    Match.tag("RecordRefused", (refused) => printed`${printable(COMMITMENTS)}: ${refused.reason}`),
    Match.orElse((other) => printed`${printable(COMMITMENTS)}: ${other.message}`),
  )

const displayFailure = (failed: RecordRefused | RecordFailed | Printable): Printable => {
  if (Predicate.isString(failed)) return failed
  return whyOf(failed)
}

const imported = (events: ReadonlyArray<RecordEvent>): number => events.filter((event) => event.happening._tag === "imported").length

/** How a rest of `seen` ids reads: none of them waits on the owner's sight, so nothing was recorded for them. */
const noSightOf = (others: ReadonlyArray<string>): Printable =>
  printed` Nothing recorded for ${namesOf(others)}: ${printable(Match.value(others.length).pipe(Match.when(1, () => "it is not a decision"), Match.orElse(() => "they are not decisions")))} waiting on the owner's sight.`

/**
 * The `seen` action: the owner's sight of decisions the record told him of, recorded on his behalf by the root he told.
 * Only rows the record still tells of are marked; a row it does not list is named back and changes nothing (his answer
 * to a question is no such record).
 */
const seenOf = (actor: Actor, now: number, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const record = yield* CommitmentRecord
    const listed = (yield* Option.getOrElse(Option.fromUndefinedOr(record.active), () => record.read)).commitments
    const waits = (id: string) => Option.exists(Option.fromUndefinedOr(listed.get(id)), (row) => Option.isSome(row.noticeUntil))
    const marked = Arr.filter(ids, waits)
    const rest = Arr.filter(ids, (id) => !waits(id))
    yield* Effect.forEach(marked, (id) => record.run(Command.cases.seen.make({ id }), { actor, now }), { discard: true })
    return printed`${TOOL}: seen ${namesOf(marked)}.${Arr.match(rest, { onEmpty: () => EMPTY_LINE, onNonEmpty: noSightOf })}`
  })

// ── A refusal's help ──

/** The words a refusal says when no call of its kind passes as the record stands: its example is the first thing to do. */
export const FIRST_STEP = "No call passes yet:"
/** Before the call a first step leads to, spelled out in full: after the first step, that call passes. */
export const THEN = "Then:"
/** The words a refusal says when nothing the caller can call makes it pass: why follows, then the read that shows the record. */
export const NO_CALL = "Nothing makes this call pass:"

/** A call a refusal ends with: a commitments call. */
export type Step = { readonly tool: typeof COMMITMENTS; readonly input: CommitmentsInput }

/** A value as a call's argument is written: JSON, its keys bare. */
const rendered = (value: Schema.Json): string => {
  if (!Predicate.isObjectKeyword(value)) return String(printableJson(value))
  if (Arr.isArray<Schema.JsonArray | Schema.JsonObject>(value)) return `[${value.map(rendered).join(", ")}]`
  return `{ ${Object.entries(value).map(([key, inner]) => `${key}: ${rendered(inner)}`).join(", ")} }`
}

const decodeJson = Schema.decodeUnknownSync(Schema.Json)

/** A step as it is written: `tool({ … })`, pasted back as it stands. */
export const stepText = (step: Step): string => `${step.tool}(${rendered(decodeJson(step.input))})`

const open = (snapshot: Snapshot): ReadonlyArray<Commitment> => [...snapshot.commitments.values()].filter((row) => row.state === "open")
const openId = (snapshot: Snapshot, id: Option.Option<string>): Option.Option<Commitment> =>
  Option.filter(Option.flatMap(id, (each) => Option.fromUndefinedOr(snapshot.commitments.get(each))), (row) => row.state === "open")

/** A slug none of `taken` is: `wanted` when free, else it with the first free suffix. */
const freshId = (taken: ReadonlySet<string>, wanted: string): string => {
  const base = Option.getOrElse(Option.liftPredicate(wanted.trim(), (id) => KEY.test(id) && id.length <= 72), () => "new-commitment")
  return Option.getOrElse(Arr.findFirst([base, ...Arr.range(2, 99).map((n) => `${base}-${n}`)], (id) => !taken.has(id)), () => base)
}

/** What a refusal's help reads besides the call: the record as it stands, the owner's answered questions, the documents an invariant may cite. */
interface Help {
  readonly snapshot: Snapshot
  readonly answered: ReadonlyArray<AnsweredSeen>
  readonly session: string
}


/** The owner questions he answered about `row`, newest first, as a referent names them: bare when asked in this session. */
const questionsOf = (help: Help, row: Option.Option<Commitment>): ReadonlyArray<ReferentInput> =>
  Option.match(row, {
    onNone: () => [],
    onSome: (each) =>
      help.answered
        .filter((question) => isAbout(question.question, each))
        .toReversed()
        .map((question): ReferentInput => ({ kind: "owner-question", id: Option.getOrElse(Option.map(Option.liftPredicate(question.ref, (ref) => ref.startsWith(`${help.session}:`)), (ref) => ref.slice(help.session.length + 1)), () => question.ref) })),
  })

/**
 * The calls a refused `input` could have been, from what the record holds now: its own fields where they are good, the
 * rest from real rows (an open id, an owner question he answered about it, a declared invariant, an unrouted hand-back,
 * a free id, a committed document), never a placeholder. The help tries each against the record as it stands and keeps
 * the first that passes.
 */
const candidatesOf = (input: CommitmentsInput, help: Help): ReadonlyArray<CommitmentsInput> => {
  const snapshot = help.snapshot
  const calls = (made: ReadonlyArray<CommitmentsInput>) => made
  const row = openId(snapshot, Option.fromUndefinedOr(input.id))
  const id = Option.map(row, (each) => each.id)
  const ids = (make: (id: string) => ReadonlyArray<CommitmentsInput>) => Option.getOrElse(Option.map(id, make), () => [])
  const why = decidedWhyOf(input)
  // Only a referent the caller named, an owner question he answered about this commitment, or the commitment's own: never one the help picks.
  const referents: ReadonlyArray<ReferentInput> = [
    ...Option.toArray(Option.fromUndefinedOr(input.referent)),
    ...questionsOf(help, row),
    ...Option.toArray(Option.flatMap(Option.flatMap(row, (each) => each.reason), (reason) => Option.map(referentOf(reason.referent), referentInputOf))),
  ]
  const lanes = Arr.dedupe([...Option.toArray(Option.filter(Option.fromUndefinedOr(input.owner_lane), (lane) => KEY.test(lane))), ROOT])
  return Match.value(input.action).pipe(
    Match.when("add", () => {
      const parts = Arr.match(input.parts ?? [], { onEmpty: () => [{ id: "new-commitment", title: "the promised outcome" }], onNonEmpty: (given) => given.map((part) => ({ id: part.id, title: Option.getOrElse(Option.filter(Option.some(part.title), (title) => title.trim() !== "" && !/[\n\r]/.test(title) && title.length <= TEXT_MAX), () => "the promised outcome") })) })
      const taken = new Set(snapshot.commitments.keys())
      const fresh = parts.map((part) => {
        const id = freshId(taken, part.id)
        taken.add(id)
        return { ...part, id }
      })
      return calls([{ ...input, parts: fresh }, { action: "add", source_kind: "plan-part", source_ref: "plan.md:1", parts: fresh }])
    }),
    Match.when("assign", () => ids((each) => lanes.flatMap((lane) => calls([{ ...input, id: each, owner_lane: lane }, { action: "assign", id: each, owner_lane: lane }])))),
    Match.when("order", () => {
      const owned = open(snapshot).filter((each) => Option.isSome(each.ownerLane))
      const byLane = Arr.dedupe(owned.flatMap((each) => Option.toArray(each.ownerLane)))
      return [...lanes, ...byLane].map((lane): CommitmentsInput => ({ action: "order", owner_lane: lane, ids: owned.filter((each) => Option.contains(each.ownerLane, lane)).map((each) => each.id) }))
    }),
    Match.when("release", () => ids((each) => calls([{ action: "release", id: each }]))),
    Match.when("decide", () => ids((each) => referents.map((referent): CommitmentsInput => ({ action: "decide", id: each, why, referent })))),
    Match.when("defer", () => ids((each) => referents.map((referent): CommitmentsInput => ({ action: "defer", id: each, referent })))),
    Match.when("reopen", () => Option.match(Option.filter(Option.fromNullishOr(snapshot.commitments.get(input.id ?? "")), (each) => each.state !== "open"), { onNone: () => [], onSome: (each) => calls([{ action: "reopen", id: each.id }]) })),
    Match.when("seen", () => calls([{ action: "seen", ids: [...snapshot.commitments.values()].flatMap((each) => Option.toArray(Option.as(each.noticeUntil, each.id))) }])),
    Match.when("word", () => calls([{ action: "word", ...Option.getOrElse(Option.map(Option.fromUndefinedOr(input.run), (run) => ({ run })), () => ({})), word: Option.getOrElse(Option.filter(Option.fromUndefinedOr(input.word), (word) => KEY.test(word)), () => "go") }])),
    Match.when("route", () => [...snapshot.handBacks.values()].flatMap((each) => calls(Arr.filter([{ action: "route", hand_back: each.id, as: input.as ?? "routed" }], () => each.routing === "unrouted")))),
    Match.when("landed", () => ids((each) => Option.toArray(Option.map(Option.fromUndefinedOr(input.head), (head): CommitmentsInput => ({ action: "landed", id: each, head }))))),
    // A declaration's document and heading are the caller's to name: the help never picks them (its shape says what they are).
    Match.when("invariant", () => []),
    Match.orElse(() => calls([input])),
  )
}

/** A first step that unblocks a call, and the words that say why it comes first. */
interface Unblock {
  readonly step: CommitmentsInput
  readonly words: string
}

/** The single calls after which a refused `input` on an open commitment can pass: an unowned one's landed is owned as the root's first. The help runs each, then the call. */
const unblocksOf = (input: CommitmentsInput, help: Help): ReadonlyArray<Unblock> =>
  Option.match(openId(help.snapshot, Option.fromUndefinedOr(input.id)), {
    onNone: () => [],
    onSome: (row) => Arr.filter([{ step: { action: "assign", id: row.id, owner_lane: ROOT } satisfies CommitmentsInput, words: `${row.id} is unowned: own it first (as the root's, or name its lane), then the ${input.action} passes.` }], () => Option.isNone(row.ownerLane) && input.action === "landed"),
  })

/** A referent as a call names it, from the one a row keeps. */
const referentInputOf = (referent: Referent): ReferentInput =>
  Match.value(referent).pipe(
    Match.when({ kind: "receipt" }, (receipt): ReferentInput => ({ kind: "receipt", path: receipt.path })),
    Match.orElse((named): ReferentInput => ({ kind: named.kind, id: named.id })),
  )

/** The words before a shape: what the caller authors first. */
export const AUTHORED = "First, a shape you complete, not a call to paste:"
/** A shape's fields the caller fills: the invariant's id, its document and its heading. */
const INVARIANT_ID = "<invariant id>"
const DOC_HOLE = "<a committed document that states it>"
const ANCHOR_HOLE = "<the anchor of its heading that states it>"

/** A first step the caller authors, the call after it, and the words that say why. */
interface Draft {
  readonly words: string
  readonly first: CommitmentsInput
  readonly then: Option.Option<CommitmentsInput>
}

/**
 * The one refusal whose first step the caller authors: a guarantee that rests on an invariant the record does not hold.
 * A decide of an open commitment with no referent, or one naming an undeclared invariant (a decide's or a defer's),
 * shows the declaration's shape: its document and heading are the caller's, never picked here. A declaration refused
 * for its document's heading or a missing field shows its own shape, the nearest heading named only as an example.
 */
const draftOf = (input: CommitmentsInput, snapshot: Snapshot, checkout: string) =>
  Effect.gen(function* () {
    const row = openId(snapshot, Option.fromUndefinedOr(input.id))
    const words = "a guarantee rests on an invariant declared first at a real heading of a committed document that states it. The declaration below is a shape: fill its <...> fields with your invariant, document and heading; it is not a call to paste."
    const undeclared = Option.filter(
      Option.flatMap(Option.fromUndefinedOr(input.referent), (referent) => Option.map(Option.liftPredicate(referent, (each): each is Extract<ReferentInput, { readonly id: string }> => "id" in each && each.kind === "invariant"), (each) => each.id)),
      (id) => !snapshot.invariants.has(id),
    )
    const plain = Option.isSome(row)
    const guarantees = Predicate.isUndefined(input.reason_class) || input.reason_class === "guarantee"
    if (plain && (input.action === "decide" || input.action === "defer") && Option.isSome(undeclared))
      return Option.some<Draft>({ words, first: { action: "invariant", id: undeclared.value, doc_path: DOC_HOLE, anchor: ANCHOR_HOLE }, then: Option.some(Match.value(input.action).pipe(Match.when("decide", () => ({ ...input, why: decidedWhyOf(input) })), Match.orElse(() => input))) })
    if (plain && input.action === "decide" && Predicate.isUndefined(input.referent) && guarantees)
      return Option.some<Draft>({
        words,
        first: { action: "invariant", id: INVARIANT_ID, doc_path: DOC_HOLE, anchor: ANCHOR_HOLE },
        then: Option.some({ action: "decide", id: Option.getOrElse(Option.map(row, (each) => each.id), () => ""), why: decidedWhyOf(input), referent: { kind: "invariant", id: INVARIANT_ID } }),
      })
    if (input.action !== "invariant" || (Predicate.isNotUndefined(input.id) && snapshot.invariants.has(input.id))) return Option.none<Draft>()
    const doc = Option.fromUndefinedOr(input.doc_path)
    const evidence = yield* Evidence
    const anchors = yield* Option.match(doc, { onNone: () => Effect.succeed(Option.none<ReadonlyArray<string>>()), onSome: (path) => Effect.option(Effect.map(evidence.document(checkout, path), (seen) => seen.anchors)) })
    if (Option.isSome(doc) && Option.isNone(anchors)) return Option.none<Draft>()
    const nearest = Option.flatMap(anchors, (each) => nearestOf(each, input.anchor ?? input.id ?? ""))
    return Option.some<Draft>({
      words: "an invariant is declared at a real heading of a committed document that states it. The declaration below is a shape: fill its <...> fields; it is not a call to paste.",
      first: {
        action: "invariant",
        id: Option.getOrElse(Option.filter(Option.fromUndefinedOr(input.id), (id) => KEY.test(id)), () => INVARIANT_ID),
        doc_path: Option.getOrElse(doc, () => DOC_HOLE),
        anchor: Option.getOrElse(Option.map(nearest, (near) => `<the anchor of its heading that states it, as ${near}>`), () => ANCHOR_HOLE),
      },
      then: Option.none(),
    })
  })

/** A decide's why as the caller gave it, else "decided": the shape's call spells it out. */
/** A decide's why: the call's when it says enough (`whyRefusal`), else words that say it closes on the evidence it names. */
const decidedWhyOf = (input: CommitmentsInput): string => Option.getOrElse(Option.filter(Option.fromUndefinedOr(input.why), (why) => Option.isNone(whyRefusal(why))), () => "closed on the evidence named")

/** The heading of `anchors` nearest `wanted`: the first sharing most of its words, else the first. */
const nearestOf = (anchors: ReadonlyArray<string>, wanted: string): Option.Option<string> => {
  const words = new Set(wanted.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word !== ""))
  const shared = (anchor: string) => anchor.split("-").filter((word) => words.has(word)).length
  return Arr.reduce(anchors, Option.none<string>(), (best, anchor) => Option.some(Option.getOrElse(Option.filter(best, (held) => shared(held) >= shared(anchor)), () => anchor)))
}

/** The words of a refusal nothing makes pass: an id that names no open commitment, a call that names none, or the reason above, which no single call changes. */
const unpassableOf = (input: CommitmentsInput, snapshot: Snapshot): string =>
  Match.value(input).pipe(
    Match.when(
      (each) => Predicate.isUndefined(each.id) && Arr.contains<string>(REQUIRED[each.action], "id"),
      () => `the call names no commitment, and no commitment the record holds takes this ${input.action}.`,
    ),
    Match.when(
      (each) => Arr.contains<string>(FIELDS[each.action], "id") && each.action !== "history" && each.action !== "invariant" && each.action !== "reopen" && Predicate.isNotUndefined(each.id) && Option.isNone(openId(snapshot, Option.some(each.id))),
      (each) => `no open commitment has the id ${each.id ?? ""} (it is closed, or the record never held it), and a ${input.action} acts on an open one.`,
    ),
    Match.orElse(() => `as the record stands, and after any one call that adds to it (an owner, a declared invariant), this ${input.action} is refused for the reason above.`),
  )

/** The field a refusal is about, read from its words: the first rule whose words match. */
const FIELD_OF: ReadonlyArray<readonly [RegExp, (action: Action) => string]> = [
  [/needs (\w+)\./, () => ""],
  [/is not a heading's anchor/, () => "anchor"],
  [/register/, () => "from"],
  [/each (?:claimed )?id must be/, () => "ids"],
  [/source_ref|names no user turn/, () => "ref"],
  [/the receipt/, () => "referent.path"],
  [/why says in at least/, () => "why"],
  [/his latest answer about/, () => "id"],
  [/is not on the default branch|is not a unit of run|cannot rest on itself/, () => "referent.id"],
  [/a measurement orders work|a dependency is work still owed|a guarantee is a close's reason|is a close's evidence|reason_class/, () => "reason_class"],
  [/takes a referent of kind|referent is not available yet|canonical referent/, () => "referent.kind"],
  [/owner question|owner-question|invariant .* is not declared|is no commitment|wait on itself|dependency/, () => "referent.id"],
  [/is unowned;/, () => "id"],
  [/the owner\b|owner_lane/, () => "owner_lane"],
  [/the session\b/, () => "owner_session"],
  [/is not an open commitment|is not an owned open commitment|is not a decided commitment|is unowned|the id\b|is taken/, (action) => Match.value(action).pipe(Match.when("add", () => "parts[].id"), Match.orElse(() => "id"))],
  [/review_by|ISO time/, () => "review_by"],
  [/wait/, () => "after"],
  [/commit \(7 to 40|head/, () => "head"],
  [/the word/, () => "word"],
  [/hand-back/, () => "hand_back"],
  [/document/, () => "doc_path"],
  [/anchor/, () => "anchor"],
  [/quote/, () => "quote"],
  [/part/, () => "parts"],
]

/** The field a refusal of `action` names, or why it names none: who calls, not what. */
export const fieldOfRefusal = (action: Action, why: string): string =>
  Option.getOrElse(
    Arr.findFirst(FIELD_OF, ([words]) => words.test(why)).pipe(
      Option.map(([words, field]) => Option.getOrElse(Option.flatMap(Option.fromNullishOr(words.exec(why)), (found) => Arr.get(found, 1)), () => field(action))),
    ),
    () => "none (who calls, not a field)",
  )

/**
 * A record that decides as the real one does, over the snapshot `kept` holds, and keeps its runs there only: where a
 * refusal's help tries a call. A call's runs build on each other (a landed's hand-back, then its route), as on the real one.
 */
const dryRecord = (kept: Ref.Ref<Snapshot>): CommitmentRecord["Service"] =>
  CommitmentRecord.of({
    run: (command, context) =>
      Effect.flatMap(Ref.get(kept), (snapshot) =>
        Result.match(decideCommand(snapshot, command, contextForFiling(context, command, (text) => (Hash.string(text) >>> 0).toString(16).padStart(64, "0"))), {
          onFailure: Effect.fail,
          onSuccess: (events) => Effect.as(Ref.set(kept, fold(snapshot, events)), { events, snapshot: fold(snapshot, events) }),
        }),
      ),
    replayed: () => Effect.succeed(false),
    read: Ref.get(kept),
    history: () => Effect.succeed([]),
    events: Effect.succeed([]),
  })

/**
 * A refusal of `input` with the field it is about and what to call, pasted back as it stands. In order:
 * - a call that passes now and does what `input` meant (its action, on its commitment): the first call built from
 *   what the record holds that the record, as it stands, takes;
 * - a first step after which the call passes, and that call spelled out in full (`input` itself when it passes then):
 *   own an unowned one, declare the invariant a decide rests on, or, for a call that names no commitment, list them
 *   and call it with one's id;
 * - else the words that nothing makes this call pass, and why, with the read that shows what the record holds.
 */
const helped = (input: CommitmentsInput, why: Printable, actor: Actor, now: number, reads: Reads) =>
  Effect.gen(function* () {
    const asked: CommitmentsInput = Option.match(Option.fromUndefinedOr(input.id), { onNone: () => input, onSome: (id) => ({ ...input, id: id.trim() }) })
    const end = Option.getOrElse(Option.as(Option.liftPredicate(why, (text) => !/[.!?]$/.test(text)), "."), () => "")
    const head = printed`${why}${printable(end)} Field: ${printable(fieldOfRefusal(input.action, why))}.`
    // An invalid commitment id slug cannot match any row or pass under same-intent help: answer immediately with zero store/RPC reads.
    if (Predicate.isNotUndefined(asked.id) && Arr.contains<string>(FIELDS[asked.action], "id") && asked.action !== "invariant" && Option.isSome(idRefusal(asked.id))) {
      return printed`${head} ${printable(NO_CALL)} ${printable(unpassableOf(asked, EMPTY))} What it holds: ${printable(stepText({ tool: COMMITMENTS, input: { action: "list" } }))}`
    }
    const snapshot = yield* Effect.orElseSucceed((yield* CommitmentRecord).read, () => EMPTY)
    const answered = yield* Option.match(Option.fromUndefinedOr(reads.answered), { onNone: () => Effect.succeed<ReadonlyArray<AnsweredSeen>>([]), onSome: (read) => read })
    const help: Help = { snapshot, answered: answered.filter((each) => each.at <= now), session: actor.id }
    /** The snapshot `call` leaves on `at`, none when it is refused. */
    const after = (at: Snapshot, call: CommitmentsInput) =>
      Effect.gen(function* () {
        const kept = yield* Ref.make(at)
        const exit = yield* Effect.exit(Effect.provideService(answerCore(call, actor, now, reads), CommitmentRecord, dryRecord(kept)))
        return Option.as(Option.liftPredicate(exit, Exit.isSuccess), yield* Ref.get(kept))
      })
    /** The first of `calls` that `at` takes. */
    const firstOf = (at: Snapshot, calls: ReadonlyArray<CommitmentsInput>) => firstSome(Arr.take(calls, 24), (call) => Effect.map(after(at, call), (made) => Option.as(made, call)))
    const twoStep = (words: string, first: CommitmentsInput, then: CommitmentsInput) =>
      printed`${head} ${printable(FIRST_STEP)} ${printable(words)} First: ${printable(stepText({ tool: COMMITMENTS, input: first }))} ${printable(THEN)} ${printable(stepText({ tool: COMMITMENTS, input: then }))}`
    /** `named` after one of its first steps, as the first of `calls(named, after it)` that passes then. */
    const through = (named: CommitmentsInput, calls: (at: Help) => ReadonlyArray<CommitmentsInput>, words: (unblock: Unblock) => string) =>
      firstSome(unblocksOf(named, help), (unblock) =>
        Effect.flatMap(
          after(snapshot, unblock.step),
          Option.match({
            onNone: () => Effect.succeed(Option.none<Printable>()),
            onSome: (made) => Effect.map(firstOf(made, calls({ ...help, snapshot: made })), Option.map((then) => twoStep(words(unblock), unblock.step, then))),
          }),
        ),
      )
    // A call that names no commitment: the first row it passes on, listed first, or after that row's first step.
    const unnamed = Arr.filter([...open(snapshot), ...[...snapshot.commitments.values()].filter((row) => row.state !== "open")], () => Predicate.isUndefined(asked.id) && Arr.contains<string>(REQUIRED[asked.action], "id") && asked.action !== "invariant")
    const listedFirst = firstSome(Arr.take(unnamed, 12), (row) => Effect.map(firstOf(snapshot, candidatesOf({ ...asked, id: row.id }, help)), Option.map((then) => twoStep(UNNAMED, { action: "list" }, then))))
    const steppedFirst = firstSome(Arr.take(unnamed.filter((row) => row.state === "open"), 12), (row) =>
      through({ ...asked, id: row.id }, (at) => candidatesOf({ ...asked, id: row.id }, at), (unblock) => `the call names no commitment; called on ${row.id} (list them to choose another): ${unblock.words}`),
    )
    const ways: ReadonlyArray<Effect.Effect<Option.Option<Printable>, never, Evidence>> = [
      Effect.map(firstOf(snapshot, candidatesOf(asked, help)), Option.map((call) => printed`${head} A call that passes: ${printable(stepText({ tool: COMMITMENTS, input: call }))}`)),
      through(asked, (at) => [input, ...candidatesOf(asked, at)], (unblock) => unblock.words),
      Effect.map(
        draftOf(asked, snapshot, reads.checkout),
        Option.map((draft) =>
          joined(
            [
              printed`${head} ${printable(FIRST_STEP)} ${printable(draft.words)} ${printable(AUTHORED)} ${printable(stepText({ tool: COMMITMENTS, input: draft.first }))}`,
              ...Option.toArray(Option.map(draft.then, (then) => printed` ${printable(THEN)} ${printable(stepText({ tool: COMMITMENTS, input: then }))}`)),
            ],
            printable(""),
          ),
        ),
      ),
      listedFirst,
      steppedFirst,
    ]
    return Option.getOrElse(yield* firstSome(ways, (way) => way), () => printed`${head} ${printable(NO_CALL)} ${printable(unpassableOf(asked, snapshot))} What it holds: ${printable(stepText({ tool: COMMITMENTS, input: { action: "list" } }))}`)
  })

/** The first of `items` whose `f` is some, tried in order: the rest are not tried. */
const firstSome = <A, B, E, R>(items: Iterable<A>, f: (item: A) => Effect.Effect<Option.Option<B>, E, R>): Effect.Effect<Option.Option<B>, E, R> =>
  Effect.gen(function* () {
    for (const item of items) {
      const found = yield* f(item)
      if (Option.isSome(found)) return found
    }
    return Option.none<B>()
  })

/** The words of a call that names no commitment, listed first and then called on one. */
const UNNAMED = "the call names no commitment: list them first, then call it with the id of the one you mean, as here."

/**
 * A `commitments` call by `actor`: its answer, or why it is refused. The handler both the plugin's tool and the CLI
 * run, so a host with no plugin gets the same refusals.
 */
export const answerOf = (input: CommitmentsInput, actor: Actor, now: number, reads: Reads) =>
  Effect.catch(answerCore(input, actor, now, reads), (why) => Effect.flatMap(helped(input, why, actor, now, reads), Effect.fail))

/** A call's answer or its bare refusal, before any help: what the help tries its candidate calls with. */
const answerCore = (input: CommitmentsInput, actor: Actor, now: number, reads: Reads) =>
  Effect.gen(function* () {
    const unused = unusedOf(input)
    const derived = derivedOf(usedOf(input, unused), actor, reads.checkout)
    const sourced = yield* sourcedOf(derived.input, reads)
    const refused = inputRefusal(sourced.input)
    if (Option.isSome(refused)) return yield* Effect.fail(printable(refused.value))
    const answer = yield* answerUsed(sourced.input, actor, now, reads)
    const notes = [
      ...Option.toArray(Option.map(sourced.ref, (ref) => printed`No source_ref was given: the session's newest user turn is its source, source_ref ${printable(ref)}.`)),
      ...derived.notes,
      ...Arr.match(unused, { onEmpty: () => [], onNonEmpty: (fields) => [printed`${TOOL}: ignored ${printable(fields.join(", "))}, which ${printable(input.action)} does not take (it takes ${printable(FIELDS[input.action].join(", "))}).`] }),
    ]
    return Arr.match(notes, { onEmpty: () => answer, onNonEmpty: (lines) => joined([answer, ...lines], printable("\n")) })
  })

/** `f` over an optional field's value when the call gave one; an absent one stays absent. */
const given =
  <A>(f: (value: NonNullable<A>) => NonNullable<A>) =>
  (value: A) =>
    Option.getOrUndefined(Option.map(Option.fromNullishOr(value), f))

/**
 * A call with the fields the tool can derive itself filled in, each named in a note, and the forms a caller writes a
 * value in normalised: what a fully spelled call would have said, never a guess. An assign by the root with no owner
 * owns it as the root's (its session the caller's or none); a decide whose referent is an owner question takes that
 * question as his word (ref); an owner given as its workspace's path is that lane's unit; ids are trimmed; a receipt's
 * path is the checkout's (reasons.ts `receiptPathOf`).
 */
export const derivedOf = (input: CommitmentsInput, actor: Actor, checkout: string) => {
  const trim = (id: string) => id.trim()
  const lanes = Struct.evolve(input, {
    id: given<CommitmentsInput["id"]>(trim),
    ids: given<CommitmentsInput["ids"]>((ids) => ids.map(trim)),
    owner_lane: given<CommitmentsInput["owner_lane"]>(laneOf),
    parts: given<CommitmentsInput["parts"]>((parts) => parts.map((part) => Struct.evolve(part, { owner_lane: given<typeof part.owner_lane>(laneOf) }))),
    referent: given<CommitmentsInput["referent"]>((referent) => referentIn(referent, checkout)),
  })
  const ownsItself = lanes.action === "assign" && Predicate.isUndefined(lanes.owner_lane) && actor.role === ROOT && (Predicate.isUndefined(lanes.owner_session) || lanes.owner_session === actor.id)
  const owned = Option.match(Option.liftPredicate(lanes, () => ownsItself), { onNone: () => lanes, onSome: (each) => ({ ...each, owner_lane: ROOT }) })
  const question = Option.filter(
    Option.flatMap(Option.fromUndefinedOr(owned.referent), Option.liftPredicate((referent): referent is Extract<ReferentInput, { readonly id: string }> => "id" in referent && referent.kind === "owner-question")),
    () => owned.action === "decide" && Predicate.isUndefined(owned.ref),
  )
  return {
    input: Option.match(question, { onNone: () => owned, onSome: (referent) => ({ ...owned, ref: referent.id }) }),
    notes: Arr.filter([printed`No owner_lane was given: the root owns it, owner_lane ${printable(ROOT)}.`], () => ownsItself),
  }
}

/**
 * An owner add with no source_ref, where the host reads turns: its source is the session's newest user turn, the turn a
 * quote is read from when no ref is named; else the call as it is, which the missing field refuses as before.
 */
const sourcedOf = (input: CommitmentsInput, reads: Reads): Effect.Effect<{ readonly input: CommitmentsInput; readonly ref: Option.Option<string> }> => {
  const unsourced = { input, ref: Option.none<string>() }
  if (input.action !== "add" || Predicate.isNotUndefined(input.source_ref) || Predicate.isUndefined(input.source_kind) || !OWNER_KINDS.includes(input.source_kind) || Predicate.isUndefined(reads.turn)) return Effect.succeed(unsourced)
  return Effect.map(Effect.orElseSucceed(reads.turn(Option.fromUndefinedOr(input.ref)), () => Option.none<Turn>()), (turn) =>
    Option.match(turn, {
      onNone: () => unsourced,
      onSome: (each) => ({ input: { ...input, source_ref: each.ref }, ref: Option.some(each.ref) }),
    }),
  )
}

/**
 * The reason `id` had when its last decision closed it, from its history: the events before that decision, folded as the
 * record folds them. None when it had none, or no decision is in its history.
 */
const reasonBefore = (id: string, events: ReadonlyArray<StoredEvent>): Option.Option<ReasonData> => {
  const at = Arr.findLastIndex(events, (event) => event.happening._tag === "decided")
  return Option.flatMap(at, (index) => Option.flatMap(Option.fromUndefinedOr(fold(EMPTY, events.slice(0, index)).commitments.get(id)), (row) => row.reason))
}

/**
 * A decide or defer: the receipt a measurement names, the owner question a reason names and the commit a close cites
 * are read here, before the record's transaction; the record checks the rest inside it. A bare question id is the
 * calling session's. A decide says why in a few words and is held by the owner's no, whoever's commitment it is.
 */
const closingOf = (input: CommitmentsInput, action: "decide" | "defer", actor: Actor, now: number, reads: Reads) =>
  Effect.gen(function* () {
    const record = yield* CommitmentRecord
    const id = input.id ?? ""
    const badId = idRefusal(id)
    if (Option.isSome(badId)) return yield* Effect.fail(printed`${TOOL}: ${printable(badId.value)}`)
    const reason = yield* Result.match(reasonOfInput(COMMITMENTS, action, input, Option.some(actor.id)), { onFailure: (why) => Effect.fail(printable(why)), onSuccess: (each) => Effect.succeed(each) })
    if (action === "decide") yield* Option.match(whyRefusal(input.why ?? ""), { onNone: () => Effect.void, onSome: Effect.fail })
    const reviewBy = yield* Match.value(action).pipe(
      Match.when("defer", () => Effect.fromResult(Result.mapError(msIn("the review_by", Option.fromUndefinedOr(input.review_by)), printable))),
      Match.orElse(() => Effect.succeed(Option.none<number>())),
    )
    const asked = Option.map(yield* askedOf(reason, reads), keptOf)
    const command: Command = yield* Match.value(action).pipe(
      Match.when("decide", () =>
        Effect.gen(function* () {
          // A decide reads its receipt only as a guarantee's evidence: a measurement never closes, and the record says so.
          const seen = yield* Match.value(reason.reasonClass).pipe(
            Match.when("guarantee", () => observedReason(COMMITMENTS, reason, reads.checkout)),
            Match.orElse(() => Effect.succeed<Observed>({ reason: dataOf(reason), observed: Option.none() })),
          )
          // The owner's no holds it, whoever's it is; else the root closes it on its why and evidence, his included.
          yield* ownerNoOf(id, reads, now)
          const landed = yield* landedCommitOf(reason, reads)
          return Command.cases.decide.make({ id, why: input.why ?? "", reason: seen.reason, asked, observed: seen.observed, landed })
        }),
      ),
      Match.orElse(() =>
        Effect.map(observedReason(COMMITMENTS, reason, reads.checkout), (seen) =>
          Command.cases.defer.make({ id, reason: seen.reason, observed: seen.observed, asked, reviewBy }),
        ),
      ),
    )
    const done = yield* record.run(command, { actor, now })
    return doneAnswer(command, done.events, done.snapshot)
  })

/** A reopen: the commitment back as its last decision found it (`reasonBefore`), its history kept. */
const reopenOf = (id: string, actor: Actor, now: number) =>
  Effect.gen(function* () {
    const record = yield* CommitmentRecord
    const badId = idRefusal(id)
    if (Option.isSome(badId)) return yield* Effect.fail(printed`${TOOL}: ${printable(badId.value)}`)
    const command = Command.cases.reopen.make({ id, restored: Option.some({ reason: reasonBefore(id, yield* record.history("commitment", id)) }) })
    const done = yield* record.run(command, { actor, now })
    return doneAnswer(command, done.events, done.snapshot)
  })

/** An assign that names no waits keeps the ones its commitment has: only an `after` it names replaces them. Any other call as it is. */
const waitsKept = (input: CommitmentsInput) =>
  Effect.gen(function* () {
    if (input.action !== "assign" || Predicate.isNotUndefined(input.after)) return input
    const id = input.id ?? ""
    if (Option.isSome(idRefusal(id))) return input
    const record = yield* CommitmentRecord
    const row = yield* Option.match(Option.fromUndefinedOr(record.get), {
      onNone: () => Effect.map(record.read, (snapshot) => Option.fromUndefinedOr(snapshot.commitments.get(id))),
      onSome: (get) => get(id),
    })
    return Option.match(row, { onNone: () => input, onSome: (each): CommitmentsInput => ({ ...input, after: each.after.map((wait) => ({ kind: wait.kind, ref: wait.ref })) }) })
  })

/** An invariant's declaration: its document and heading as git holds them at HEAD, read through the evidence reader. */
const invariantOf = (input: CommitmentsInput, actor: Actor, now: number, reads: Reads) =>
  Effect.gen(function* () {
    const record = yield* CommitmentRecord
    const id = input.id ?? ""
    if (actor.role !== ROOT) return yield* Effect.fail(printed`${TOOL}: only the root declares an invariant`)
    const badId = idRefusal(id)
    if (Option.isSome(badId)) return yield* Effect.fail(printed`${TOOL}: ${printable(badId.value)}`)
    const evidence = yield* Evidence
    const read = yield* Effect.mapError(evidence.document(reads.checkout, input.doc_path ?? ""), (refused: EvidenceRefused) => printed`${TOOL}: ${refused.reason}`)
    const anchor = input.anchor ?? ""
    if (!read.anchors.includes(anchor))
      return yield* Effect.fail(
        printed`${TOOL}: ${printable(anchor)} is not a heading's anchor in ${printable(read.path)} at HEAD; its headings: ${printable(Arr.match(Arr.take(read.anchors, 12), { onEmpty: () => "none", onNonEmpty: (each) => each.join(", ") }))}${printable(Match.value(read.anchors.length > 12).pipe(Match.when(true, () => ` (and ${read.anchors.length - 12} more)`), Match.orElse(() => "")))}`,
      )
    const observed: DocumentSeen = { path: read.path, blob: read.blob, commit: read.commit }
    const command = Command.cases.invariant.make({ id, anchor, observed })
    const done = yield* record.run(command, { actor, now })
    return doneAnswer(command, done.events, done.snapshot)
  })

/** A call whose fields fit its action. */
const answerUsed = (input: CommitmentsInput, actor: Actor, now: number, reads: Reads) =>
  Effect.gen(function* () {
    const record = yield* CommitmentRecord
    const action = input.action
    if (action === "list") {
      const snapshot = yield* record.read
      return listAnswer(input, snapshot, yield* reads.facts(snapshot))
    }
    const id = input.id ?? ""
    if (action === "history") return historyAnswer(id, yield* record.history("commitment", id))
    if (action === "landed") return yield* landedOf(input, actor, now, reads)
    if (action === "import") {
      if (actor.role !== ROOT) return yield* Effect.fail(printed`${TOOL}: only the root imports a register`)
      const run = input.run ?? DEFAULT_RUN
      const map = input.map ?? "ergo-register"
      const mapped = yield* Effect.mapError(reads.register(input.from ?? "", run, now), (why) => printed`${TOOL}: ${why}`)
      // The import's rows are the register's, so its events are the import's (actor `ergo-register`), on the root's call.
      const done = yield* record.run(mapped.command, { actor: { id: map, role: "import" }, now })
      return printed`${TOOL}: imported ${count(imported(done.events))} rows into ${printable(run)}; the rest were held already. Counts out from in: ${printable(mapped.counts)}.`
    }
    if (action === "defer" || action === "decide") return yield* closingOf(input, action, actor, now, reads)
    if (action === "seen") return yield* seenOf(actor, now, input.ids ?? [])
    if (action === "invariant") return yield* invariantOf(input, actor, now, reads)
    if (action === "reopen") return yield* reopenOf(id, actor, now)
    const made = yield* Result.match(commandOf(yield* waitsKept(input), action), { onFailure: (why) => Effect.fail(printable(why)), onSuccess: (each) => Effect.succeed(each) })
    const command: Command = yield* Option.match(Option.zipWith(Option.liftPredicate(made, isOwnerAdd), Option.fromUndefinedOr(reads.turn), (add, read) => ({ add, read })), {
      onNone: () => Effect.succeed(made),
      onSome: ({ add, read }) => Effect.map(wordsOf(input, add, actor, reads, read), (words) => withWords(add, Option.some(words))),
    })
    const done = yield* record.run(command, { actor, now })
    return doneAnswer(command, done.events, done.snapshot)
  }).pipe(Effect.mapError(displayFailure))

/** A `follow_up` call: one unowned follow-up commitment, by the calling session. */
export const followUpOf = (input: FollowUpInput, actor: Actor, callID: string, now: number, checkout: string) =>
  Effect.gen(function* () {
    const record = yield* CommitmentRecord
    if (Predicate.isNotUndefined(input.key) && !KEY.test(input.key)) return yield* Effect.fail(printed`${FOLLOW}: the key is not a slug (letters, digits, ., _ and -, at most 80); the value is not repeated`)
    const badId = idRefusal(input.id)
    if (Option.isSome(badId)) return yield* Effect.fail(printed`${FOLLOW}: ${printable(badId.value)}`)
    const badTitle = lineRefusal("the title", input.title)
    if (Option.isSome(badTitle)) return yield* Effect.fail(printed`${FOLLOW}: ${printable(badTitle.value)}`)
    const badRun = tokenRefusal("the run", input.run ?? DEFAULT_RUN)
    if (Option.isSome(badRun)) return yield* Effect.fail(printed`${FOLLOW}: ${printable(badRun.value)}`)
    const reason = yield* Result.match(reasonOfInput(FOLLOW_UP, "defer", input), { onFailure: (why) => Effect.fail(printable(why)), onSuccess: (each) => Effect.succeed(each) })
    const context = { actor, now }
    const command = followUpCommandOf(input, actor.id, callID, { reason: dataOf(reason), observed: Option.none() })
    const retry = printed`${FOLLOW}: ${printable(input.id)} is filed already by this key; nothing filed again.`
    if (yield* record.replayed(command, context)) return retry
    const seen = yield* observedReason(FOLLOW_UP, reason, checkout)
    const done = yield* record.run({ ...command, observed: seen.observed }, context)
    if (done.events.length === 0) return retry
    return printed`${FOLLOW}: filed ${printable(input.id)}, unowned, waiting on ${lineOf(seen.reason)}; the root owns or decides it.`
  }).pipe(Effect.mapError(displayFailure))

/** A lane's answer with `line` before its implementor's start, whose call and lane stay its last lines. */
export const beforeStart = (answer: string, line: Printable): string => {
  const lines = answer.split("\n")
  const at = Option.getOrElse(Arr.findFirstIndex(lines, (each) => each.startsWith("Start its implementor")), () => Math.max(0, lines.length - 1))
  return [...lines.slice(0, at), line, ...lines.slice(at)].join("\n")
}

/** The lane hook's line: the unit's commitment and every open commitment of the unit as its owner. */
export const laneLine = (unit: string, open: ReadonlyArray<string>): Printable =>
  printed`Commitments of ${printable(unit)}: ${namesOf(open)}. A land of its lane (orchestrate land, the work tool's) claims the head it merges; ${TOOL}({ action: "list", owner: ${printableJson(unit)} }) lists them.`
