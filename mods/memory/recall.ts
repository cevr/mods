// Recall: an agent reads its own and its family's past turns verbatim, through the fork's session search and read
// tools (the `sqlite_fts` flag), renamed sessions_search and sessions_read and narrowed here. Three rules, all pure:
//
// - Who may read what (`access`): a root reads itself, its descendants and any session of its project, and every
//   project's only when it asks (`in: "all"`); a subagent (any session with a parent) reads itself and its
//   descendants only. Anything else is refused with words that send it to its orchestrator, who may read it.
// - What a read shows (`shapeRead`, `shapeSearch`): every turn and snippet names its reference,
//   `<host>:ses_…/msg_…`; a tool's full input and output only inside the caller's own family (`fullFor`); another
//   session's system messages never; an auth or pool tool's call, and a call or shell turn that reads a .env file or
//   an auth store, shows its name and never its output; every string passes the known secret shapes
//   (@dotfiles/decider/redact), and a run of a cut secret beside an ellipsis goes too. A search hit is that same
//   read of its turn (`hitSnippet`): its snippet is made from what the read shows, and a hit that matches only
//   withheld or summarised text is dropped, so a search never shows, nor finds by, what a read withholds.
// - What the fork's search index holds (`searchable`), on a fork that asks its plugins: each text in the
//   class of the reads that show it, by the same functions a read masks with. A search names the classes its caller
//   reads (`narrowingOf`), so it can match, rank or page by nothing else, and a hit needs no second look.
// - How much: an answer is at most CAP_BYTES of JSON; a read over it drops the turns farthest from its anchor and
//   says where to read on (`older`, `newer`), a search drops its last results, and a string still too long is cut.
//
// The fork owns the index and what it holds (titles, user and assistant text and compaction summaries today; tool
// calls may join): a fork that asks no plugin may index any part. No SQL reaches the session store from here.
import { Array as Arr, Boolean as Bool, Data, Hash, Match, Option, Predicate, Result, Schema, String as Str } from "effect"
import { CONFIG, KNOWN, REDACTED, redact, RUN_MIN, TOKEN_RUN } from "@dotfiles/decider/redact"
import { toolInput } from "@dotfiles/decider/tool-input"
import { type MessageView, rangeOf } from "./note.ts"
import * as Pages from "./recall-pages.ts"

export const SESSIONS_SEARCH = "sessions_search"
export const SESSIONS_READ = "sessions_read"

/** The most bytes of JSON one answer carries. */
export const CAP_BYTES = 32 * 1024

/** The shortest a string is cut to while an answer is over the cap. */
const MIN_CUT = 64

// ---------------------------------------------------------------------------------------------------------------
// Who may read what

/** A session as the scope rule reads it. */
export interface SessionNode {
  readonly id: string
  readonly parentID: Option.Option<string>
  readonly projectID: string
}

/** The scope rule's answer for one target: read, as family or not, or refused with the words the caller reads. */
export type Grant = Data.TaggedEnum<{
  Granted: { readonly family: boolean }
  Refused: { readonly reason: string }
}>
export const Grant = Data.taggedEnum<Grant>()

/** Whether a session has a parent: a subagent. */
export const isChild = (node: SessionNode): boolean => Option.isSome(node.parentID)

/** The words a subagent reads when it asks for a session outside its own subtree. */
export const outsideSubtree = (target: string): string =>
  `${target} is outside your own session and its subagents, the only sessions a subagent may read. Give its id or reference to your orchestrator (ask_orchestrator, or your hand-back) and ask it for the excerpt you need.`

/** The words a root reads when it asks for a session of another project without asking for all. */
export const otherProject = (target: string): string =>
  `${target} is in another project. Pass in: "all" (sessions_search) or all: true (sessions_read) to read sessions of every project.`

/**
 * Whether `caller` may read the first session of `chain` (the target, then its ancestors up to its root, as far
 * as they read). Family: the caller is the target or one of its ancestors.
 */
export const access = (caller: SessionNode, chain: ReadonlyArray<SessionNode>, all: boolean): Grant =>
  Option.match(Arr.head(chain), {
    onNone: () => Grant.Refused({ reason: "That session could not be read." }),
    onSome: (target) => {
      if (chain.some((node) => node.id === caller.id)) return Grant.Granted({ family: true })
      if (isChild(caller)) return Grant.Refused({ reason: outsideSubtree(target.id) })
      if (all || target.projectID === caller.projectID) return Grant.Granted({ family: false })
      return Grant.Refused({ reason: otherProject(target.id) })
    },
  })

/** Whether a grant lets the caller read. */
export const granted = (grant: Grant): boolean => Grant.$is("Granted")(grant)

/** Whether a read shows full tool input and output: asked for, and the target in the caller's own family. */
export const fullFor = (grant: Grant, asked: boolean): boolean => asked && Grant.$is("Granted")(grant) && grant.family

// ---------------------------------------------------------------------------------------------------------------
// The tools' inputs

const Within = Schema.String.annotate({
  description:
    'Which sessions: "self" (your own), "family" (yours and your subagents\'), "project" (this project\'s, a root only), "all" (every project\'s, a root only), or one session id. Default "self" for a subagent, "project" for a root.',
})

export const SearchInput = toolInput(
  Schema.Struct({
    query: Schema.optional(Schema.String).annotate({
      description: 'Distinctive words, names, numbers or a "quoted phrase". Omit to list sessions, newest first.',
    }),
    in: Schema.optional(Within),
    directory: Schema.optional(Schema.String).annotate({ description: "Only sessions in this directory or below it." }),
    subagents: Schema.optional(Schema.Boolean).annotate({ description: "Include subagent sessions: default true when searching, false when listing." }),
    limit: Schema.optional(Schema.Int).annotate({ description: "Page size: sessions, default 5 when searching (at most 20) and 20 when listing (at most 100); searching one session (in: its id), its matches, default 3 (at most 20)." }),
    offset: Schema.optional(Schema.Int).annotate({ description: "When listing, skip this many sessions (the answer's next)." }),
    cursor: Schema.optional(Schema.String).annotate({ description: "When searching, go on from the answer's cursor (same query and scope): the next page of matches." }),
  }),
)
export type SearchInput = typeof SearchInput.Type

export const ReadInput = toolInput(
  Schema.Struct({
    ref: Schema.optional(Schema.String).annotate({ description: "A reference from sessions_search or a read, <host>:ses_…/msg_…: reads around that turn." }),
    sessionID: Schema.optional(Schema.String).annotate({ description: "The session to read; default your own." }),
    messageID: Schema.optional(Schema.String).annotate({ description: "Anchor turn, from a search or a cursor (older, newer)." }),
    direction: Schema.optional(Schema.Literals(["around", "before", "after"])).annotate({
      description: 'Relative to the anchor (default "around"). To read on, pass older with "before" or newer with "after".',
    }),
    limit: Schema.optional(Schema.Int).annotate({ description: "Turns: default 7, at most 50." }),
    full: Schema.optional(Schema.Boolean).annotate({ description: "Each tool call's full input and output: your own session and your subagents' only." }),
    all: Schema.optional(Schema.Boolean).annotate({ description: "A root only: read a session of another project." }),
  }),
)
export type ReadInput = typeof ReadInput.Type

/** The sentence in sessions_read's description that tells a session its earlier turns are one call away. */
export const SCENT =
  "Your own earlier turns, those before a compaction included, are one call away: sessions_read() with no arguments reads the turns just before your last checkpoint, verbatim."

export const SEARCH_DESCRIPTION = [
  "Search past sessions' turns, verbatim. With query: the best-matching sessions, each with up to 3 snippets, each naming its turn as <host>:ses_…/msg_…; without: a list of sessions, newest first.",
  'A subagent searches its own session and its subagents\'; a root also its project\'s, and every project\'s with in: "all". Read a hit with sessions_read({ ref }).',
  "Found in every session you may read: titles, what the user and the assistant said, compaction summaries, each tool call's one-line summary, the command of a shell turn. Found only in your own session and its subagents': the start (some thousand characters) of each call's whole input and of what calls and shell turns printed. Never found: what a read withholds (keys and tokens, the output of a command that reads .env, the environment or an auth store).",
].join("\n\n")

