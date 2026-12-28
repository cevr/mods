/**
 * Recall's wiring (@dotfiles/opencode-memory/recall): the fork's session search and read tools (flag `sqlite_fts`,
 * namespace `opencode.session`), taken out of the catalog and offered again as sessions_search and sessions_read,
 * which a kernel cell reaches as `tools.sessions_search` and `tools.sessions_read`. Each call reads the caller's and
 * the target's sessions (`ctx.session.get`, up the parents) for the scope rule, runs the fork's own `execute`, and
 * returns its answer narrowed, masked and capped; a read of a session retention removed says so, and when. With the
 * flag off the fork offers neither tool, and neither does this. After a compaction a session that has sessions_read
 * is told, in one line, that its earlier turns are one call away.
 *
 * On a fork that asks its plugins what the session search index holds, this sorts each text into the class of the reads
 * that show it (Recall.searchable), each search names the classes its caller reads (Recall.narrowingOf), and the hits of
 * an answer from an index decided so (Recall.isDecided) stand as they are.
 */
import { Agent, Plugin, Tool } from "@opencode/plugin/effect"
import { Array as Arr, Boolean as Bool, Effect, Option, Order, Predicate, Ref, Result, Schema, type Scope, Stream } from "effect"
import * as Recall from "@dotfiles/opencode-memory/recall"
import * as Pages from "@dotfiles/opencode-memory/recall-pages"
import * as Retention from "@dotfiles/opencode-memory/retention"
import * as LogViewScan from "../../mods/log-view/scanner.ts"

type Info = Tool.Info & { readonly id: string }
type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0]

/** This plugin's id, which the fork names its index rule by. */
export const PLUGIN_ID = "dotfiles-opencode.memory"

/** The namespace and names of the fork's tools (core tool/plugin/session-search.ts). */
export const FORK_NAMESPACE = "opencode.session"

/** The most parents a chain climbs: deeper trees than this do not occur (subagent_depth is a handful). */
const MAX_DEPTH = 32

/** Pages of the caller's own turns a bare read looks back through for its last checkpoint. */
const CHECKPOINT_PAGES = 20

type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]

/** A session id as the host's calls take it (the plugin's own `idOf`); none for text that is not one. */
export type IdOf = (sessionID: string) => SessionID
const sessionIdOf = (idOf: IdOf) => (text: string): Option.Option<SessionID> => Option.map(Option.liftPredicate(text, Recall.isSessionID), idOf)

const failure = (message: string) => new Tool.Error({ message })

/** A session as the scope rule reads it; none when it cannot be read. */
const nodeOf = (ctx: Plugin.Context, idOf: IdOf, sessionID: string): Effect.Effect<Option.Option<Recall.SessionNode>> =>
  Option.match(sessionIdOf(idOf)(sessionID), {
    onNone: () => Effect.succeedNone,
    onSome: (id) =>
      ctx.session.get({ sessionID: id }).pipe(
        Effect.map((session) => Option.some({ id: session.id, parentID: Option.fromUndefinedOr(session.parentID), projectID: session.projectID })),
        Effect.catchCause(() => Effect.succeedNone),
      ),
  })

/** A session and its ancestors, the session first, as far as they read. */
const chainOf = Effect.fn("Recall.chainOf")(function* (ctx: Plugin.Context, idOf: IdOf, sessionID: string) {
  const chain: Array<Recall.SessionNode> = []
  let next = Option.some(sessionID)
  while (Option.isSome(next) && chain.length < MAX_DEPTH) {
    const node = yield* nodeOf(ctx, idOf, next.value)
    if (Option.isNone(node)) break
    chain.push(node.value)
    next = node.value.parentID
  }
  return chain
})

const callerOf = Effect.fn("Recall.callerOf")(function* (ctx: Plugin.Context, idOf: IdOf, sessionID: string) {
  const caller = yield* nodeOf(ctx, idOf, sessionID)
  if (Option.isNone(caller)) return yield* failure("Your own session could not be read.")
  return caller.value
})

const decodeRead = Schema.decodeUnknownEffect(Recall.ForkRead)

