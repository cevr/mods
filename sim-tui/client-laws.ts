// The client laws: what the server double (server.ts) does for the TUI, each
// stated as a law a server must keep, run on the double (client-laws.test.ts)
// and on real OpenCode (tests/client-laws.test.ts) through one `LawServer`
// shape. Every route the double serves (`SERVED`) and every event kind it may
// send (`EVENTS`) is named by a law (`ROUTES`, `KINDS`); client-laws.test.ts
// fails on one no law names.
//
// A law runs on a fresh root session, through HTTP-shaped calls and the events
// the server sent since the law began. Its scripted model answers as the real
// scenarios' does: a prompt containing `stall` streams `Working on it` and
// holds; `spawn` starts one background worker; `shell` runs one command to its
// end; `in parts` streams a text, a thought, a command, a thought and a text in one
// message; anything else answers `Done.`.
import { Array as Arr, Data, Effect, Option, Schema } from "effect"
import type { EventKind, ModelRef, SERVED } from "./server.ts"

export type Route = (typeof SERVED)[number]

/** One call's answer: its status and its JSON body (none for 204). */
export interface Answer {
  readonly status: number
  readonly body: Option.Option<unknown>
}

/** An event the server sent: its kind and its data. */
export interface Sent {
  readonly type: string
  readonly data: unknown
}

/** A JSON body a law sends. */
export interface Payload {
  readonly [key: string]: string | number | boolean | Payload | ReadonlyArray<string | Payload>
}

/** A call a law makes: its method, its path and its JSON body, if it has one. */
export interface Call {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE"
  readonly path: string
  readonly body: Option.Option<Payload>
}

/** A server could not be reached, or answered what no law can read. */
export class LawServerError extends Data.TaggedError("LawServerError")<{ readonly message: string; readonly cause?: unknown }> {}

/** A server under the laws: the double, or real OpenCode. */
export interface LawServer {
  /** A root session, idle and empty. */
  readonly session: Effect.Effect<string, LawServerError>
  readonly call: (call: Call) => Effect.Effect<Answer, LawServerError>
  /** Every event sent since the server started, in order. */
  readonly sent: Effect.Effect<ReadonlyArray<Sent>>
  /** Lets the server finish what it does (the double's queued events; the real server's run). */
  readonly settle: Effect.Effect<void>
  /** The model a new session runs on. */
  readonly model: ModelRef
}

export interface Law {
  readonly name: string
  readonly routes: ReadonlyArray<Route>
  readonly kinds: ReadonlyArray<EventKind>
  /** The law's failures on `server`, empty when it holds. */
  readonly run: (server: LawServer) => Effect.Effect<ReadonlyArray<string>, LawServerError>
}

const get = (path: string): Call => ({ method: "GET", path, body: Option.none() })
const post = (path: string, body: Payload = {}): Call => ({ method: "POST", path, body: Option.some(body) })

const prompt = (server: LawServer, sessionID: string, text: string, delivery: "steer" | "queue" = "steer") =>
  server.call(post(`/api/session/${sessionID}/prompt`, { text, files: [], agents: [], delivery }))

const EventData = Schema.Struct({ sessionID: Schema.optional(Schema.String), parentID: Schema.optional(Schema.String) })
/** What an event's data says about its session, as far as a law reads it. */
const dataOf = (event: Sent) => Option.getOrElse(Schema.decodeUnknownOption(EventData)(event.data), () => ({ sessionID: "", parentID: "" }))

/** The kinds of the events about `sessionID` sent after the first `from`. */
const kindsOf = (server: LawServer, sessionID: string, from = 0) =>
  Effect.map(server.sent, (sent) =>
    sent
      .slice(from)
      .filter((event) => dataOf(event).sessionID === sessionID)
      .map((event) => event.type),
  )

/** Each of `want` not found in `kinds` in that order, as a failure. */
const inOrder = (kinds: ReadonlyArray<string>, want: ReadonlyArray<string>) => {
  const state = { at: 0 }
  return want.flatMap((kind) => {
    const found = kinds.indexOf(kind, state.at)
    if (found < 0) return [`no ${kind} after ${kinds.slice(0, state.at).at(-1) ?? "the start"} (sent: ${kinds.join(", ")})`]
    state.at = found + 1
    return []
  })
}

const expectStatus = (what: string, answer: Answer, status: number) => {
  if (answer.status === status) return []
  return [`${what}: status ${answer.status}, not ${status} (${shown(answer)})`]
}