export const READ_DESCRIPTION = [
  SCENT,
  "Reads turns of a session verbatim: around a ref or messageID, before or after it, or the newest. Tool calls are one-line summaries unless full. Each turn names its reference; older and newer are the cursors to read on. A subagent reads its own session and its subagents'; a root also its project's.",
].join("\n\n")

/** The one line a session reads after a compaction (memory's status note). */
export const CHECKPOINT_NOTE = `[memory] ${SCENT}`
export const CHECKPOINT_DESCRIPTION = "memory: your turns before the checkpoint"

// ---------------------------------------------------------------------------------------------------------------
// The search plan

/** Which sessions a search covers, as the fork's search takes it, and whether hits outside the family are dropped. */
export type Plan = Data.TaggedEnum<{
  Session: { readonly sessionID: string }
  Project: { readonly familyOnly: boolean }
  All: {}
  Refused: { readonly reason: string }
}>
export const Plan = Data.taggedEnum<Plan>()

const SESSION_ID = /^ses_[A-Za-z0-9]+$/

/** Whether text is a session id (`ses_…`). */
export const isSessionID = (text: string): boolean => SESSION_ID.test(text)

/** What a search with `within` covers for `caller`; a session id is checked against the scope rule by its caller. */
export const searchPlan = (caller: SessionNode, within: Option.Option<string>): Plan =>
  Match.value(Option.getOrElse(within, () => Option.match(caller.parentID, { onNone: () => "project", onSome: () => "self" }))).pipe(
    Match.when("self", () => Plan.Session({ sessionID: caller.id })),
    Match.when("family", () => Plan.Project({ familyOnly: true })),
    Match.when("project", () => Option.match(caller.parentID, { onNone: () => Plan.Project({ familyOnly: false }), onSome: () => Plan.Refused({ reason: outsideSubtree("This project's sessions") }) })),
    Match.when("all", () => Option.match(caller.parentID, { onNone: () => Plan.All(), onSome: () => Plan.Refused({ reason: outsideSubtree("Every project's sessions") }) })),
    Match.orElse((id) =>
      Option.match(Option.liftPredicate(id, (text) => SESSION_ID.test(text)), {
        onNone: () => Plan.Refused({ reason: `in: "${id}" is none of self, family, project, all or a session id (ses_…).` }),
        onSome: (sessionID) => Plan.Session({ sessionID }),
      }),
    ),
  )

/** The fork's search input (core tool/plugin/session-search.ts SearchInput), and what a plugin adds to it. */
export interface ForkSearchInput extends Partial<Narrowing> {
  /** Only this session and those below it; a fork without it searches the scope, and `keeps` narrows its answer. */
  readonly under?: string
  /** The first page's `among`, given back. */
  readonly among?: number
  readonly query?: string
  readonly scope?: "project" | "all"
  readonly sessionID?: string
  readonly directory?: string
  readonly subagents?: boolean
  readonly limit?: number
  readonly offset?: number
}

/**
 * The classes of text a caller's search finds, as the fork's search takes them: `classes` in every session it covers,
 * those of `extra` in the session `under` names and all below it. The scope rule's grant in one value: a read shows `full` text of a session in the caller's own
 * family (`access`, `fullFor`), and one-line text of any other.
 */
export interface Narrowing {
  readonly classes: ReadonlyArray<string>
  readonly extra: ReadonlyArray<{ readonly classes: ReadonlyArray<string>; readonly under: ReadonlyArray<string> }>
}
export const narrowingOf = (caller: string): Narrowing => ({ classes: [SAID], extra: [{ classes: [FULL], under: [caller] }] })

/** Whether a plan keeps only the caller's own family of what the fork answers. */
export const familyOnly = (plan: Plan): boolean => Plan.$is("Project")(plan) && plan.familyOnly

/**
 * The fork's search input for `plan`. A family search asks the fork for the most it gives (20 hits, 100 sessions
 * listed), since what lies outside the family is dropped after; `trim` then keeps the caller's limit.
 */
export const forkSearchInput = (plan: Plan, input: SearchInput, caller: string): ForkSearchInput => {
  const searching = Option.isSome(Option.fromUndefinedOr(input.query))
  const family = familyOnly(plan)
  const common = {
    ...narrowingOf(caller),
    query: input.query,
    directory: input.directory,
    offset: input.offset,
    // A search reaches subagent sessions unless asked not to (a root's own subagents are its family); a list leaves
    // them out unless asked.
    subagents: family || Bool.match(searching, { onTrue: () => input.subagents !== false, onFalse: () => input.subagents === true }),
    limit: Bool.match(family, { onFalse: () => input.limit, onTrue: () => Bool.match(searching, { onTrue: () => 20, onFalse: () => 100 }) }),
  }
  return Plan.$match(plan, {
    Session: ({ sessionID }): ForkSearchInput => ({ ...common, sessionID }),
    Project: (): ForkSearchInput => ({ ...common, scope: "project", ...Bool.match(family, { onTrue: () => ({ under: caller }), onFalse: () => ({}) }) }),
    All: (): ForkSearchInput => ({ ...common, scope: "all" }),
    Refused: (): ForkSearchInput => common,
  })
}

/** Which sessions a search answer keeps: those the caller may read, and of a family search only its family. */
export const keeps = (plan: Plan, grantOf: (sessionID: string) => Option.Option<Grant>) => (sessionID: string): boolean =>
  Option.exists(grantOf(sessionID), (grant) => Bool.match(familyOnly(plan), { onTrue: () => fullFor(grant, true), onFalse: () => granted(grant) }))

/** A family search's answer cut back to the caller's own limit. */
export const trim = (output: SearchOutput, plan: Plan, limit: Option.Option<number>): SearchOutput =>
  Option.match(Option.filter(limit, () => familyOnly(plan)), {
    onNone: () => output,
    onSome: (most) => ({ ...output, results: mapField(output.results, (rows) => rows.slice(0, most)), sessions: mapField(output.sessions, (rows) => rows.slice(0, most)) }),
  })

/** The fork's read input (core tool/plugin/session-search.ts ReadInput). */
export interface ForkReadInput {
  readonly sessionID: string
  readonly messageID?: string
  readonly direction?: Direction
  readonly limit?: number
  readonly full?: boolean
}

/** The session and turn a read asks for, or why it cannot be read. */
export type Target = Data.TaggedEnum<{
  /** `until`: the last turn of a note's range, read from `messageID` on up to it. */
  Target: { readonly sessionID: string; readonly messageID: Option.Option<string>; readonly bare: boolean; readonly until: Option.Option<string> }
  Refused: { readonly reason: string }
}>
export const Target = Data.taggedEnum<Target>()

/** What a read with `input` asks for, by `callerID` on `host`: a ref first, then a session id, then the caller's own. */
export const readTarget = (callerID: string, host: string, input: ReadInput): Target =>
  Option.match(Option.fromUndefinedOr(input.ref), {
    onNone: () =>
      Target.Target({
        sessionID: Option.getOrElse(Option.fromUndefinedOr(input.sessionID), () => callerID),
        messageID: Option.fromUndefinedOr(input.messageID),
        bare: Option.isNone(Option.fromUndefinedOr(input.sessionID)) && Option.isNone(Option.fromUndefinedOr(input.messageID)),
        until: Option.none(),
      }),
    onSome: (text) =>
      Option.match(Option.filter(parseRange(text), () => isRange(text)), {
        onSome: (range) =>
          Bool.match(range.host === host, {
            onFalse: () => Target.Refused({ reason: elsewhere(range.host) }),
            onTrue: () => Target.Target({ sessionID: range.sessionID, messageID: Option.some(range.first), bare: false, until: Option.some(range.last) }),
          }),
        onNone: () => turnTarget(host, text),
      }),
  })

/** What a read of one turn's reference asks for. */
const turnTarget = (host: string, text: string): Target =>
      Option.match(parseRef(text), {
        onNone: () => Target.Refused({ reason: `ref "${text}" is not a reference (<host>:ses_…/msg_…).` }),
        onSome: (ref) =>
          Bool.match(ref.host === host, {
            onFalse: () => Target.Refused({ reason: `${text} is on ${ref.host}; this host is ${host}, and reads across hosts are not offered.` }),
            onTrue: () => Target.Target({ sessionID: ref.sessionID, messageID: ref.messageID, bare: false, until: Option.none() }),
          }),
      })