/** The fork's search answer, decoded; an answer this wrapper does not read fails the call rather than pass unmasked. */
const runSearch = (tool: Info, input: Recall.ForkSearchInput, context: Tool.Context) =>
  tool.execute(input, context).pipe(
    Effect.flatMap((result) => Effect.fromResult(Recall.readSearch(Option.fromUndefinedOr(input.query), result.output))),
    Effect.mapError((error) => failure(error.message)),
  )

/** The fork's read answer, decoded; a full one with the command of each shell turn that needs it to be judged. */
const runRead = (tool: Info, input: Recall.ForkReadInput, context: Tool.Context) =>
  tool.execute(input, context).pipe(Effect.flatMap(readAnswer), Effect.flatMap(judged(tool, input, context)))

const readAnswer = (result: { readonly output?: unknown }) => decodeRead(result.output).pipe(Effect.mapError(unread))

/** A read with the command of each shell turn that needs it to be judged; one whose command does not read stays withheld. */
const judged = (tool: Info, input: Recall.ForkReadInput, context: Tool.Context) => (read: Recall.ForkRead) => {
  const alone = (messageID: string) =>
    tool.execute({ sessionID: input.sessionID, messageID, direction: "around", limit: 1 }, context).pipe(
      Effect.flatMap(readAnswer),
      Effect.map((answer) => [answer]),
      Effect.catchCause(() => Effect.succeed([])),
    )
  return Effect.map(Effect.forEach(Recall.unjudged(read).filter(() => input.full === true), alone, { concurrency: 8 }), (commands) => Recall.withCommands(read, commands.flat()))
}

const unread = (error: Schema.SchemaError) => failure(`The session tools answered in a form recall does not read: ${error.message}`)

/** The scope rule's grant for each session, read up its parents once each. */
const grantsOf = (ctx: Plugin.Context, idOf: IdOf, caller: Recall.SessionNode, ids: ReadonlyArray<string>, all: boolean) =>
  Effect.map(
    Effect.forEach(Arr.dedupe(ids), (id) => Effect.map(chainOf(ctx, idOf, id), (chain) => [id, Recall.access(caller, chain, all)] as const), { concurrency: 8 }),
    (pairs) => new Map(pairs),
  )

/** The scope rule for a target other than the caller; the caller's own session is its family. */
const grantFor = (ctx: Plugin.Context, idOf: IdOf, caller: Recall.SessionNode, sessionID: string, all: boolean) =>
  Bool.match(sessionID === caller.id, {
    onTrue: () => Effect.succeed(Recall.Grant.Granted({ family: true })),
    onFalse: () => Effect.map(chainOf(ctx, idOf, sessionID), (chain) => Recall.access(caller, chain, all)),
  })

const refuse = (grant: Recall.Grant) => Bool.match(Recall.Grant.$is("Refused")(grant), { onTrue: () => Effect.fail(failure(Recall.Grant.$is("Refused")(grant) && grant.reason || "")), onFalse: () => Effect.void })

/**
 * Each kept hit's turn as a read shows it to the caller (the fork's read of that one turn, with `full` as the scope
 * rule grants it), keyed `<session>/<message>`: the search makes its snippets from these, so search and read
 * withhold the same parts. A turn that cannot be read is left out, and its hit with it; one the fork answers in a form
 * recall does not read fails the search.
 */