const Json = Schema.fromJsonString(Schema.Unknown)
/** An answer's body read as `schema`; none when it is not one. */
const read = <S extends Schema.Decoder<unknown>>(schema: S, answer: Answer) => Option.flatMap(answer.body, Schema.decodeUnknownOption(schema))
const shown = (answer: Answer) => Schema.encodeSync(Json)(Option.getOrElse(answer.body, () => ""))

const MessageList = Schema.Struct({ data: Schema.Array(Schema.Struct({ type: Schema.String, id: Schema.String })) })
const PromptPage = Schema.Struct({
  data: Schema.Array(Schema.Struct({ type: Schema.String, id: Schema.String, text: Schema.optional(Schema.String) })),
  // Real OpenCode answers a page with no messages `next: null`.
  cursor: Schema.Struct({ next: Schema.optional(Schema.NullOr(Schema.String)) }),
})
const Outline = Schema.Struct({
  data: Schema.Array(Schema.Struct({ type: Schema.String, id: Schema.String, summary: Schema.optional(Schema.String) })),
})
const Active = Schema.Struct({ data: Schema.Record(Schema.String, Schema.Unknown) })
const Interrupted = Schema.Struct({ interrupted: Schema.Literal(true) })
const Item = Schema.Struct({ data: Schema.Struct({ id: Schema.String }) })
const Inbox = Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String, delivery: Schema.String })) })
const Held = Schema.Struct({ data: Schema.Struct({ metadata: Schema.Struct({ law: Schema.Struct({ batches: Schema.Array(Schema.String) }) }) }) })
const Idle = Schema.Struct({ data: Schema.Struct({ time: Schema.Struct({ idle: Schema.optional(Schema.Number) }) }) })
const Ended = Schema.Struct({ data: Schema.Struct({ outcome: Schema.optional(Schema.String) }) })
const ShellCreated = Schema.Struct({
  type: Schema.Literal("shell.created"),
  data: Schema.Struct({ info: Schema.Struct({ id: Schema.String, metadata: Schema.Struct({ sessionID: Schema.optional(Schema.String) }) }) }),
})
const ShellExited = Schema.Struct({ type: Schema.Literal("shell.exited"), data: Schema.Struct({ id: Schema.String, status: Schema.String, exit: Schema.optional(Schema.Number) }) })
const ToolProgress = Schema.Struct({
  type: Schema.Literal("session.tool.progress"),
  data: Schema.Struct({ sessionID: Schema.String, metadata: Schema.Struct({ shellID: Schema.optional(Schema.String) }) }),
})
const ToolSuccess = Schema.Struct({
  type: Schema.Literal("session.tool.success"),
  data: Schema.Struct({
    sessionID: Schema.String,
    content: Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) })),
    metadata: Schema.Struct({ id: Schema.optional(Schema.String), exit: Schema.optional(Schema.Number), status: Schema.optional(Schema.String) }),
  }),
})
/** A text's or a thought's event: the message it is of, and its ordinal there. */
const PartEvent = Schema.Struct({
  type: Schema.Literals(["session.text.started", "session.text.delta", "session.text.ended", "session.reasoning.started", "session.reasoning.delta"]),
  data: Schema.Struct({ sessionID: Schema.String, assistantMessageID: Schema.String, ordinal: Schema.Number }),
})
const JobInfo = Schema.Struct({ kind: Schema.String, id: Schema.String, sessionID: Schema.String, status: Schema.String, childSessionID: Schema.optional(Schema.String) })
const JobUpdated = Schema.Struct({ type: Schema.Literal("experimental.job.updated"), data: Schema.Struct({ info: JobInfo }) })
const JobList = Schema.Struct({ data: Schema.Array(JobInfo) })
const ShellList = Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String })) })
const toJsonText = Schema.encodeSync(Json)
const Unavailable = Schema.Struct({ _tag: Schema.Literal("RpcError"), type: Schema.Literal("rpc.unavailable") })
const Goal = Schema.Struct({ output: Schema.Null })
const FormMade = Schema.Struct({ data: Schema.Struct({ id: Schema.String, sessionID: Schema.String }) })
const FormCreated = Schema.Struct({ type: Schema.Literal("form.created"), data: Schema.Struct({ form: Schema.Struct({ id: Schema.String, sessionID: Schema.String }) }) })
const FamilyForms = Schema.Struct({ data: Schema.Struct({ forms: Schema.Array(Schema.Struct({ id: Schema.String })) }) })
const SessionForms = Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) })