/** The fork's read input: at `anchor`, before it when it is the caller's checkpoint and no direction was asked. */
export const forkReadInput = (sessionID: string, anchor: Option.Option<string>, checkpoint: boolean, input: ReadInput, full: boolean): ForkReadInput => ({
  sessionID,
  messageID: Option.getOrUndefined(anchor),
  direction: Option.getOrElse(Option.fromUndefinedOr(input.direction), () => Bool.match(checkpoint, { onTrue: (): Direction => "before", onFalse: (): Direction => "around" })),
  limit: input.limit,
  full,
})

/** The most turns one read of a note's range answers; the rest is read on from its newer cursor. */
export const RANGE_TURNS = 50

/** The two fork reads a note's range takes: its first turn alone, then the turns after it. */
export const rangeReadInputs = (sessionID: string, first: string, input: ReadInput, full: boolean): readonly [ForkReadInput, ForkReadInput] => [
  { sessionID, messageID: first, direction: "around", limit: 1, full },
  { sessionID, messageID: first, direction: "after", limit: Math.max(1, Math.min(RANGE_TURNS, Math.floor(Option.getOrElse(Option.fromUndefinedOr(input.limit), () => RANGE_TURNS))) - 1), full },
]

/**
 * A note's range from its two reads: the first turn, then the turns after it up to `until`, which ends it. When `until`
 * is not among them the read stopped short (the limit) and its newer cursor reads on; past the session's end, nothing
 * more is.
 */
export const rangeRead = (head: ForkRead, after: ForkRead, until: string): ForkRead => {
  const alone = head.messages.some((message) => message.messageID === until)
  const end = Arr.findFirstIndex(after.messages, (message) => message.messageID === until)
  const rest = Bool.match(alone, {
    onTrue: (): ReadonlyArray<ForkMessage> => [],
    onFalse: () => Option.match(end, { onNone: () => after.messages, onSome: (at) => after.messages.slice(0, at + 1) }),
  })
  const reached = alone || Option.isSome(end)
  const newer = Option.filter(Option.fromUndefinedOr(after.newer), () => !reached)
  return { session: head.session, messages: [...head.messages, ...rest], ...Option.match(newer, { onNone: () => ({}), onSome: (cursor) => ({ newer: cursor }) }) }
}

/** The note a read answers with: the checkpoint it read before, and full refused outside the family. */
export const readNote = (host: string, sessionID: string, checkpoint: Option.Option<string>, askedFull: boolean, full: boolean): Option.Option<string> =>
  Option.liftPredicate(
    [
      Option.map(checkpoint, (id) => `The turns before your last checkpoint (${refOf(host, sessionID, Option.some(id))}); read on with older and direction "before".`),
      Option.liftPredicate("full shows a tool's input and output only for your own session and its subagents: these calls are summaries.", () => askedFull && !full),
    ]
      .flatMap(Option.toArray)
      .join(" "),
    (text) => text !== "",
  )

// ---------------------------------------------------------------------------------------------------------------
// References

/** A turn's reference: `<host>:ses_…/msg_…`, or a session's, `<host>:ses_…`. */
export const refOf = (host: string, sessionID: string, messageID: Option.Option<string>): string =>
  Option.match(messageID, { onNone: () => `${host}:${sessionID}`, onSome: (message) => `${host}:${sessionID}/${message}` })

const REF = /^([^:/\s]+):(ses_[A-Za-z0-9]+)(?:\/(msg_[A-Za-z0-9]+))?$/

/** A memory note's range: the turns `first` to `last` of a session, `<host>:ses_…/msg_…..msg_…`. */
export const rangeRefOf = (host: string, sessionID: string, first: string, last: string): string => `${host}:${sessionID}/${first}..${last}`

const RANGE = /^([^:/\s]+):(ses_[A-Za-z0-9]+)\/(msg_[A-Za-z0-9]+)(?:\.\.(msg_[A-Za-z0-9]+))?$/

/** A parsed range. */
export interface Range {
  readonly host: string
  readonly sessionID: string
  readonly first: string
  readonly last: string
}

/** A range's parts, from a range or from one turn's reference (a range of that turn); none when the text is neither. */
export const parseRange = (text: string): Option.Option<Range> =>
  Option.map(Option.fromNullishOr(RANGE.exec(text.trim())), (match) => {
    const part = (at: number) => Option.filter(Arr.get(match, at), Predicate.isString)
    const first = Option.getOrElse(part(3), () => "")
    return { host: Option.getOrElse(part(1), () => ""), sessionID: Option.getOrElse(part(2), () => ""), first, last: Option.getOrElse(part(4), () => first) }
  })

/** The range a save in message `caller` of `sessionID` keeps (note.ts `rangeOf`), as sessions_read opens it. */
export const savedRange = (host: string, sessionID: string, messages: ReadonlyArray<MessageView>, caller: string): Option.Option<string> =>
  Option.map(rangeOf(messages, caller), (range) => rangeRefOf(host, sessionID, range.first, range.last))

/** A range a caller names, as a note keeps it (one turn's reference becomes that turn's range); none when it is neither. */
export const namedRange = (text: string): Option.Option<string> => Option.map(parseRange(text), (range) => rangeRefOf(range.host, range.sessionID, range.first, range.last))

/** A note's text as a save keeps it, and the range it names. */
export interface Named {
  readonly text: string
  readonly range: Option.Option<string>
}

/** A note's text with the bracketed references in it taken out, and the first of them as the range it names. */
export const namedIn = (text: string): Named => {
  const found = [...text.matchAll(/\s*\[([^\]\s]+)\]/g)].flatMap((match) =>
    Option.toArray(Option.map(namedRange(match[1] ?? ""), (range) => ({ whole: match[0], range }))),
  )
  return { text: found.reduce((rest, each) => rest.replace(each.whole, ""), text).trim(), range: Option.map(Arr.head(found), (each) => each.range) }
}

/** Whether `text` is a note's range (two turns joined by `..`), not one turn's reference. */
export const isRange = (text: string): boolean => Option.isSome(parseRange(text)) && text.includes("..")

/** What a read of a note's range says when its turns cannot be read here. */
export const GONE = "The turns this note was drawn from are no longer kept"
export const elsewhere = (host: string): string => `The turns this note was drawn from are on another host: ${host}.`

/** A parsed reference. */
export interface Ref {
  readonly host: string
  readonly sessionID: string
  readonly messageID: Option.Option<string>
}

/** A reference's parts; none when the text is not one. */
export const parseRef = (text: string): Option.Option<Ref> =>
  Option.map(Option.fromNullishOr(REF.exec(text.trim())), (match) => ({
    host: Arr.get(match, 1).pipe(Option.getOrElse(() => "")),
    sessionID: Arr.get(match, 2).pipe(Option.getOrElse(() => "")),
    messageID: Option.filter(Arr.get(match, 3), Predicate.isString),
  }))

// ---------------------------------------------------------------------------------------------------------------
// The fork's answers, as the wrapper reads them (any field it does not name is left out of what it returns)

const optionalString = Schema.optional(Schema.String)

export const ForkMatch = Schema.Struct({ messageID: optionalString, type: Schema.String, time: Schema.String, snippet: Schema.String })
export const ForkSummary = Schema.Struct({ sessionID: Schema.String, title: Schema.String, directory: Schema.String, created: Schema.String, updated: Schema.String, parentID: optionalString })
export const ForkResult = Schema.Struct({ ...ForkSummary.fields, matches: Schema.Array(ForkMatch) })
export type ForkResult = typeof ForkResult.Type
/** The index's state, while its build runs or after it failed. */
export const ForkIndex = Schema.Struct({ status: Schema.String, processed: Schema.Number, total: Schema.Number })

/**
 * How the fork matches a query's words. "any": plain words OR'd, or FTS5 syntax (quotes, `*`, AND, OR, NOT).
 * "every": a turn must hold every word; quotes and `*` as before, AND, OR and NOT ordinary words.
 */
export type Matching = "any" | "every"

/** Which plugins' rules decided what the index behind an answer holds, and whether that is still being done (packages/plugin search-index.ts); absent where the host asks no plugin. */
const Decided = Schema.Struct({ rules: Schema.Record(Schema.String, Schema.String), pending: Schema.Boolean })

const searchStatus = {
  decided: Schema.optional(Decided),
  among: Schema.optional(Schema.Number), index: Schema.optional(ForkIndex), partial: Schema.optional(Schema.Boolean), next: Schema.optional(Schema.NullOr(Schema.Number)) }