const hitTurns = (read: Info, host: string, caller: Recall.SessionNode, answer: Recall.ForkSearch, keep: (sessionID: string) => boolean, grants: ReadonlyMap<string, Recall.Grant>, context: Tool.Context) =>
  Effect.map(
    Effect.forEach(
      Option.getOrElse(Option.fromUndefinedOr(answer.results), () => []).filter((result) => keep(result.sessionID)).flatMap((result) => result.matches.flatMap((hit) => Option.toArray(Option.map(Option.fromUndefinedOr(hit.messageID), (messageID) => ({ sessionID: result.sessionID, messageID }))))),
      ({ sessionID, messageID }) => {
        const full = Option.exists(Option.fromUndefinedOr(grants.get(sessionID)), (grant) => Recall.fullFor(grant, true)) || sessionID === caller.id
        const input: Recall.ForkReadInput = { sessionID, messageID, direction: "around", limit: 1, full }
        return read.execute(input, context).pipe(
          Effect.map((result) => Option.some<{ readonly output?: unknown }>(result)),
          Effect.catchCause(() => Effect.succeedNone),
          Effect.flatMap((ran) => Effect.transposeOption(Option.map(ran, (result) => Effect.flatMap(readAnswer(result), judged(read, input, context))))),
          Effect.map(Option.flatMap((answer) => Arr.findFirst(answer.messages, (message) => message.messageID === messageID))),
          Effect.map(Option.map((message) => [`${sessionID}/${messageID}`, Recall.hitTurn(message, Recall.refOf(host, sessionID, Option.some(messageID)), full)] as const)),
        )
      },
      { concurrency: 8 },
    ),
    (found) => new Map(found.flatMap(Option.toArray)),
  )

/** A text the fork asks about, and what its index takes of it. */
type IndexPart = Recall.SearchPart & { readonly index: object }

/** The fork's session hook that asks what the index holds, which not every fork's types name. */
type IndexHook = (
  name: string,
  decide: (event: { readonly parts: ReadonlyArray<IndexPart> }) => Effect.Effect<void>,
  options: { readonly version: string; readonly classes: ReadonlyArray<string> },
) => Effect.Effect<unknown, never, Scope.Scope>
const isIndexHook = (hook: unknown): hook is IndexHook => Predicate.isFunction(hook)

/**
 * Answers for the fork's search index with `Recall.searchable`. The fork remembers the rule its index was built by, and
 * until that is this one a search finds nothing and says it is partial. A fork without the hook takes the registration
 * and never calls it.
 */
const decideIndex = (ctx: Plugin.Context) => {
  const decide = (event: { readonly parts: ReadonlyArray<IndexPart> }) =>
    Effect.sync(() => {
      for (const part of event.parts) Object.assign(part.index, Recall.searchable(part))
    })
  return Effect.transposeOption(Option.map(Option.liftPredicate<unknown, IndexHook>(ctx.session.hook, isIndexHook), (hook) => hook(Recall.INDEX_HOOK, decide, { version: Recall.INDEX_RULE, classes: Recall.INDEX_CLASSES })))
}

/** A list of sessions (no query): one fork page, narrowed to what the caller may read. */
const listSessions = Effect.fn("Recall.listSessions")(function* (ctx: Plugin.Context, idOf: IdOf, host: string, fork: Info, caller: Recall.SessionNode, plan: Recall.Plan, input: Recall.SearchInput, context: Tool.Context) {
  const answer = yield* runSearch(fork, Recall.forkSearchInput(plan, input, caller.id), context)
  const ids = Option.getOrElse(Option.fromUndefinedOr(answer.sessions), (): ReadonlyArray<{ readonly sessionID: string }> => []).map((row) => row.sessionID)
  const grants = yield* grantsOf(ctx, idOf, caller, ids, Recall.Plan.$is("All")(plan))
  const keep = Recall.keeps(plan, (id) => Option.fromUndefinedOr(grants.get(id)))
  const viewed = Recall.searchView(answer, {
    host,
    keep,
    offset: Option.getOrElse(Option.fromUndefinedOr(input.offset), () => 0),
    note: Option.none(),
    query: "",
    turnOf: Option.none(),
  })
  return { output: Recall.trim(viewed, plan, Option.fromUndefinedOr(input.limit)) }
})

/** An offset no ranking reaches: a fork that pages answers it with nothing, one that ignores offset with its first page. */
const PAST_THE_END = 1_000_000

/**
 * A search: the fork's ranked pages walked (recall-pages.ts) until the caller's page holds `limit` units it may see,
 * the ranking ends, or the walk's bound; each page's hits read as a read shows them, so what a read withholds is
 * never shown nor found by. The hits of an answer from a decided index (`Recall.isDecided`) stand: it holds none of that. On a fork that does not page its searches, the one page it gives, and the answer says so.
 */
