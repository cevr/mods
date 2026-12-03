/**
 * Recall's wiring (@dotfiles/opencode-memory/recall): the fork's session search and read tools (flag `sqlite_fts`,
 * namespace `opencode.session`), taken out of the catalog and offered again as sessions_search and sessions_read,
 * which a kernel cell reaches as `tools.sessions_search` and `tools.sessions_read`. Each call reads the caller's and
 * the target's sessions (`ctx.session.get`, up the parents) for the scope rule, runs the fork's own `execute`, and
 * returns its answer narrowed, masked and capped. With the flag off the fork offers neither tool, and neither does
 * this. After a compaction a session that has sessions_read is told, in one line, that its earlier turns are one
 * call away.
 */
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Array as Arr, Boolean as Bool, Effect, Option, Schema, Stream } from "effect"
import * as Recall from "@dotfiles/opencode-memory/recall"

type Info = Tool.Info & { readonly id: string }
type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0]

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

const decodeSearch = Schema.decodeUnknownEffect(Recall.ForkSearch)
const decodeRead = Schema.decodeUnknownEffect(Recall.ForkRead)

/** The fork's search answer, decoded; an answer this wrapper does not read fails the call rather than pass unmasked. */
const runSearch = (tool: Info, input: Recall.ForkSearchInput, context: Tool.Context) =>
  tool.execute(input, context).pipe(Effect.flatMap((result) => decodeSearch(result.output).pipe(Effect.mapError(unread))))

/** The fork's read answer, decoded. */
const runRead = (tool: Info, input: Recall.ForkReadInput, context: Tool.Context) =>
  tool.execute(input, context).pipe(Effect.flatMap((result) => decodeRead(result.output).pipe(Effect.mapError(unread))))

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
 * withhold the same parts. A turn that cannot be read is left out, and its hit with it.
 */
const hitTurns = (read: Info, host: string, caller: Recall.SessionNode, answer: Recall.ForkSearch, keep: (sessionID: string) => boolean, grants: ReadonlyMap<string, Recall.Grant>, context: Tool.Context) =>
  Effect.map(
    Effect.forEach(
      Option.getOrElse(Option.fromUndefinedOr(answer.results), () => []).filter((result) => keep(result.sessionID)).flatMap((result) => result.matches.flatMap((hit) => Option.toArray(Option.map(Option.fromUndefinedOr(hit.messageID), (messageID) => ({ sessionID: result.sessionID, messageID }))))),
      ({ sessionID, messageID }) => {
        const full = Option.exists(Option.fromUndefinedOr(grants.get(sessionID)), (grant) => Recall.fullFor(grant, true)) || sessionID === caller.id
        return runRead(read, { sessionID, messageID, direction: "around", limit: 1, full }, context).pipe(
          Effect.map((answer) => Arr.findFirst(answer.messages, (message) => message.messageID === messageID).pipe(Option.map((message) => [`${sessionID}/${messageID}`, Recall.hitTurn(message, Recall.refOf(host, sessionID, Option.some(messageID)))] as const))),
          Effect.catchCause(() => Effect.succeedNone),
        )
      },
      { concurrency: 8 },
    ),
    (found) => new Map(found.flatMap(Option.toArray)),
  )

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
      const answer = yield* runSearch(fork, Recall.forkSearchInput(plan, input), context)
      const ids = [...(answer.results ?? []).map((row) => row.sessionID), ...(answer.sessions ?? []).map((row) => row.sessionID)]
      const grants = yield* grantsOf(ctx, idOf, caller, ids, Recall.Plan.$is("All")(plan))
      const keep = Recall.keeps(plan, (id) => Option.fromUndefinedOr(grants.get(id)))
      const turns = yield* hitTurns(read, host, caller, answer, keep, grants, context)
      const viewed = Recall.searchView(answer, {
        host,
        keep,
        offset: Option.getOrElse(Option.fromUndefinedOr(input.offset), () => 0),
        note: Option.none(),
        query: Option.getOrElse(Option.fromUndefinedOr(input.query), () => ""),
        turnOf: (sessionID, messageID) => Option.fromUndefinedOr(turns.get(`${sessionID}/${messageID}`)),
      })
      return { output: Recall.trim(viewed, plan, Option.fromUndefinedOr(input.limit)) }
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

/** The read tool over the fork's `read`. */
const readTool = (ctx: Plugin.Context, idOf: IdOf, host: string, fork: Info): Tool.Info => ({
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

/** The fork's tool named `name` in its namespace, as the catalog holds it. */
const forkTool = (editor: Editor, name: string): Option.Option<Info> =>
  Arr.findFirst(editor.list(), (tool) => tool.name === name && tool.options?.namespace === FORK_NAMESPACE)

/** Takes the fork's two tools out of the catalog and adds sessions_search and sessions_read in their place. */
export const register = (ctx: Plugin.Context, idOf: IdOf, host: string) =>
  ctx.tool.transform((editor) => {
    const search = forkTool(editor, "search")
    const read = forkTool(editor, "read")
    if (Option.isNone(search) || Option.isNone(read)) return
    editor.remove(search.value.id)
    editor.remove(read.value.id)
    editor.add(searchTool(ctx, idOf, host, search.value, read.value))
    editor.add(readTool(ctx, idOf, host, read.value))
  })

/** After each compaction, a session offered sessions_read is told its earlier turns are one call away. */
export const tellCompacted = (ctx: Plugin.Context, idOf: IdOf) =>
  ctx.event.subscribe({ types: ["session.compaction.ended"] }).pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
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