/** A search's answer: ranked sessions with their matches. */
const ForkHits = Schema.Struct({ ...searchStatus, results: Schema.Array(ForkResult) })
/** A list's answer (no query): sessions, newest first. */
const ForkList = Schema.Struct({ ...searchStatus, sessions: Schema.Array(ForkSummary) })
/** The fork's search answer as the wrapper reads it, whichever fork gave it (`readSearch`). */
export interface ForkSearch extends Schema.Struct.Type<typeof searchStatus> {
  readonly results?: ReadonlyArray<ForkResult>
  readonly sessions?: ReadonlyArray<typeof ForkSummary.Type>
  readonly matching?: Matching
}

/** The host's search answered in a shape this plugin does not read: a failure, never an empty result. */
export class ForkSearchUnread extends Data.TaggedError("ForkSearchUnread")<{ readonly message: string }> {}

/** Whether `query` searches; without one, or with a blank one, the fork lists sessions. */
const searches = (query: Option.Option<string>): boolean => Option.exists(query, (text) => text.trim() !== "")

/** Whether an answer has one `items` field, for a search and a list alike. */
const isUnified = <A>(output: A): output is A & { readonly items: unknown } => Predicate.hasProperty(output, "items")

/**
 * The fork's answer to `query` with its rows under `results` (a search) or `sessions` (a list), each row as the fork
 * gave it. A fork that names both `items` is told by that field; any other answer passes as it is.
 */
export const splitAnswer = <A>(query: Option.Option<string>, output: A) => {
  if (!isUnified(output)) return output
  const { items, ...rest } = output
  return Bool.match(searches(query), { onTrue: () => ({ ...rest, results: items }), onFalse: () => ({ ...rest, sessions: items }) })
}

const decodeHits = Schema.decodeUnknownResult(ForkHits)
const decodeList = Schema.decodeUnknownResult(ForkList)

/**
 * The fork's answer to `query`, in either fork's shape. An answer in no shape known here, or with a field of the
 * wrong type, fails; the failure names the answer's fields and never a value, which may be text a read withholds.
 */
export const readSearch = <A>(query: Option.Option<string>, output: A): Result.Result<ForkSearch, ForkSearchUnread> => {
  const answer = splitAnswer(query, output)
  const read: Result.Result<ForkSearch, unknown> = Bool.match(searches(query), { onTrue: () => decodeHits(answer), onFalse: () => decodeList(answer) })
  const matching: Matching = Bool.match(isUnified(output), { onTrue: () => "every", onFalse: () => "any" })
  return read.pipe(
    Result.map((search) => ({ ...search, matching })),
    Result.mapError(() => new ForkSearchUnread({ message: `The host's search answered in a shape this plugin does not read (its fields: ${fieldsOf(output)}).` })),
  )
}

const fieldsOf = <A>(output: A): string =>
  Option.getOrElse(Option.liftPredicate(Object.keys(Object(output)).slice(0, 8).join(", "), (names) => Predicate.isObject(output) && names !== ""), () => "none")
export const ForkCall = Schema.Struct({ name: Schema.String, status: Schema.String, error: optionalString, input: optionalString, output: optionalString })
export type ForkCall = typeof ForkCall.Type
export const ForkMessage = Schema.Struct({
  messageID: Schema.String,
  type: Schema.String,
  time: Schema.String,
  text: optionalString,
  calls: Schema.optional(Schema.Array(Schema.Union([Schema.String, ForkCall]))),
})
/** A turn as the fork read it; `command` is a shell turn's own command, where its text alone does not tell it (`withCommands`). */
export type ForkMessage = typeof ForkMessage.Type & { readonly command?: string }
export const ForkRead = Schema.Struct({ session: ForkSummary, older: optionalString, newer: optionalString, messages: Schema.Array(ForkMessage) })
export type ForkRead = Omit<typeof ForkRead.Type, "messages"> & { readonly messages: ReadonlyArray<ForkMessage> }

// ---------------------------------------------------------------------------------------------------------------
// What the tools answer

const Summary = Schema.Struct({ ref: Schema.String, ...ForkSummary.fields })
const Hit = Schema.Struct({ ref: Schema.String, ...ForkMatch.fields })
const ResultRow = Schema.Struct({ ...Summary.fields, matches: Schema.Array(Hit) })
export type ResultRow = typeof ResultRow.Type
export const SearchOutput = Schema.Struct({
  note: optionalString,
  next: Schema.optional(Schema.NullOr(Schema.Number)),
  /** A search's place to go on from, while more may match: pass it back as `cursor`. */
  cursor: optionalString,
  results: Schema.optional(Schema.Array(ResultRow)),
  sessions: Schema.optional(Schema.Array(Summary)),
})
export type SearchOutput = typeof SearchOutput.Type
const Turn = Schema.Struct({ ref: Schema.String, ...ForkMessage.fields })
export const ReadOutput = Schema.Struct({ note: optionalString, session: Summary, older: optionalString, newer: optionalString, messages: Schema.Array(Turn) })
export type ReadOutput = typeof ReadOutput.Type
export type Turn = typeof Turn.Type

// ---------------------------------------------------------------------------------------------------------------
// Masking

/** A tool whose call never shows its input or output: an auth, login or pool tool. */
const SECRET_TOOL = /(?:^|[._-])(?:pool|auth|oauth|login|logout|credentials?|keychain)(?:[._-]|$)/i

/** Text that reads or prints a secrets file or an auth store: its call or shell turn shows no output. */
export const SECRET_SOURCE =
  /(?:^|[^\w.])\.env(?:rc)?(?:\.[\w-]+)*(?![\w])|auth\.json|pool-auth|\.netrc|\.npmrc|\.pypirc|\.aws\/credentials|\.docker\/config\.json|\.ssh\/id_|\bopencode2?\s+auth\b|\bgh\s+auth\s+token\b|find-generic-password|\bprintenv\b|^\s*env\s*(?:$|\\*["'`])|\b(?:command|cmd)\\*["']?\s*:\s*\\*["'`]\s*env\s*(?:$|\\*["'`])/im

/** Whether text names a secrets file or an auth store; a line break or tab in it may be as JSON escapes it (`\n`). */
const readsSecret = (text: string): boolean => SECRET_SOURCE.test(text) || SECRET_SOURCE.test(text.replace(/\\[nrt]/g, "\n"))

/** Whether a call's output is withheld, and why. A user's own shell turn is the tool `shell`, its input the whole command. */
export const withheldBy = (name: string, input: string): Option.Option<string> =>
  Option.orElse(
    Option.as(Option.liftPredicate(name, (each) => SECRET_TOOL.test(each)), "an auth or pool tool's call"),
    () => Option.as(Option.liftPredicate(input, readsSecret), "it reads a secrets file or an auth store"),
  )

const withheld = (why: string) => `[withheld: ${why}]`
/** Whether a read shows `text` as the note that stands for a withheld one. */
const isWithheld = (text: string) => /^\[withheld: [^\]]*\]$/.test(text)

/** A run of token characters beside an ellipsis, where the fork cut a text: the head or tail of a secret it split. */
const CUT_RUN = /[A-Za-z0-9_+=-]{6,}(?=…)|(?<=…)[A-Za-z0-9_+=-]{6,}/g

/** A run beside a cut that is not a plain word: kept out, since what remains of a cut secret is not recognisable. */
const cutFragment = (run: string): boolean => !/^(?:[a-z]+|[A-Z]+|[A-Z][a-z]+)$/.test(run)

/** `text` with every known secret shape, and every cut fragment of one, replaced. */
export const mask = (text: string): string =>
  redact(text).replace(CUT_RUN, (run) => Option.getOrElse(Option.as(Option.liftPredicate(run, cutFragment), REDACTED), () => run))

/** `f` of an optional field's value, the field left absent when it is. */
const mapField = <A, B>(value: A, f: (present: NonNullable<A>) => B) => Option.getOrUndefined(Option.map(Option.fromNullishOr(value), f))

/** An optional list, empty when absent. */
const listOf = <A>(items: Option.Option<ReadonlyArray<A>>): ReadonlyArray<A> => Option.getOrElse(items, () => [])