const searchPages = Effect.fn("Recall.searchPages")(function* (ctx: Plugin.Context, idOf: IdOf, host: string, fork: Info, read: Info, caller: Recall.SessionNode, plan: Recall.Plan, input: Recall.SearchInput, query: string, context: Tool.Context) {
  const from = yield* Option.match(Option.fromUndefinedOr(input.cursor), {
    onNone: () => Effect.succeed(Pages.START),
    onSome: (text) => Option.match(Pages.parseCursor(text), { onNone: () => failure(`"${text}" is not a cursor sessions_search gave; pass back an answer's cursor as it is.`), onSome: Effect.succeed }),
  })
  const base = Recall.forkSearchInput(plan, input, caller.id)
  const first = yield* Ref.make(Option.none<Recall.ForkSearch>())
  // Of the fork's last answer, whose hits are judged next: whether its index was decided by this plugin's rule.
  const decided = yield* Ref.make(false)
  const partial = yield* Ref.make(Option.none<string>())
  const ask = (asked: Recall.ForkSearchInput) =>
    runSearch(fork, asked, context).pipe(
      Effect.tap((answer) => Ref.set(decided, Recall.isDecided(answer, PLUGIN_ID))),
      Effect.tap((answer) => Ref.update(partial, Option.orElse(() => Recall.partialNote(answer)))),
    )
  const among = yield* Ref.make(Option.flatMap(Option.fromUndefinedOr(input.cursor), Pages.amongOf))
  const page = (offset: number, limit: number) =>
    Effect.flatMap(Ref.get(among), (rows) => ask({ ...base, ...Option.match(rows, { onNone: () => ({}), onSome: (count) => ({ among: count }) }), offset, limit })).pipe(
      Effect.tap((answer) => Ref.update(among, Option.orElse(() => Option.fromUndefinedOr(answer.among)))),
      Effect.tap((answer) => Ref.update(first, Option.orElse(() => Option.some(answer)))),
      Effect.map((answer) => ({ units: Recall.unitsOf(plan, answer), next: Option.fromNullishOr(answer.next) })),
    )
  const view = (units: ReadonlyArray<Recall.ForkResult>) =>
    Effect.gen(function* () {
      const grants = yield* grantsOf(ctx, idOf, caller, units.map((unit) => unit.sessionID), Recall.Plan.$is("All")(plan))
      const keep = Recall.keeps(plan, (id) => Option.fromUndefinedOr(grants.get(id)))
      const turnOf = yield* Bool.match(yield* Ref.get(decided), {
        onTrue: () => Effect.succeedNone,
        onFalse: () => Effect.map(hitTurns(read, host, caller, { results: units }, keep, grants, context), (turns): Option.Option<Recall.TurnOf> => Option.some((sessionID, messageID) => Option.fromUndefinedOr(turns.get(`${sessionID}/${messageID}`)))),
      })
      const matching = Option.getOrElse(Option.flatMap(yield* Ref.get(first), (answer) => Option.fromUndefinedOr(answer.matching)), (): Recall.Matching => "any")
      return {
        rows: units.map((unit) => Recall.unitView(unit, { host, keep, query, matching, turnOf })),
        kept: units.map((unit) => keep(unit.sessionID)),
      }
    })
  // A session's own matches, read on when the ranked page's few of it are withheld (the in: form, which pages one
  // session's matches by its own ranking; a ranked page's cursor moves over sessions, never inside one).
  const sessionPage = (unit: Recall.ForkResult, offset: number) => {
    const alone = Recall.Plan.Session({ sessionID: unit.sessionID })
    return Effect.map(ask({ ...Recall.forkSearchInput(alone, input, caller.id), offset, limit: Pages.FORK_PAGE }), (answer) => ({ units: Recall.unitsOf(alone, answer), next: Option.fromNullishOr(answer.next) }))
  }
  const budget = yield* Ref.make(Pages.MAX_SESSION_PAGES)
  const judge = (units: ReadonlyArray<Recall.ForkResult>) =>
    Pages.shares(units, { view, sessionPage, hits: (unit) => unit.matches.length, shown: (row) => row.matches.length, merge: Recall.mergeRows, budget })
  const walked = yield* Pages.walk(from, Recall.pageSize(plan, Option.fromUndefinedOr(input.limit)), page, judge)
  const answered = yield* Ref.get(first)
  const units = Option.match(answered, { onNone: () => 0, onSome: (answer) => Recall.unitsOf(plan, answer).length })
  const unpaged = yield* Bool.match(!(yield* Ref.get(decided)) && Pages.mayBeUnpaged(walked, units), {
    onFalse: () => Effect.succeed(false),
    onTrue: () => Effect.map(runSearch(fork, { ...base, offset: PAST_THE_END, limit: 1 }, context), (answer) => Recall.unitsOf(plan, answer).length > 0),
  })
  const notes = [
    ...Option.toArray(yield* Ref.get(partial)),
    // Beside a visible hit only: on an empty answer it would tell that the word occurs in what was dropped.
    ...Arr.filter([Recall.NO_PAGING], () => unpaged && walked.taken.length > 0),
  ]
  return { output: Recall.pagedSearch(plan, walked, notes, yield* Ref.get(among)) }
})