/** The ids of the session's messages of `type`. */
const messagesOf = (server: LawServer, sessionID: string, type: string) =>
  Effect.map(server.call(get(`/api/session/${sessionID}/message`)), (answer) =>
    Option.match(read(MessageList, answer), {
      onNone: () => [],
      onSome: (list) => list.data.filter((message) => message.type === type).map((message) => message.id),
    }),
  )

/** A session with a run that stalls, and a second prompt queued behind it: the session and the queued item. */
const queuedBehindStall = (server: LawServer) =>
  Effect.gen(function* () {
    const sessionID = yield* server.session
    yield* prompt(server, sessionID, "stall here")
    yield* server.settle
    const queued = yield* prompt(server, sessionID, "Also update the docs.", "queue")
    yield* server.settle
    return { sessionID, queued, item: Option.match(read(Item, queued), { onNone: () => "", onSome: (found) => found.data.id }) }
  })

/** What is wrong with the session's shell call's answer: the handle's header and the output, the handle in its metadata. */
const shellAnswerFailures = (sent: ReadonlyArray<Sent>, sessionID: string, shellID: string) => {
  const success = sent.flatMap((event) => Option.toArray(Schema.decodeUnknownOption(ToolSuccess)(event))).filter((event) => event.data.sessionID === sessionID)
  const content = success[0]?.data.content ?? []
  const metadata = success[0]?.data.metadata ?? {}
  const header = content[0]?.text ?? ""
  const output = content[1]?.text ?? ""
  return [
    ...[`the answer's header: ${header}`].filter(() => !header.startsWith(`${shellID} · exited 0 · `)),
    ...[`the answer's output: ${output}`].filter(() => output.trim() !== "ok"),
    ...[`the answer's metadata: ${toJsonText(metadata)}`].filter(() => metadata.id !== shellID || metadata.exit !== 0 || metadata.status !== "completed"),
  ]
}

/** The parts of the `in parts` answer as a server numbers them, the command between the thoughts left out. */
const PARTS = "text 0, reasoning 0, reasoning 1, text 1"