/** A call summary as the fork writes it, `name(input…)` with ` → error` after a failure: its name and input. */
const summaryParts = (summary: string): { readonly name: string; readonly input: string } =>
  Option.match(Option.liftPredicate(summary.indexOf("("), (at) => at > 0), {
    onNone: () => ({ name: summary, input: "" }),
    onSome: (at) => ({ name: summary.slice(0, at), input: summary.slice(at) }),
  })

const maskSummary = (summary: string): string => {
  const parts = summaryParts(summary)
  return Option.match(withheldBy(parts.name, parts.input), {
    onNone: () => mask(summary),
    onSome: (why) => `${parts.name}(${withheld(why)})`,
  })
}

const maskDetail = (call: ForkCall): ForkCall =>
  Option.match(withheldBy(call.name, Option.getOrElse(Option.fromUndefinedOr(call.input), () => "")), {
    onNone: () => ({ name: call.name, status: call.status, error: mapField(call.error, mask), input: mapField(call.input, mask), output: mapField(call.output, mask) }),
    onSome: (why) => ({
      name: call.name,
      status: call.status,
      // A secrets file's path may show; an auth or pool tool's input never does.
      input: Option.getOrElse(Option.map(Option.filter(Option.fromUndefinedOr(call.input), () => !SECRET_TOOL.test(call.name)), mask), () => withheld(why)),
      output: withheld(why),
    }),
  })

const maskCall = (call: string | ForkCall): string | ForkCall => Match.value(call).pipe(Match.when(Predicate.isString, maskSummary), Match.orElse(maskDetail))

/** What the fork writes before a shell turn's command. */
const PROMPT = "$ "

const isShell = (message: { readonly type: string }): boolean => message.type === "shell"

/** Why a shell turn whose command is `command` (as a read gives it, `$ …`) shows its first line alone; none when it shows whole. */
const shellWithheld = (command: string): Option.Option<string> => withheldBy("shell", command.slice(PROMPT.length))

/** What shows of a shell turn's text: all of it, or its first line when part of it is withheld (`why`). */
const shellShown = (text: string, why: Option.Option<string>): string => mask(Bool.match(Option.isSome(why), { onFalse: () => text, onTrue: () => Arr.headNonEmpty(Str.split(text, "\n")) }))

/**
 * A shell turn's text, `$ command` then its output: its first line alone when the command reads a secret. A full read
 * does not say where the command ends, so `command` gives it; without it the whole text is judged as the command.
 */
const maskShell = (text: string, command: Option.Option<string>): string => {
  const why = shellWithheld(Option.getOrElse(command, () => text))
  const shown = shellShown(text, why)
  return Option.match(Option.filter(why, () => text.includes("\n")), { onNone: () => shown, onSome: (each) => `${shown}\n${withheld(each)}` })
}

/**
 * The shell turns of a full read whose text names a secret, in the command or only in what it printed: their command
 * alone, the read of each turn without full, tells which (`withCommands`).
 */
export const unjudged = (read: ForkRead): ReadonlyArray<string> =>
  read.messages.filter((message) => isShell(message) && Option.exists(Option.fromUndefinedOr(message.text), (text) => Option.isSome(shellWithheld(text)))).map((message) => message.messageID)

/** A full read with the command of each turn in `commands` (their reads without full) beside its text. */
export const withCommands = (read: ForkRead, commands: ReadonlyArray<ForkRead>): ForkRead => {
  const byID = new Map(commands.flatMap((each) => each.messages).map((message) => [message.messageID, message.text]))
  const commandOf = (message: ForkMessage) => Option.match(Option.fromUndefinedOr(byID.get(message.messageID)), { onNone: () => ({}), onSome: (command) => ({ command }) })
  return { ...read, messages: read.messages.map((message) => ({ ...message, ...commandOf(message) })) }
}

const maskTurn = (message: ForkMessage, ref: string): Turn => ({
  ref,
  messageID: message.messageID,
  type: message.type,
  time: message.time,
  text: mapField(message.text, (text) => Bool.match(isShell(message), { onFalse: () => mask(text), onTrue: () => maskShell(text, Option.fromUndefinedOr(message.command)) })),
  calls: mapField(message.calls, Arr.map(maskCall)),
})

const maskSummaryRow = (host: string, row: typeof ForkSummary.Type) => ({
  ref: refOf(host, row.sessionID, Option.none()),
  sessionID: row.sessionID,
  title: mask(row.title),
  directory: row.directory,
  created: row.created,
  updated: row.updated,
  parentID: row.parentID,
})

// ---------------------------------------------------------------------------------------------------------------
// The cap

const encodeSearch = Schema.encodeSync(Schema.fromJsonString(SearchOutput))
const encodeRead = Schema.encodeSync(Schema.fromJsonString(ReadOutput))
const encoder = new TextEncoder()

/** A search answer as JSON text. */
export const searchJson = (value: SearchOutput): string => encodeSearch(value)
/** A read answer as JSON text. */
export const readJson = (value: ReadOutput): string => encodeRead(value)

const searchBytes = (value: SearchOutput): number => encoder.encode(encodeSearch(value)).length
const readBytes = (value: ReadOutput): number => encoder.encode(encodeRead(value)).length
const encodeTurn = Schema.encodeSync(Schema.fromJsonString(Turn))

/** Bytes of a read answer as JSON. */
export const bytesOfRead = readBytes
/** Bytes of a search answer as JSON. */
export const bytesOfSearch = searchBytes

const CUT_SUFFIX = " … [cut at the answer cap]"

/** `text` cut to half its length, never under MIN_CUT; the same text when it is that short. */
const halve = (text: string): string =>
  Option.match(Option.liftPredicate(text, (each) => each.length > MIN_CUT + CUT_SUFFIX.length), {
    onNone: () => text,
    onSome: (long) => `${long.slice(0, Math.max(MIN_CUT, Math.floor(long.length / 2)))}${CUT_SUFFIX}`,
  })

/** A turn's strings: its text and each call's summary, input, output and error. */
const stringsOf = (turn: Turn): ReadonlyArray<string> => [
  ...Option.toArray(Option.fromUndefinedOr(turn.text)),
  ...listOf(Option.fromUndefinedOr(turn.calls)).flatMap((call) =>
    Match.value(call).pipe(
      Match.when(Predicate.isString, (summary) => [summary]),
      Match.orElse((detail) => [detail.input, detail.output, detail.error].flatMap((each) => Option.toArray(Option.fromUndefinedOr(each)))),
    ),
  ),
]

/** A turn with its longest string (of `longest` characters) cut in half. */
const cutTurn = (turn: Turn): Turn => {
  const longest = stringsOf(turn).reduce((most, text) => Math.max(most, text.length), 0)
  const cutIf = (text: string) => Bool.match(text.length === longest, { onFalse: () => text, onTrue: () => halve(text) })
  return {
    ...turn,
    text: mapField(turn.text, cutIf),
    calls: mapField(
      turn.calls,
      Arr.map((call) =>
        Match.value(call).pipe(
          Match.when(Predicate.isString, cutIf),
          Match.orElse((detail): ForkCall => ({ ...detail, input: mapField(detail.input, cutIf), output: mapField(detail.output, cutIf), error: mapField(detail.error, cutIf) })),
        ),
      ),
    ),
  }
}

/** The words of last resort: what is left when nothing else fits. */
const OVER_CAP = "The answer was over the cap; read fewer turns (limit) or without full."

const firstID = (turns: ReadonlyArray<Turn>) => Option.getOrUndefined(Option.map(Arr.head(turns), (turn) => turn.messageID))
const lastID = (turns: ReadonlyArray<Turn>) => Option.getOrUndefined(Option.map(Arr.last(turns), (turn) => turn.messageID))

/** One turn fewer, from the side away from the anchor (the newest for "after", else the oldest), its cursor moved. */
const dropFarthest = (read: ReadOutput, direction: Direction): ReadOutput =>
  Bool.match(direction === "after", {
    onTrue: () => {
      const kept = read.messages.slice(0, -1)
      return { ...read, messages: kept, newer: lastID(kept) }
    },
    onFalse: () => {
      const kept = read.messages.slice(1)
      return { ...read, messages: kept, older: firstID(kept) }
    },
  })

export type Direction = "around" | "before" | "after"

/**
 * A read cut to CAP_BYTES: turns dropped from the side away from the anchor, its cursor moved to the last turn kept,
 * then the longest strings cut in half until it fits.
 */