/** The search tool over the fork's `search`. */
const searchTool = (ctx: Plugin.Context, idOf: IdOf, host: string, fork: Info, read: Info): Tool.Info => ({
  name: Recall.SESSIONS_SEARCH,
  description: Recall.SEARCH_DESCRIPTION,
  input: Recall.SearchInput,
  output: Recall.SearchOutput,
  options: { codemode: false },
  execute: (input: Recall.SearchInput, context: Tool.Context) =>
    Effect.gen(function* () {
      const caller = yield* callerOf(ctx, idOf, context.sessionID)
      const plan = Recall.searchPlan(caller, Option.fromUndefinedOr(input.in))
      if (Recall.Plan.$is("Refused")(plan)) return yield* failure(plan.reason)
      if (Recall.Plan.$is("Session")(plan)) yield* refuse(yield* grantFor(ctx, idOf, caller, plan.sessionID, false))
      return yield* Option.match(Option.fromUndefinedOr(input.query), {
        onNone: () => listSessions(ctx, idOf, host, fork, caller, plan, input, context),
        onSome: (query) => searchPages(ctx, idOf, host, fork, read, caller, plan, input, query, context),
      })
    }),
})

/** The anchor of a bare read: the caller's last checkpoint, looked for a page of 50 turns at a time from the newest. */
const lastCheckpoint = Effect.fn("Recall.lastCheckpoint")(function* (fork: Info, sessionID: string, context: Tool.Context) {
  let before = Option.none<string>()
  for (let page = 0; page < CHECKPOINT_PAGES; page++) {
    const read = yield* runRead(fork, { sessionID, limit: 50, direction: "before", messageID: Option.getOrUndefined(before) }, context)
    const found = Recall.checkpointOf(read)
    if (Option.isSome(found)) return found
    before = Option.fromUndefinedOr(read.older)
    if (Option.isNone(before)) return Option.none<string>()
  }
  return Option.none<string>()
})

/** When retention removed a session (the ledger's `removedAt`); none for one it did not. */
export type RemovedAt = (sessionID: string) => Effect.Effect<Option.Option<number>>

/** A target the host no longer has that retention removed: why, in place of the scope rule's refusal. */
const removedTarget = (ctx: Plugin.Context, idOf: IdOf, removed: RemovedAt, sessionID: string) =>
  Effect.flatMap(nodeOf(ctx, idOf, sessionID), (node) =>
    Option.match(node, {
      onSome: () => Effect.void,
      onNone: () =>
        Effect.flatMap(removed(sessionID), (at) =>
          Option.match(at, { onNone: () => Effect.void, onSome: (when) => Effect.fail(failure(Retention.removedText(sessionID, when))) }),
        ),
    }),
  )

/**
 * A memory note's range read: its first turn, then the turns after it up to its last. A root reads it in any project
 * (the note was shown to it); a subagent within its subtree. A session the host no longer has, or a first turn it no
 * longer holds, is told as such, never as an empty read.
 */