export const LAWS: ReadonlyArray<Law> = [
  {
    name: "a prompt to an idle session runs: it is enqueued, the run starts and takes it, a step streams its text and ends, the run succeeds, and the transcript holds both messages",
    routes: ["session.prompt", "session.messages", "session.message", "session.get", "session.list", "session.active", "session.wait"],
    kinds: [
      "session.inbox.enqueued",
      "session.inbox.delivered",
      "session.execution.started",
      "session.step.started",
      "session.step.first-token",
      "session.text.started",
      "session.text.delta",
      "session.text.ended",
      "session.step.streamed",
      "session.step.ended",
      "session.execution.succeeded",
      "session.renamed",
    ],
    run: (server) =>
      Effect.gen(function* () {
        const sessionID = yield* server.session
        const sent = yield* prompt(server, sessionID, "Answer briefly.")
        yield* server.settle
        const failures = [
          ...expectStatus("prompt", sent, 200),
          ...inOrder(yield* kindsOf(server, sessionID), [
            "session.inbox.enqueued",
            "session.execution.started",
            "session.inbox.delivered",
            "session.step.started",
            "session.text.delta",
            "session.text.ended",
            "session.step.ended",
            "session.execution.succeeded",
          ]),
        ]
        const messages = yield* server.call(get(`/api/session/${sessionID}/message`))
        const types = Option.match(read(MessageList, messages), { onNone: () => [], onSome: (list) => list.data.map((message) => message.type) })
        // The real transcript holds more kinds (its idle marker); the law reads the two the TUI draws.
        if (types.filter((type) => type === "user" || type === "assistant").toSorted().join(",") !== "assistant,user") failures.push(`messages: ${shown(messages)}`)
        for (const id of yield* messagesOf(server, sessionID, "assistant"))
          failures.push(...expectStatus("message", yield* server.call(get(`/api/session/${sessionID}/message/${id}`)), 200))
        const info = yield* server.call(get(`/api/session/${sessionID}`))
        failures.push(...expectStatus("get", info, 200))
        // The session says how its last run ended (a subagent's dock row reads it).
        if (!Option.exists(read(Ended, info), (found) => found.data.outcome === "succeeded")) failures.push(`outcome: ${shown(info)}`)
        failures.push(...expectStatus("list", yield* server.call(get("/api/session")), 200))
        const active = yield* server.call(get("/api/session/active"))
        if (Option.exists(read(Active, active), (found) => sessionID in found.data)) failures.push("active: the idle session is listed")
        failures.push(...expectStatus("wait on an idle session", yield* server.call(post(`/api/experimental/session/${sessionID}/wait`)), 204))
        return failures
      }),
  },
  {
    name: "a message's texts and thoughts are each numbered from 0 in their own order, calls counted in neither, on every event of the part",
    routes: [],
    kinds: ["session.text.started", "session.text.delta", "session.text.ended", "session.reasoning.started", "session.reasoning.delta"],
    run: (server) =>
      Effect.gen(function* () {
        const sessionID = yield* server.session
        yield* prompt(server, sessionID, "Answer in parts.")
        yield* server.settle
        const sent = (yield* server.sent).flatMap((event) => Option.toArray(Schema.decodeUnknownOption(PartEvent)(event))).filter((event) => event.data.sessionID === sessionID)
        const first = sent[0]?.data.assistantMessageID
        const own = sent.filter((event) => event.data.assistantMessageID === first)
        const numbered = (kinds: ReadonlyArray<string>) => Arr.dedupeAdjacent(own.filter((event) => kinds.includes(event.type)).map((event) => `${event.type.split(".")[1]} ${event.data.ordinal}`)).join(", ")
        const started = numbered(["session.text.started", "session.reasoning.started"])
        const pieces = numbered(["session.text.delta", "session.reasoning.delta"])
        const ended = numbered(["session.text.ended"]).split(", ").at(-1)
        return [
          ...[`started: ${started}`].filter(() => started !== PARTS),
          ...[`pieces: ${pieces}`].filter(() => pieces !== PARTS),
          ...[`the last text's end: ${ended}`].filter(() => ended !== "text 1"),
        ]
      }),
  },
  {
    name: "an interrupt ends a running step: the step fails aborted, the run is interrupted, and the answer says it interrupted",
    routes: ["session.interrupt"],
    kinds: ["session.step.failed", "session.execution.interrupted", "session.tool.failed", "session.reasoning.started", "session.reasoning.delta"],
    run: (server) =>
      Effect.gen(function* () {
        const sessionID = yield* server.session
        yield* prompt(server, sessionID, "stall here")
        yield* server.settle
        const from = (yield* server.sent).length
        const answer = yield* server.call(post(`/api/session/${sessionID}/interrupt`))
        yield* server.settle
        const failures = [...expectStatus("interrupt", answer, 200)]
        if (Option.isNone(read(Interrupted, answer))) failures.push(`interrupt answered ${shown(answer)}`)
        failures.push(...inOrder(yield* kindsOf(server, sessionID, from), ["session.step.failed", "session.execution.interrupted"]))
        return failures
      }),
  },
  {
    name: "a prompt sent while a run works waits in the inbox; taking it back cancels it and says so",
    routes: ["session.inbox.list", "session.inbox.cancel"],
    kinds: ["session.inbox.cancelled"],
    run: (server) =>
      Effect.gen(function* () {
        const { sessionID, item } = yield* queuedBehindStall(server)
        const listed = yield* server.call(get(`/api/session/${sessionID}/inbox`))
        const failures = [...expectStatus("inbox", listed, 200)]
        if (!Option.exists(read(Inbox, listed), (inbox) => inbox.data.some((each) => each.id === item))) failures.push(`inbox: ${shown(listed)}`)
        failures.push(...expectStatus("cancel", yield* server.call({ method: "DELETE", path: `/api/session/${sessionID}/inbox/${item}`, body: Option.none() }), 204))
        yield* server.settle
        failures.push(...inOrder(yield* kindsOf(server, sessionID), ["session.inbox.enqueued", "session.inbox.cancelled"]))
        return failures
      }),
  },
  {
    name: "a queued prompt switched to steer says so and is delivered; switching an item the inbox does not hold fails 409",
    routes: ["session.inbox.update"],
    kinds: ["session.inbox.delivery.changed"],
    run: (server) =>
      Effect.gen(function* () {
        const { sessionID, item } = yield* queuedBehindStall(server)
        const path = `/api/session/${sessionID}/inbox/${item}`
        const from = (yield* server.sent).length
        const failures = [...expectStatus("steer", yield* server.call({ method: "PATCH", path, body: Option.some({ delivery: "steer" }) }), 204)]
        yield* server.settle
        failures.push(...inOrder(yield* kindsOf(server, sessionID, from), ["session.inbox.delivery.changed"]))
        const missing = yield* server.call({ method: "PATCH", path: `/api/session/${sessionID}/inbox/msg_missing`, body: Option.some({ delivery: "steer" }) })
        failures.push(...expectStatus("an item the inbox does not hold", missing, 409))
        return failures
      }),
  },
  {
    name: "an undo stages a revert and says so; committing it says so",
    routes: ["session.revert.stage", "session.revert.commit"],
    kinds: ["session.revert.staged", "session.revert.committed"],
    run: (server) =>
      Effect.gen(function* () {
        const sessionID = yield* server.session
        yield* prompt(server, sessionID, "Answer briefly.")
        yield* server.settle
        const user = Arr.head(yield* messagesOf(server, sessionID, "user"))
        const failures = [
          ...expectStatus("stage", yield* server.call(post(`/api/session/${sessionID}/revert/stage`, { messageID: Option.getOrElse(user, () => "") })), 200),
          ...expectStatus("commit", yield* server.call(post(`/api/session/${sessionID}/revert/commit`)), 204),
        ]
        yield* server.settle
        failures.push(...inOrder(yield* kindsOf(server, sessionID), ["session.revert.staged", "session.revert.committed"]))
        return failures
      }),
  },
  {
    name: "a session made with no agent or model of its own says so at its first agent switch and its first model switch; then a switch to the model it has says nothing",
    routes: ["session.switchAgent", "session.switchModel"],
    kinds: ["session.agent.selected", "session.model.selected"],
    run: (server) =>
      Effect.gen(function* () {
        const sessionID = yield* server.session
        yield* server.settle
        const agent = post(`/api/session/${sessionID}/agent`, { agent: "plan" })
        const model = post(`/api/session/${sessionID}/model`, { model: server.model })
        const from = (yield* server.sent).length
        // A new session has no agent or model of its own: the first switch to either sets it, and says so.
        const failures = [...expectStatus("other agent", yield* server.call(agent), 204), ...expectStatus("a model", yield* server.call(model), 204)]
        yield* server.settle
        failures.push(...inOrder(yield* kindsOf(server, sessionID, from), ["session.agent.selected", "session.model.selected"]))
        const again = (yield* server.sent).length
        failures.push(...expectStatus("same agent", yield* server.call(agent), 204), ...expectStatus("same model", yield* server.call(model), 204))
        yield* server.settle
        const said = yield* kindsOf(server, sessionID, again).pipe(Effect.map((kinds) => kinds.join(",")))
        // A switch to the agent it now runs as says nothing since the fork's upstream merge of c18c9236f7
        // ("skip selecting the agent a session already runs as"); the fork before it says so at every agent
        // switch. Both pass until the installed fork carries it; then only "".
        if (said !== "" && said !== "session.agent.selected") failures.push(`the switches to the same said: ${said}, not nothing (nor, before c18c9236f7, session.agent.selected alone)`)
        return failures
      }),
  },
  {
    name: "a session's metadata set by an update says so, and the session reads it back",
    routes: ["session.update"],
    kinds: ["session.metadata.updated"],
    run: (server) =>
      Effect.gen(function* () {
        const sessionID = yield* server.session
        const from = (yield* server.sent).length
        const metadata = { law: { batches: ["b"] } }
        const failures = [...expectStatus("update", yield* server.call({ method: "PATCH", path: `/api/session/${sessionID}`, body: Option.some({ metadata }) }), 204)]
        yield* server.settle
        failures.push(...inOrder(yield* kindsOf(server, sessionID, from), ["session.metadata.updated"]))
        const held = Option.map(read(Held, yield* server.call(get(`/api/session/${sessionID}`))), (found) => found.data.metadata.law.batches)
        if (!Option.exists(held, (batches) => batches.join() === "b")) failures.push(`the session reads back ${Option.getOrElse(Option.map(held, (batches) => `[${batches.join()}]`), () => "no such metadata")}, not its metadata's [b]`)
        return failures
      }),
  },
  {
    name: "viewing a session's idle says so once, never for an idle it has not had",
    routes: ["session.view"],
    kinds: ["session.viewed"],
    run: (server) =>
      Effect.gen(function* () {
        const sessionID = yield* server.session
        yield* prompt(server, sessionID, "Answer briefly.")
        yield* server.settle
        const info = yield* server.call(get(`/api/session/${sessionID}`))
        const idle = Option.getOrElse(
          Option.flatMap(read(Idle, info), (found) => Option.fromUndefinedOr(found.data.time.idle)),
          () => 0,
        )
        const from = (yield* server.sent).length
        const view = (at: number) => server.call(post(`/api/session/${sessionID}/view`, { idle: at }))
        const failures = [
          ...expectStatus("view past the idle", yield* view(idle + 60_000), 204),
          ...expectStatus("view", yield* view(idle), 204),
          ...expectStatus("view again", yield* view(idle), 204),
        ]
        yield* server.settle
        const viewed = (yield* kindsOf(server, sessionID, from)).filter((kind) => kind === "session.viewed")
        if (viewed.length !== 1) failures.push(`viewed ${viewed.length} times`)
        return failures
      }),
  },
  {
    name: "a background subagent call creates its child session and completes at once, the child running",
    routes: ["session.family.request.list"],
    kinds: ["session.created", "session.tool.input.started", "session.tool.input.ended", "session.tool.called", "session.tool.progress", "session.tool.success"],
    run: (server) =>
      Effect.gen(function* () {
        const sessionID = yield* server.session
        yield* prompt(server, sessionID, "spawn a worker")
        yield* server.settle
        const failures = inOrder(yield* kindsOf(server, sessionID), ["session.tool.input.started", "session.tool.called", "session.tool.success"])
        const created = (yield* server.sent).filter((event) => event.type === "session.created" && dataOf(event).parentID === sessionID)
        if (created.length !== 1) failures.push(`${created.length} children created`)
        failures.push(...expectStatus("family requests", yield* server.call(get(`/api/session/${sessionID}/family/request`)), 200))
        return failures
      }),
  },
  {
    name: "a session lists no background job until a background subagent starts; then its child is a running subagent job of the session, announced experimental.job.updated and listed with the session's descendants",
    routes: ["job.list"],
    kinds: ["experimental.job.updated"],
    run: (server) =>
      Effect.gen(function* () {
        const sessionID = yield* server.session
        // As the TUI asks when a session loads (packages/tui session/index.tsx, data.job.sync).
        const path = `/api/experimental/job?sessionID=${sessionID}&descendants=true&status=running`
        const before = yield* server.call(get(path))
        const failures = [...expectStatus("job list", before, 200)]
        if (!Option.exists(read(JobList, before), (found) => found.data.length === 0)) failures.push(`a fresh session's jobs: ${shown(before)}`)
        const from = (yield* server.sent).length
        yield* prompt(server, sessionID, "spawn a worker")
        yield* server.settle
        const sent = (yield* server.sent).slice(from)
        const childID = Option.getOrElse(
          Option.flatMap(
            Arr.findFirst(sent, (event) => event.type === "session.created" && dataOf(event).parentID === sessionID),
            (event) => Option.fromUndefinedOr(dataOf(event).sessionID),
          ),
          () => "",
        )
        const updates = sent.flatMap((event) => Option.toArray(Schema.decodeUnknownOption(JobUpdated)(event))).map((event) => event.data.info)
        const own = (info: typeof JobInfo.Type) => info.kind === "subagent" && info.sessionID === sessionID && info.childSessionID === childID
        if (childID === "" || !updates.some((info) => own(info) && info.status === "running")) failures.push(`no running job announced for the child ${childID}: ${updates.map((info) => toJsonText(info)).join(", ")}`)
        const after = yield* server.call(get(path))
        failures.push(...expectStatus("job list after the spawn", after, 200))
        if (!Option.exists(read(JobList, after), (found) => found.data.filter(own).length === 1)) failures.push(`the session's jobs after the spawn: ${shown(after)}`)
        return failures
      }),
  },
  {
    name: "a shell call runs its command to its end: the registry lists it and says it exited, the call names it as it starts, and its answer carries the handle's header and the output",
    routes: ["shell.list"],
    kinds: ["shell.created", "shell.exited", "session.tool.progress", "session.tool.success"],
    run: (server) =>
      Effect.gen(function* () {
        const sessionID = yield* server.session
        yield* prompt(server, sessionID, "run a shell")
        yield* server.settle
        const failures = inOrder(yield* kindsOf(server, sessionID), ["session.tool.called", "session.tool.progress", "session.tool.success"])
        const sent = yield* server.sent
        const created = sent.flatMap((event) => Option.toArray(Schema.decodeUnknownOption(ShellCreated)(event)))
        const own = created.filter((event) => event.data.info.metadata.sessionID === sessionID).map((event) => event.data.info.id)
        if (own.length !== 1) failures.push(`${own.length} shells created for the session`)
        const shellID = own[0] ?? ""
        const exited = sent.flatMap((event) => Option.toArray(Schema.decodeUnknownOption(ShellExited)(event))).filter((event) => event.data.id === shellID)
        if (!exited.some((event) => event.data.status === "exited" && event.data.exit === 0)) failures.push(`shell.exited: ${exited.map((event) => toJsonText(event)).join(", ")}`)
        const progress = sent.flatMap((event) => Option.toArray(Schema.decodeUnknownOption(ToolProgress)(event))).filter((event) => event.data.sessionID === sessionID)
        if (!progress.some((event) => event.data.metadata.shellID === shellID)) failures.push(`progress names no shell ${shellID}: ${progress.map((event) => toJsonText(event)).join(", ")}`)
        failures.push(...shellAnswerFailures(sent, sessionID, shellID))
        // The registry lists the ended foreground shell no more, even asked for the exited ones (as real OpenCode answers).
        const listed = (answer: Answer) => Option.match(read(ShellList, answer), { onNone: () => [], onSome: (found) => found.data.filter((info) => info.id === shellID).map((info) => info.status) })
        const running = yield* server.call(get("/api/shell"))
        const all = yield* server.call(get("/api/shell?exited=true"))
        failures.push(...expectStatus("shell list", running, 200), ...expectStatus("shell list with the exited", all, 200))
        if (listed(running).length !== 0) failures.push(`the shell list holds the ended shell: ${shown(running)}`)
        if (listed(all).length !== 0) failures.push(`the shell list with the exited holds the ended foreground shell: ${shown(all)}`)
        return failures
      }),
  },
  {
    name: "a session's outline names its messages oldest first without their bodies, a prompt by its first line and a step by its reply's first sentence; after one, only those that follow",
    routes: ["session.outline"],
    kinds: [],
    run: (server) =>
      Effect.gen(function* () {
        const sessionID = yield* server.session
        yield* prompt(server, sessionID, "Answer briefly.\nNothing more.")
        yield* server.settle
        const whole = yield* server.call(get(`/api/session/${sessionID}/outline`))
        const failures = [...expectStatus("outline", whole, 200)]
        // The real transcript holds more kinds (its idle marker); the law reads the two the TUI's map draws.
        const drawn = (answer: Answer) =>
          Option.match(read(Outline, answer), {
            onNone: () => [],
            onSome: (found) => found.data.filter((entry) => entry.type === "user" || entry.type === "assistant"),
          })
        const entries = drawn(whole)
        const said = entries.map((entry) => `${entry.type}: ${entry.summary ?? ""}`).join(" | ")
        if (said !== "user: Answer briefly. | assistant: Done.") failures.push(`outline: ${shown(whole)}`)
        const first = entries[0]?.id ?? ""
        const rest = yield* server.call(get(`/api/session/${sessionID}/outline?after=${first}`))
        failures.push(...expectStatus("outline after", rest, 200))
        if (drawn(rest).map((entry) => entry.type).join(",") !== "assistant") failures.push(`outline after the prompt: ${shown(rest)}`)
        // A page back from a message: the newest of the ones before it, still oldest first.
        const last = entries.at(-1)?.id ?? ""
        const back = yield* server.call(get(`/api/session/${sessionID}/outline?before=${last}&limit=1`))
        failures.push(...expectStatus("outline before", back, 200))
        if (drawn(back).map((entry) => entry.id).join(",") !== first) failures.push(`outline before the reply: ${shown(back)}`)
        return failures
      }),
  },
  {
    name: "a session's prompts list apart from its other messages, newest first, a page at a time by the cursor, until a page comes back empty",
    routes: ["session.messages"],
    kinds: [],
    run: (server) =>
      Effect.gen(function* () {
        const sessionID = yield* server.session
        yield* prompt(server, sessionID, "First prompt.")
        yield* server.settle
        yield* prompt(server, sessionID, "Second prompt.")
        yield* server.settle
        const page = (query: string) => server.call(get(`/api/session/${sessionID}/message?${query}`))
        const said = (answer: Answer) =>
          Option.match(read(PromptPage, answer), { onNone: () => "unreadable", onSome: (found) => found.data.map((message) => `${message.type}: ${message.text ?? ""}`).join(" | ") })
        const next = (answer: Answer) => Option.match(read(PromptPage, answer), { onNone: () => "", onSome: (found) => found.cursor.next ?? "" })
        const failures: Array<string> = []
        const newest = yield* page("type=user&order=desc&limit=1")
        failures.push(...expectStatus("prompts, newest page", newest, 200))
        if (said(newest) !== "user: Second prompt.") failures.push(`the newest prompt: ${shown(newest)}`)
        const older = yield* page(`type=user&limit=1&cursor=${next(newest)}`)
        failures.push(...expectStatus("prompts, the page after", older, 200))
        if (said(older) !== "user: First prompt.") failures.push(`the prompt before it: ${shown(older)}`)
        const end = yield* page(`type=user&limit=1&cursor=${next(older)}`)
        failures.push(...expectStatus("prompts, past the first", end, 200))
        if (said(end) !== "") failures.push(`past the session's first prompt: ${shown(end)}`)
        return failures
      }),
  },
  {
    name: "the catalog lists the agents, the models and the providers, and the server says its version",
    routes: ["agent.list", "model.list", "provider.list", "server.info"],
    kinds: [],
    run: (server) =>
      Effect.forEach(["/api/agent", "/api/model", "/api/provider", "/api/info"], (path) => Effect.map(server.call(get(path)), (answer) => expectStatus(path, answer, 200))).pipe(
        Effect.map((each) => each.flat()),
      ),
  },
  {
    name: "a form made in a session is answered with its id, announced form.created, and listed with the session's family requests and its pending forms",
    routes: ["session.form.create", "session.form.list"],
    kinds: ["form.created"],
    run: (server) =>
      Effect.gen(function* () {
        const sessionID = yield* server.session
        const made = yield* server.call(post(`/api/session/${sessionID}/form`, { title: "Which port?", fields: [{ key: "port", type: "string", title: "Which port?" }] }))
        yield* server.settle
        const failures = [...expectStatus("form create", made, 200)]
        const formID = Option.match(read(FormMade, made), { onNone: () => "", onSome: (found) => found.data.id })
        if (!formID.startsWith("frm_") || !Option.exists(read(FormMade, made), (found) => found.data.sessionID === sessionID)) failures.push(`form create answered ${shown(made)}`)
        const announced = (yield* server.sent).flatMap((event) => Option.toArray(Schema.decodeUnknownOption(FormCreated)(event))).filter((event) => event.data.form.id === formID)
        if (announced.length !== 1 || announced[0]?.data.form.sessionID !== sessionID) failures.push(`${announced.length} form.created for ${formID}`)
        const requests = yield* server.call(get(`/api/session/${sessionID}/family/request`))
        if (!Option.exists(read(FamilyForms, requests), (found) => found.data.forms.some((form) => form.id === formID))) failures.push(`family requests: ${shown(requests)}`)
        const pending = yield* server.call(get(`/api/session/${sessionID}/form`))
        if (!Option.exists(read(SessionForms, pending), (found) => found.data.some((form) => form.id === formID))) failures.push(`pending forms: ${shown(pending)}`)
        return failures
      }),
  },
  {
    name: "an RPC to a plugin the server has not loaded fails 400 rpc.unavailable; the goal RPC answers no goal",
    routes: ["rpc.call"],
    kinds: [],
    run: (server) =>
      Effect.gen(function* () {
        const sessionID = yield* server.session
        const missing = yield* server.call(post("/api/rpc/dotfiles-opencode.wake/pending", { input: { sessionIDs: [sessionID] } }))
        const goal = yield* server.call(post("/api/rpc/opencode.goal/get", { input: { sessionID } }))
        const failures = [...expectStatus("missing RPC", missing, 400), ...expectStatus("goal", goal, 200)]
        if (Option.isNone(read(Unavailable, missing))) failures.push(`missing RPC answered ${shown(missing)}`)
        if (Option.isNone(read(Goal, goal))) failures.push(`goal answered ${shown(goal)}`)
        return failures
      }),
  },
]

/** The routes the laws name, and the event kinds. */
export const ROUTES = new Set(LAWS.flatMap((law) => law.routes))
export const KINDS = new Set(LAWS.flatMap((law) => law.kinds))

/** A law's outcome line in a real run's result: `kept` or the failures, by its name. */
export const Outcome = Schema.Struct({ name: Schema.String, failures: Schema.Array(Schema.String) })
export const Result = Schema.fromJsonString(Schema.Struct({ outcomes: Schema.Array(Outcome) }))