export const capRead = (output: ReadOutput, direction: Direction): ReadOutput => {
  // Each turn's bytes once, and room for the cursors and the note the drop writes: the drop is then one pass.
  const envelope = readBytes({ ...output, messages: [] }) + 400
  const sizes = output.messages.map((turn) => encoder.encode(encodeTurn(turn)).length + 1)
  const nearFirst = Bool.match(direction === "after", { onTrue: () => sizes, onFalse: () => sizes.toReversed() })
  let total = envelope
  const fit = nearFirst.findIndex((size) => {
    total += size
    return total > CAP_BYTES
  })
  const keep = Math.max(1, Bool.match(fit === -1, { onTrue: () => sizes.length, onFalse: () => fit }))
  let current = output
  let dropped = 0
  while (current.messages.length > keep) {
    current = dropFarthest(current, direction)
    dropped++
  }
  for (let round = 0; readBytes(current) > CAP_BYTES && round < 64; round++) current = { ...current, messages: current.messages.map(cutTurn) }
  const cursor = Bool.match(direction === "after", { onFalse: () => "older", onTrue: () => "newer" })
  const noted = Bool.match(dropped === 0, {
    onTrue: () => current,
    onFalse: () => ({ ...current, note: [current.note, `${dropped} turn(s) left out to keep the answer under ${CAP_BYTES / 1024} KiB; read on from ${cursor}.`].filter(Predicate.isString).join(" ") }),
  })
  return Bool.match(readBytes(noted) > CAP_BYTES, {
    onFalse: () => noted,
    onTrue: () => ({ session: noted.session, messages: [], note: OVER_CAP, older: noted.older, newer: noted.newer }),
  })
}

type Result = NonNullable<SearchOutput["results"]>[number]
type Row = NonNullable<SearchOutput["sessions"]>[number]

const halveResult = (result: Result): Result => ({ ...result, title: halve(result.title), matches: result.matches.map((hit) => ({ ...hit, snippet: halve(hit.snippet) })) })
const halveRow = (row: Row): Row => ({ ...row, title: halve(row.title) })

/** A search cut to CAP_BYTES: its last results or sessions dropped, then its titles and snippets cut. */
export const capSearch = (output: SearchOutput, offset: number): SearchOutput => {
  let current = output
  const results = () => listOf(Option.fromUndefinedOr(current.results))
  const sessions = () => listOf(Option.fromUndefinedOr(current.sessions))
  while (searchBytes(current) > CAP_BYTES && results().length > 1) current = { ...current, results: results().slice(0, -1), note: "Fewer results than asked: the answer cap." }
  while (searchBytes(current) > CAP_BYTES && sessions().length > 1) {
    const kept = sessions().slice(0, -1)
    current = { ...current, sessions: kept, next: offset + kept.length }
  }
  for (let round = 0; searchBytes(current) > CAP_BYTES && round < 64; round++)
    current = { ...current, results: mapField(current.results, Arr.map(halveResult)), sessions: mapField(current.sessions, Arr.map(halveRow)) }
  return Bool.match(searchBytes(current) > CAP_BYTES, { onFalse: () => current, onTrue: () => ({ note: OVER_CAP }) })
}

// ---------------------------------------------------------------------------------------------------------------
// The answers

/** What a read shows: references on every turn, masked, another session's system messages left out, capped. */
export const readView = (
  read: ForkRead,
  view: { readonly host: string; readonly own: boolean; readonly direction: Direction; readonly note: Option.Option<string> },
): ReadOutput =>
  capRead(
    {
      note: Option.getOrUndefined(view.note),
      session: maskSummaryRow(view.host, read.session),
      older: read.older,
      newer: read.newer,
      messages: read.messages
        .filter((message) => view.own || message.type !== "system")
        .map((message) => maskTurn(message, refOf(view.host, read.session.sessionID, Option.some(message.messageID)))),
    },
    view.direction,
  )

// ---------------------------------------------------------------------------------------------------------------
// Search hits: one rule with read

/** Text folded as the index folds it for matching: diacritics off, lower case; each character's offset kept. */
const foldWithOffsets = (text: string) => {
  let folded = ""
  const offsets: Array<number> = []
  let offset = 0
  for (const char of text) {
    const piece = foldWord(char)
    for (let at = 0; at < piece.length; at++) offsets.push(offset)
    folded += piece
    offset += char.length
  }
  return { folded, offsets }
}

const foldWord = (text: string): string => text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase()

/** A word's stem as the fork's snippet centring takes it: common English endings off (porter, roughly). */
const stemOf = (word: string): string => {
  const stripped = word.replace(/(?:ies|ing|ed|es|s|ly|er|est|tion|ment|ness)$/, (suffix) => Bool.match(word.length - suffix.length >= 3, { onTrue: () => "", onFalse: () => suffix }))
  return Bool.match(stripped.length >= 4, { onTrue: () => stripped.replace(/([bcdfghjklmnpqrstvwxyz])\1$/, "$1"), onFalse: () => stripped })
}

/** A query term: its folded word, whether it ends in `*` (a prefix), and whether NOT stands before it. */
interface Term {
  readonly word: string
  readonly prefix: boolean
  readonly negated: boolean
}

const OPERATORS = new Set(["and", "or", "not", "near"])

/** The terms of a query that must all match: every word, an operator's name too; `*` ends a word or a quoted phrase as a prefix, and parts words elsewhere. */
const everyTerm = (query: string): ReadonlyArray<Term> =>
  foldWord(query)
    .replaceAll('"*', "*")
    .replace(/\*+(?=[^\s*])/g, " ")
    .split(/[^\p{L}\p{N}*]+/u)
    .filter((word) => word.replaceAll("*", "") !== "")
    .map((word) => ({ word: word.replaceAll("*", ""), prefix: word.endsWith("*"), negated: false }))

/** The terms of a query, as a fork that matches any of its words reads it (`Matching`). */
const anyTerm = (query: string): ReadonlyArray<Term> => {
  const pieces = query.split(/\s+/).filter((piece) => piece !== "")
  return pieces.flatMap((piece, at) =>
    foldWord(piece)
      .split(/[^\p{L}\p{N}*]+/u)
      .filter((word) => word.replaceAll("*", "") !== "" && !OPERATORS.has(word))
      .map((word) => ({ word: word.replaceAll("*", ""), prefix: word.endsWith("*"), negated: Option.contains(Arr.get(pieces, at - 1), "NOT") })),
  )
}