const rangeOf = Effect.fn("Recall.rangeOf")(function* (
  ctx: Plugin.Context,
  idOf: IdOf,
  host: string,
  fork: Info,
  removed: RemovedAt,
  caller: Recall.SessionNode,
  sessionID: string,
  first: string,
  until: string,
  input: Recall.ReadInput,
  context: Tool.Context,
) {
  if (Option.isNone(yield* nodeOf(ctx, idOf, sessionID))) {
    const at = yield* removed(sessionID)
    return yield* failure(Option.match(at, { onNone: () => `${Recall.GONE}.`, onSome: (when) => `${Recall.GONE}: ${Retention.removedText(sessionID, when)}` }))
  }
  const grant = yield* grantFor(ctx, idOf, caller, sessionID, true)
  yield* refuse(grant)
  const full = Recall.fullFor(grant, input.full === true)
  const [headInput, afterInput] = Recall.rangeReadInputs(sessionID, first, input, full)
  const gone = () => failure(`${Recall.GONE}: turn ${first} is not in session ${sessionID}.`)
  const head = yield* runRead(fork, headInput, context).pipe(Effect.catchIf((error) => /message\b[^]*not found|MessageNotFound/i.test(error.message), gone))
  const after = yield* runRead(fork, afterInput, context)
  const read = Recall.rangeRead(head, after, until)
  const note = Option.some(
    [`The turns this note was drawn from (${Recall.rangeRefOf(host, sessionID, first, until)}).`, ...Option.toArray(Option.as(Option.fromUndefinedOr(read.newer), 'It goes on: read on from newer with direction "after".')), ...Option.toArray(Recall.readNote(host, sessionID, Option.none(), input.full === true, full))].join(" "),
  )
  return { output: Recall.readView(read, { host, own: sessionID === caller.id, direction: "after", note }) }
})

/** The read tool over the fork's `read`. */
const readTool = (ctx: Plugin.Context, idOf: IdOf, host: string, fork: Info, removed: RemovedAt): Tool.Info => ({
  name: Recall.SESSIONS_READ,
  description: Recall.READ_DESCRIPTION,
  input: Recall.ReadInput,
  output: Recall.ReadOutput,
  options: { codemode: false },
  execute: (input: Recall.ReadInput, context: Tool.Context) =>
    Effect.gen(function* () {
      const caller = yield* callerOf(ctx, idOf, context.sessionID)
      const target = Recall.readTarget(caller.id, host, input)
      if (Recall.Target.$is("Refused")(target)) return yield* failure(target.reason)
      if (Option.isSome(target.until)) return yield* rangeOf(ctx, idOf, host, fork, removed, caller, target.sessionID, Option.getOrElse(target.messageID, () => ""), target.until.value, input, context)
      yield* removedTarget(ctx, idOf, removed, target.sessionID)
      const grant = yield* grantFor(ctx, idOf, caller, target.sessionID, input.all === true)
      yield* refuse(grant)
      const checkpoint = yield* Bool.match(target.bare, { onTrue: () => lastCheckpoint(fork, target.sessionID, context), onFalse: () => Effect.succeedNone })
      const anchor = Option.orElse(target.messageID, () => checkpoint)
      const full = Recall.fullFor(grant, input.full === true)
      const forkInput = Recall.forkReadInput(target.sessionID, anchor, Option.isSome(checkpoint), input, full)
      const answer = yield* runRead(fork, forkInput, context)
      const note = Recall.readNote(host, target.sessionID, checkpoint, input.full === true, full)
      return { output: Recall.readView(answer, { host, own: target.sessionID === caller.id, direction: Option.getOrElse(Option.fromUndefinedOr(forkInput.direction), () => "around"), note }) }
    }),
})

/** The most pages `narrowed` remembers; the oldest goes first, and its later page may then shift. */
const MAX_REMEMBERED = 500

const Paged = Schema.Struct({ next: Schema.Number, among: Schema.Number })
const RawInput = Schema.Record(Schema.String, Schema.Unknown)
const PageName = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.Unknown, Schema.Unknown]))

/**
 * The fork's own search with the classes its caller reads, whatever classes its input names. A model pages it with
 * `offset` alone, so the rows a page ran over (`among`) are kept in `remembered` and given back with the next page.
 */