/** Whether the query uses FTS5 syntax: then every word it asks for must show, not one of them. */
const strict = (query: string): boolean => /["*]|\b(?:AND|NOT|NEAR)\b/.test(query)

/** Whether a folded token answers a term: the same word, the same stem, or the prefix a `term*` asks for. */
const answers = (term: Term) => (token: string): boolean =>
  token === term.word || stemOf(token) === stemOf(term.word) || (term.prefix && token.startsWith(term.word))

/** The folded tokens of a text, each with where it starts in the folded text. */
const tokensOf = (folded: string): ReadonlyArray<{ readonly token: string; readonly at: number }> =>
  [...folded.matchAll(/[\p{L}\p{N}]+/gu)].map((found) => ({ token: found[0], at: found.index }))

/** Narrows `[start, end)` to whole whitespace-separated tokens, so a cut never keeps part of one. */
const tokenBounds = (text: string, start: number, end: number) => {
  const inside = (at: number) => at > 0 && at < text.length && /\S/.test(text.charAt(at - 1)) && /\S/.test(text.charAt(at))
  let from = start
  if (inside(from)) while (from < end && /\S/.test(text.charAt(from))) from++
  let to = end
  if (inside(to)) while (to > from && /\S/.test(text.charAt(to - 1))) to--
  return { start: from, end: Math.max(from, to) }
}

/** Characters of context on each side of a snippet's match (the fork's own). */
const SNIPPET_CONTEXT = 120

/** The snippet of `text` around `origin`, cut on token borders. */
const snippetAt = (text: string, origin: number): string => {
  const { start, end } = tokenBounds(text, Math.max(0, origin - SNIPPET_CONTEXT), Math.min(text.length, origin + SNIPPET_CONTEXT))
  const body = text.slice(start, end).replace(/\s+/g, " ").trim()
  return [Bool.match(start > 0, { onTrue: () => "…", onFalse: () => "" }), body, Bool.match(end < text.length, { onTrue: () => "…", onFalse: () => "" })].join("")
}

/**
 * The snippet a hit shows, made from `visible` (the turn as a read shows it to this caller), or none when the query
 * does not match what shows. A hit whose match lies only in a withheld output, or in what a read without `full`
 * leaves out, is dropped whole: its presence alone would say the hidden text holds the word. A plain query keeps a
 * hit when one of its words shows; an FTS5 query (AND, NOT, quotes, `*`) only when every word it asks for shows and
 * nothing it negates is hidden from the caller. On a fork that matches every word (`matching`), a turn with a part
 * hidden or masked keeps its hit only when every word shows: one that does not is in the hidden part.
 */
export const hitSnippet = (visible: string, query: string, hidden: boolean, matching: Matching): Option.Option<string> => {
  const every = matching === "every"
  const { folded, offsets } = foldWithOffsets(visible)
  const tokens = tokensOf(folded)
  const terms = Bool.match(every, { onTrue: () => everyTerm(query), onFalse: () => anyTerm(query) })
  const wanted = terms.filter((term) => !term.negated)
  const firstOf = (term: Term) => Arr.findFirst(tokens, (each) => answers(term)(each.token))
  const found = wanted.flatMap((term) => Option.toArray(firstOf(term)))
  const strictly = Bool.match(every, { onTrue: () => hidden || visible.includes(REDACTED), onFalse: () => strict(query) })
  const holds = Bool.match(strictly, {
    onTrue: () => found.length === wanted.length && wanted.length > 0 && (!hidden || terms.every((term) => !term.negated)),
    onFalse: () => found.length > 0,
  })
  return Option.map(
    Option.filter(Arr.head(found.toSorted((left, right) => left.at - right.at)), () => holds),
    (first) => mask(snippetAt(visible, Option.getOrElse(Arr.get(offsets, first.at), () => 0))),
  )
}

/** The strings of a turn as a read shows it: its text, then each call's summary or its input, output and error. */
const callStrings = (call: string | ForkCall): ReadonlyArray<string> =>
  Match.value(call).pipe(
    Match.when(Predicate.isString, (summary) => [summary]),
    Match.orElse((detail) => [detail.input, detail.output, detail.error].filter(Predicate.isString)),
  )

/** A turn as a read shows it, as one text to match a query in. */
export const turnText = (turn: Turn): string =>
  [...Option.toArray(Option.fromUndefinedOr(turn.text)), ...listOf(Option.fromUndefinedOr(turn.calls)).flatMap(callStrings)].join("\n")

/** A search hit's turn as a read shows it to the caller, and whether that read leaves part of the turn out. */
export interface HitTurn {
  readonly turn: Turn
  readonly hidden: boolean
}

/**
 * A search hit's turn from the fork's read of it, with `full` or not: the same masking and withholding as a read. Part
 * of it is hidden when an output is withheld, when a call shows as its summary, and when a shell turn is read without
 * `full`: the fork then gives its command alone, with no sign that it has an output.
 */
export const hitTurn = (message: ForkMessage, ref: string, full: boolean): HitTurn => {
  const turn = maskTurn(message, ref)
  const summarised = listOf(Option.fromUndefinedOr(turn.calls)).some(Predicate.isString) || (isShell(turn) && !full)
  return { turn, hidden: summarised || turnText(turn).includes("[withheld: ") }
}

// ---------------------------------------------------------------------------------------------------------------
// What the fork's search index holds

/** What every caller who may read a session reads of it: the class of text a search finds in each session it covers. */
export const SAID = "said"
/** What only a read with `full` shows beside that: found in the caller's own family alone (`narrowingOf`). */
export const FULL = "full"
export const INDEX_CLASSES: ReadonlyArray<string> = [SAID, FULL]

/** A text on its way into the fork's index, as its `INDEX_HOOK` session hook gives it (packages/plugin search-index.ts). */
export type SearchPart =
  | { readonly type: "title" | "user" | "text" | "summary"; readonly text: string }
  | { readonly type: "tool"; readonly name: string; readonly input: string; readonly output: string }
  | { readonly type: "shell"; readonly input: string; readonly output: string }

/** Text for the index, in one class. */
export interface Piece {
  readonly class: string
  readonly text: string
}
/** What the index takes of a part, field by field; what no piece holds stays out of it. */
export interface Indexed {
  readonly name?: ReadonlyArray<Piece>
  readonly text?: ReadonlyArray<Piece>
  readonly input?: ReadonlyArray<Piece>
  readonly output?: ReadonlyArray<Piece>
}

/** The fork's session hook that asks its plugins what the search index holds; a fork without it never calls it. */
export const INDEX_HOOK = "experimental.search.index"

/** Characters of a call's input in the fork's one-line summary of it (its TOOL_SUMMARY_INPUT). */
const SUMMARY_INPUT = 120

/** How a summary ends: after a cut input, how much of it is left. */
const SUMMARY_END = /(?:… \[\d+ more chars\])?\)$/

/** A call's one-line summary as the fork's read gives it. */
export const callSummary = (name: string, input: string): string => {
  const end = Bool.match(input.length <= SUMMARY_INPUT, { onTrue: () => input.length, onFalse: () => tokenBounds(input, 0, SUMMARY_INPUT).end })
  return `${name}(${Bool.match(end === input.length, { onTrue: () => input, onFalse: () => `${input.slice(0, end).trimEnd()}… [${input.length - end} more chars]` })})`
}

/** The start two texts share, whole words only. */
const sharedStart = (left: string, right: string): string => {
  const differs = Option.getOrElse(Arr.findFirstIndex(left.split(""), (char, at) => char !== right.charAt(at)), () => left.length)
  return left.slice(0, Bool.match(differs === left.length, { onTrue: () => differs, onFalse: () => tokenBounds(left, 0, differs).end }))
}

/** `said` in the first class and what `shown`, a full read of the same text, adds after the start they share in the second. */
const pieces = (said: string, shown: string) => {
  const start = sharedStart(said, shown)
  return { said: pieceOf(SAID, start), rest: shown.slice(start.length) }
}
const pieceOf = (name: string, text: string): ReadonlyArray<Piece> => Arr.filter([{ class: name, text }], (piece) => piece.text.trim() !== "")

/** Of a call: its name, its input as its summary shows it, and what its full read shows beside that. */
const searchableCall = (name: string, input: string, output: string): Indexed => {
  const full = maskDetail({ name, status: "", input, output })
  const summary = callSummary(name, input)
  const parts = summaryParts(summary)
  // A summary that shows no input at all, and a full read that shows a note in place of a text, add nothing.
  const said = Bool.match(Option.isSome(withheldBy(parts.name, parts.input)), { onTrue: () => "", onFalse: () => maskSummary(summary).slice(name.length + 1).replace(SUMMARY_END, "") })
  const shows = (field: "input" | "output") => Option.getOrElse(Option.filter(Option.fromUndefinedOr(full[field]), (each) => !isWithheld(each)), () => "")
  const { said: start, rest } = pieces(said, shows("input"))
  return { name: pieceOf(SAID, name), input: [...start, ...pieceOf(FULL, rest)], output: pieceOf(FULL, shows("output")) }
}

/** Of a shell turn: its command as a read without full shows it, and what its full read shows after that. */
const searchableShell = (command: string, output: string): Indexed => {
  const text = `${PROMPT}${command}`
  const why = shellWithheld(text)
  const { said, rest } = pieces(shellShown(text, why), shellShown(`${text}\n${output}`, why))
  return { input: said.map((piece) => ({ ...piece, text: piece.text.slice(PROMPT.length) })), output: pieceOf(FULL, rest.replace(/^\n/, "")) }
}

/**
 * What the index takes of a part of a session, each text in the class of the reads that show it: by the same functions
 * a read masks with, so a search finds what a read shows its caller. What no read shows is in no class, and stays out.
 */
export const searchable = (part: SearchPart): Indexed =>
  Match.value(part).pipe(
    Match.when({ type: "tool" }, (call) => searchableCall(call.name, call.input, call.output)),
    Match.when({ type: "shell" }, (turn) => searchableShell(turn.input, turn.output)),
    Match.orElse((said) => ({ text: pieceOf(SAID, mask(said.text)) })),
  )

/** Goes up with any change of the code above that decides a text otherwise (recall-index.test.ts holds what it decides). */
const INDEX_REVISION = 2

/** The rule's name, as the fork remembers which one its index was built by: another name, and it builds the index again. */
export const INDEX_RULE = `${INDEX_REVISION}-${Hash.string([SECRET_TOOL, SECRET_SOURCE, CUT_RUN, ...KNOWN, ...CONFIG, TOKEN_RUN, RUN_MIN].map(String).join("\n")) >>> 0}`

/** Whether an answer came from an index that this rule, registered by the plugin `plugin`, decided whole: its hits then stand as they are. */
export const isDecided = (search: ForkSearch, plugin: string): boolean => Option.exists(Option.fromUndefinedOr(search.decided), ({ rules, pending }) => !pending && rules[plugin] === INDEX_RULE)

/** How a search reaches a hit's turn as a read shows it to the caller; none when it cannot be read. */
export type TurnOf = (sessionID: string, messageID: string) => Option.Option<HitTurn>

const hitOf = (host: string, sessionID: string, query: string, turnOf: Option.Option<TurnOf>, matching: Matching) => (hit: typeof ForkMatch.Type): ReadonlyArray<typeof Hit.Type> =>
  Option.toArray(
    Option.map(
      Option.match(Option.all([turnOf, Option.fromUndefinedOr(hit.messageID)]), {
        // The fork cut the snippet from text that a read shows this caller: a title, or a turn's classes as `searchable` gave them.
        onNone: () => Option.some(mask(hit.snippet)),
        onSome: ([turns, messageID]) => Option.flatMap(turns(sessionID, messageID), ({ turn, hidden }) => hitSnippet(turnText(turn), query, hidden, matching)),
      }),
      (snippet) => ({ ref: refOf(host, sessionID, Option.fromUndefinedOr(hit.messageID)), messageID: hit.messageID, type: hit.type, time: hit.time, snippet }),
    ),
  )

/** The note a search answers with while the index is still being built. */
export const buildingNote = (index: typeof ForkIndex.Type): Option.Option<string> =>
  Option.as(
    Option.liftPredicate(index, (each) => each.status !== "done"),
    `The search index is still being built (${index.processed} of ${index.total} indexed, newest first): these are the hits so far.`,
  )

/** The note a search answers with while it covers only part of what the host holds: the index's progress, or the host's word for it. */
export const partialNote = (search: ForkSearch): Option.Option<string> =>
  Option.match(Option.fromUndefinedOr(search.index), {
    onSome: buildingNote,
    onNone: () => Option.as(Option.liftPredicate(search.partial === true || search.decided?.pending === true, (partial) => partial), "The search index is not complete: these are the hits so far."),
  })

/**
 * What a search shows: only the sessions `keep` names, each hit with its reference and a snippet made from its turn
 * as a read shows it (`turnOf`, `hitSnippet`), never the fork's own snippet of text a read withholds; a result
 * left with no hit goes. With no `turnOf` the fork searched only what `searchable` lets this caller find: each hit and
 * its own snippet stand. Capped.
 */
export const searchView = (
  search: ForkSearch,
  view: {
    readonly host: string
    readonly keep: (sessionID: string) => boolean
    readonly offset: number
    readonly note: Option.Option<string>
    readonly query: string
    readonly turnOf: Option.Option<TurnOf>
  },
): SearchOutput =>
  capSearch(
    {
      note: Option.getOrUndefined(Option.orElse(view.note, () => partialNote(search))),
      next: search.next,
      results: mapField(search.results, (results) =>
        results.flatMap((result) =>
          Arr.filter([result], (each) => view.keep(each.sessionID)).flatMap((each) => {
            const matches = each.matches.flatMap(hitOf(view.host, each.sessionID, view.query, view.turnOf, Option.getOrElse(Option.fromUndefinedOr(search.matching), (): Matching => "any")))
            return Arr.filter([{ ...maskSummaryRow(view.host, each), matches }], () => matches.length > 0)
          }),
        ),
      ),
      sessions: mapField(search.sessions, (rows) => rows.flatMap((row) => Arr.filter([row], (each) => view.keep(each.sessionID)).map((each) => maskSummaryRow(view.host, each)))),
    },
    view.offset,
  )

// ---------------------------------------------------------------------------------------------------------------
// A search's pages (recall-pages.ts walks the fork's)

/** How many units a search page holds: sessions, or one session's matches when it is searched alone. */
export const pageSize = (plan: Plan, limit: Option.Option<number>): number =>
  Math.min(20, Math.max(1, Option.getOrElse(limit, () => Bool.match(Plan.$is("Session")(plan), { onTrue: () => 3, onFalse: () => 5 }))))

/** A fork page's units in rank order: its sessions, or, searching one session alone, its matches, each a one-match result. */
export const unitsOf = (plan: Plan, search: ForkSearch): ReadonlyArray<ForkResult> => {
  const results = listOf(Option.fromUndefinedOr(search.results))
  return Bool.match(Plan.$is("Session")(plan), { onTrue: () => results.flatMap((result) => result.matches.map((match) => ({ ...result, matches: [match] }))), onFalse: () => results })
}

/** A unit as the caller sees it (searchView's rule): none when it is outside the scope or every hit in it is withheld. */
export const unitView = (unit: ForkResult, view: { readonly host: string; readonly keep: (sessionID: string) => boolean; readonly query: string; readonly turnOf: Option.Option<TurnOf>; readonly matching?: Matching }): Option.Option<ResultRow> =>
  Arr.head(listOf(Option.fromUndefinedOr(searchView({ results: [unit], ...Option.match(Option.fromUndefinedOr(view.matching), { onNone: () => ({}), onSome: (matching) => ({ matching }) }) }, { ...view, offset: 0, note: Option.none() }).results)))

/** One session's row from rows of its own visible matches, best first. */
export const mergeRows = (rows: Arr.NonEmptyReadonlyArray<ResultRow>): ResultRow => ({ ...Arr.headNonEmpty(rows), matches: rows.flatMap((row) => row.matches) })

/** What an answer says when the bound ended its walk with more ranked. */
export const MORE = "More may match: pass cursor to search on."

/** What an answer says on a fork whose search does not page: only its best-ranked hits were searched. */
export const NO_PAGING = "This host's session search does not page: only its best-ranked matches were searched, so some may be missing; try more distinctive words."

/**
 * A search's answer for a walked page: its units in rank order (searching one session alone, its matches as one
 * result) and the cursor to go on from. Over the cap, units drop from the end and the cursor goes back to just after
 * the last one kept, so none is lost to the walk.
 */
export const pagedSearch = (plan: Plan, walked: Pages.Walked<ResultRow>, notes: ReadonlyArray<string>, among: Option.Option<number> = Option.none()): SearchOutput => {
  const build = (count: number): SearchOutput => {
    const rows = walked.taken.slice(0, count).map((taken) => taken.view)
    const results = Bool.match(Plan.$is("Session")(plan), {
      onTrue: () => Option.toArray(Option.map(Arr.head(rows), (first) => ({ ...first, matches: rows.flatMap((row) => row.matches) }))),
      onFalse: () => rows,
    })
    // A cursor only beside a visible unit: an answer that found none is the answer for a word found nowhere.
    const rest = Option.filter(
      Option.orElse(Option.map(Option.filter(Arr.get(walked.taken, count - 1), () => count < walked.taken.length), (taken) => taken.at), () => walked.rest),
      () => count > 0,
    )
    const note = [...notes, ...Arr.filter([MORE], () => walked.bounded && Option.isSome(rest))].join(" ")
    return {
      results,
      ...Option.match(Option.liftPredicate(note, (text) => text.length > 0), { onNone: () => ({}), onSome: (text) => ({ note: text }) }),
      ...Option.match(rest, { onNone: () => ({}), onSome: (cursor) => ({ cursor: Pages.cursorText(cursor, among) }) }),
    }
  }
  const fits = Arr.findFirst(Arr.makeBy(walked.taken.length, (index) => walked.taken.length - index), (count) => count === 1 || searchBytes(build(count)) <= CAP_BYTES)
  return capSearch(build(Option.getOrElse(fits, () => 0)), 0)
}

/** The newest compaction turn of a page of the caller's own turns: the checkpoint a bare sessions_read reads before. */
export const checkpointOf = (read: ForkRead): Option.Option<string> =>
  Option.map(Arr.findLast(read.messages, (message) => message.type === "compaction"), (message) => message.messageID)