export const narrowed = (search: Pick<Info, "execute">, remembered: Map<string, number> = new Map()): Info["execute"] => (input, context) => {
  const fields = Option.match(Schema.decodeUnknownOption(RawInput)(input), { onNone: () => [], onSome: (named) => Object.entries(named) }).filter(([name]) => name !== "among")
  const query = Arr.sort(fields.filter(([name]) => name !== "offset" && name !== "limit"), Order.mapInput(Order.String, ([name]: readonly [string, unknown]) => name))
  /** One page of one session's query, by the offset it is asked with. */
  const page = (at: Option.Option<unknown>) => Schema.encodeUnknownOption(PageName)([context.sessionID, Option.getOrElse(at, () => 0), query])
  const asked = page(Option.map(Arr.findFirst(fields, ([name]) => name === "offset"), ([, at]) => at))
  const among = Option.match(Option.flatMap(asked, (name) => Option.fromUndefinedOr(remembered.get(name))), { onNone: () => ({}), onSome: (rows) => ({ among: rows }) })
  return search.execute({ ...Object.fromEntries(fields), ...Recall.narrowingOf(context.sessionID), ...among }, context).pipe(
    Effect.tap((result) =>
      Effect.sync(() => {
        for (const { next, among: rows } of Option.toArray(Schema.decodeUnknownOption(Paged)(result.output))) for (const name of Option.toArray(page(Option.some(next)))) remembered.set(name, rows)
        for (const oldest of [...remembered.keys()].slice(0, Math.max(0, remembered.size - MAX_REMEMBERED))) remembered.delete(oldest)
      }),
    ),
  )
}

/** The fork's tool named `name` in its namespace, as the catalog holds it. */
const forkTool = (editor: Editor, name: string): Option.Option<Info> =>
  Arr.findFirst(editor.list(), (tool) => tool.name === name && tool.options?.namespace === FORK_NAMESPACE)

/**
 * The plugin-side raw read (row LV-3, mods/log-view/scanner.ts `RAW`): the fork's own read and search, kept behind an
 * RPC between plugins when the catalog loses them, answering the fork's own rows, uncut and unmasked, for any
 * session: a search's under `results`, a list's under `sessions`, whichever fork answers (Recall.splitAnswer). It is
 * never a tool: no model is offered it, and nothing it answers reaches a model.
 */
export const RAW = LogViewScan.RAW

/** The fork's two tools as the last transform saw them, before it took them out of the catalog. */
interface Held {
  search: Option.Option<Info>
  read: Option.Option<Info>
}

const RawSessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))
const RawMessageID = Schema.String.check(Schema.isStartingWith("msg_")).pipe(Schema.brand("Session.Message.ID"))

/** The call a raw read runs the fork's tool under: no session's, since the fork's read and search take none of it. */
const rawContext: Tool.Context = {
  sessionID: RawSessionID.make("ses_memory_raw"),
  agent: Agent.ID.make("memory"),
  messageID: RawMessageID.make("msg_memory_raw"),
  id: Tool.CallID.make("call_memory_raw"),
  progress: () => Effect.void,
  tool: { call: (name) => Effect.fail(new Tool.Error({ message: "memory: a raw read cannot call " + name })) },
}

const decodeInput = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

/** What a failed fork read says: its session gone, its anchor no turn of the session, or another failure. */
const failureOf = (error: { readonly message: string }): "session.not_found" | "message.not_found" | "read.failed" => {
  if (/message\b[^]*not found|MessageNotFound/i.test(error.message)) return "message.not_found"
  if (/session\b[^]*not found|SessionNotFound/i.test(error.message)) return "session.not_found"
  return "read.failed"
}

/** Runs the fork's held tool: the transform is run first when no request has listed the tools since the start. */
const rawRun = (ctx: Plugin.Context, held: Held, which: "search" | "read", input: Readonly<Record<string, Schema.Json>>) =>
  Effect.gen(function* () {
    if (Option.isNone(held[which])) yield* Effect.ignore(ctx.tool.list())
    const tool = held[which]
    if (Option.isNone(tool)) return Result.fail({ type: "read.failed" as const, message: "the fork's session tools are not loaded (flag sqlite_fts off)" })
    const ran = yield* Effect.result(tool.value.execute(input, rawContext))
    return Result.match(ran, {
      onFailure: (error) => Result.fail({ type: failureOf(error), message: error.message }),
      onSuccess: (result) => Result.succeed(result.output),
    })
  })

/** Registers RAW over held: each method the fork's own answer, or its failure named. */
const registerRaw = (ctx: Plugin.Context, held: Held) =>
  ctx.rpc
    .register(RAW, {
      sessionReadRaw: (input, context) =>
        Effect.flatMap(rawRun(ctx, held, "read", Option.getOrElse(decodeInput(input), () => ({}))), (ran) =>
          Result.match(ran, { onFailure: (failed) => Effect.fail(context.error(failed.type, failed.message, {})), onSuccess: Effect.succeed }),
        ),
      // This project's sessions unless the caller says otherwise: with no scope one fork takes this project, another every one.
      sessionSearchRaw: (input, context) =>
        Effect.gen(function* () {
          const asked = decodeInput(input)
          const ran = yield* rawRun(ctx, held, "search", { scope: "project", ...Option.getOrElse(asked, () => ({})) })
          return yield* Result.match(ran, {
            onFailure: (failed) => Effect.fail(context.error("read.failed", failed.message, {})),
            onSuccess: (output) => Effect.succeed(Recall.splitAnswer(Option.filter(Option.flatMap(asked, (each) => Option.fromUndefinedOr(each.query)), Predicate.isString), output)),
          })
        }),
    })
    .pipe(Effect.orDie)

/** Takes the fork's two tools out of the catalog and adds sessions_search and sessions_read in their place; keeps them behind RAW. */
export const register = (ctx: Plugin.Context, idOf: IdOf, host: string, removed: RemovedAt) =>
  Effect.gen(function* () {
    const held: Held = { search: Option.none(), read: Option.none() }
    yield* decideIndex(ctx)
    const remembered = new Map<string, number>()
    yield* ctx.tool.transform((editor) => {
      const search = Option.map(forkTool(editor, "search"), (tool): Info => ({ ...tool }))
      // Whatever takes one of the pair away, the fork's own search never answers a model with more than the caller reads.
      if (Option.isSome(search)) editor.update(search.value.id, (tool) => Object.assign(tool, { execute: narrowed(search.value, remembered) }))
      const read = forkTool(editor, "read")
      if (Option.isNone(search) || Option.isNone(read)) return
      held.search = search
      held.read = read
      editor.remove(search.value.id)
      editor.remove(read.value.id)
      editor.add(searchTool(ctx, idOf, host, search.value, read.value))
      editor.add(readTool(ctx, idOf, host, read.value, removed))
    })
    yield* registerRaw(ctx, held)
  })

/**
 * How a derived checkpoint begins (mods/orchestrate/checkpoint.ts, its cursor line): one already says that
 * sessions_read() with no arguments reads the turns before it, so its session is not told again.
 */
export const DERIVED_CHECKPOINT = "Checkpoint of "

/** After each compaction, a session offered sessions_read is told its earlier turns are one call away, unless its checkpoint is derived and says so. */
export const tellCompacted = (ctx: Plugin.Context, idOf: IdOf) =>
  ctx.event.subscribe({ types: ["session.compaction.ended"] }).pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        if (event.data.text.startsWith(DERIVED_CHECKPOINT)) return
        const tools = yield* ctx.tool.list()
        if (!tools.some((tool) => tool.name === Recall.SESSIONS_READ)) return
        const sessionID = sessionIdOf(idOf)(event.data.sessionID)
        if (Option.isNone(sessionID)) return
        const session = yield* ctx.session.get({ sessionID: sessionID.value })
        if (session.location.directory !== ctx.location.directory) return
        yield* ctx.session.synthetic({
          sessionID: sessionID.value,
          text: Recall.CHECKPOINT_NOTE,
          description: Recall.CHECKPOINT_DESCRIPTION,
          delivery: "steer",
          resume: false,
        })
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("memory: could not tell a compacted session its turns are one call away", { cause }))),
    ),
  )