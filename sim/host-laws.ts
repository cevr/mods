// The host laws: what OpenCode does for a plugin, each law over the plugin
// context's own operations, written once against the fork's `Plugin.Context`
// and run on both hosts by the law probe (sim/server.ts), a plugin that runs
// every law from inside the host. sim/host-laws.test.ts loads it into the
// world; tests/host-laws.test.ts into real OpenCode (tests/host-laws/real.ts), on a
// scripted model that answers as law-names.ts `answer` says.
//
// Every operation the world's context offers (context.ts OPERATIONS) is named
// by at least one law (sim/host-laws.test.ts holds that), so no world
// behaviour a plugin can reach stands without a law real OpenCode also passes.
//
// A law reads the host only through the context: what it answers, the events
// it publishes and the hooks it runs. The probe (`probeOf`) is made of the
// same: it counts each session's executions from the host's events and the
// model's requests from the `model.request` hook.
import { Integration, type Plugin, Tool } from "@opencode/plugin/effect"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Permission } from "@opencode/schema/permission"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { SessionID } from "@opencode/schema/session-id"
import { SessionMessage } from "@opencode/schema/session-message"
import { Skill } from "@opencode/schema/skill"
import { Array as Arr, Cause, Clock, Data, DateTime, Deferred, Effect, Exit, Fiber, Option, Ref, Schema, type Scope, Stream } from "effect"
import { envelopesOf } from "../mods/subagents/envelope.ts"
import { isAutomationTool } from "../mods/wake/automations.ts"
import type { OPERATIONS } from "./context.ts"
import { envelopesInJson } from "./envelopes.ts"
import {
  CLIENT,
  ELSEWHERE_FOLDER,
  KEPT_IN_SUMMARY,
  LAW,
  LAW_FOLDER,
  lawCall,
  LAW_KEY,
  LAW_LOGIN,
  LAW_MOVED,
  LAW_SOL,
  LAW_SHELL,
  LAW_SOCKET,
  RATE_LIMITED,
  REASONED,
  REFUSAL,
  REFUSED,
  REPAIRED,
  SPAWNED,
  SUMMARY,
  UNAUTHORIZED,
  USAGE_LIMITED,
} from "./law-names.ts"

/** The agents the laws define: one for the agent law, a subagent for the subagent laws, one with a small window. */
const LAW_AGENT = "law-agent"
const LAW_CHILD = "law-child"
const LAW_WINDOW = "law-window"
/**
 * The window law's compaction window, in tokens: under twice the 16k reserve, so its ceiling is 85% of it (85), which
 * a request on either host's law model passes (the world's answer reports 100 input tokens, real OpenCode's 1,010).
 */
const WINDOW_TOKENS = 100

/** A tool result's content as text, for a wrapper to put a line before it. */
const resultContent = (content: Tool.Result["content"]) => {
  if (Schema.is(Schema.String)(content)) return content
  const texts: Array<string> = []
  for (const part of content ?? []) if (part.type === "text") texts.push(part.text)
  return texts.join("\n")
}

export type Operation = (typeof OPERATIONS)[number]

/** A law broken: what was expected and what the host did. */
export class LawBroken extends Data.TaggedError("LawBroken")<{ readonly message: string }> {}

/** What a law reads beside the context's answers: the model's requests and when a session is at rest. */
export interface Probe {
  /** The model's requests so far, as the `model.request` hook saw them. */
  readonly requests: Effect.Effect<ReadonlyArray<{ readonly sessionID: string; readonly kind: string }>>
  /** Runs `action`, then waits until the session ran an execution after it and has none running. */
  readonly turn: <A, E>(sessionID: string, action: Effect.Effect<A, E>) => Effect.Effect<A, E | LawBroken>
  /** Asks the host's client to act (law-names.ts `CLIENT`); the law waits for what the host does after. */
  readonly client: (ask: ClientAsk) => Effect.Effect<void>
}

/** What a law asks the host's client to do. */
export const ClientAsk = Schema.Union([
  Schema.Struct({ action: Schema.Literal("archive"), sessionID: Schema.String }),
  Schema.Struct({ action: Schema.Literal("unarchive"), sessionID: Schema.String }),
  Schema.Struct({ action: Schema.Literal("form"), sessionID: Schema.String, key: Schema.String, value: Schema.String }),
  Schema.Struct({ action: Schema.Literal("cancel"), sessionID: Schema.String, inboxID: Schema.String }),
  Schema.Struct({ action: Schema.Literal("deliver"), sessionID: Schema.String, inboxID: Schema.String, delivery: Schema.Literals(["steer", "queue"]) }),
  Schema.Struct({ action: Schema.Literal("revert"), sessionID: Schema.String, messageID: Schema.String }),
  Schema.Struct({ action: Schema.Literal("credential") }),
  Schema.Struct({ action: Schema.Literal("forget"), shellID: Schema.String }),
])
export type ClientAsk = typeof ClientAsk.Type
const encodeAsk = Schema.encodeSync(Schema.fromJsonString(ClientAsk))

/** Waits until `holds` answers true, polling the host's clock; fails the law with `message` past 30 s. */
const waitFor = <E>(holds: Effect.Effect<boolean, E>, message: string) =>
  Effect.gen(function* () {
    for (let waited = 0; !(yield* holds); waited += 100) {
      if (waited > 30_000) return yield* Effect.fail(new LawBroken({ message }))
      yield* Effect.sleep("100 millis")
    }
  })

/** The tool the automation law's row calls. */
const LAW_AUTOMATION_TOOL = "law_automation_note"

const STOP_WITNESS_DEADLINE = "10 seconds"
const readStopReply = Schema.decodeUnknownEffect(Schema.Struct({ interrupted: Schema.Boolean }))

export interface Law {
  readonly name: string
  readonly operations: ReadonlyArray<Operation>
  readonly check: (ctx: Plugin.Context, probe: Probe) => Effect.Effect<void, unknown, Scope.Scope>
}

/** Fails the law with `message` unless `holds`. */
const ensure = (holds: boolean, message: string) => {
  if (holds) return Effect.void
  return Effect.fail(new LawBroken({ message }))
}

/** The probe on a plugin's context: subscribed to executions and hooked on requests for the plugin's life. */
export const probeOf = (ctx: Plugin.Context) =>
  Effect.gen(function* () {
    const starts = yield* Ref.make<ReadonlyMap<string, number>>(new Map())
    const running = yield* Ref.make<ReadonlySet<string>>(new Set())
    const requests = yield* Ref.make<ReadonlyArray<{ readonly sessionID: string; readonly kind: string }>>([])
    yield* ctx.session.hook("model.request", (input) => Ref.update(requests, (all) => [...all, { sessionID: input.sessionID, kind: input.kind }]))
    yield* Effect.forkScoped(
      ctx.event
        .subscribe({ types: ["session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"] })
        .pipe(
          Stream.runForEach((event) => {
            const id: string = event.data.sessionID
            if (event.type === "session.execution.started")
              return Ref.update(starts, (all) => new Map([...all, [id, (all.get(id) ?? 0) + 1]])).pipe(
                Effect.andThen(Ref.update(running, (all) => new Set([...all, id]))),
              )
            return Ref.update(running, (all) => new Set([...all].filter((other) => other !== id)))
          }),
        ),
      { startImmediately: true },
    )
    const startsOf = (sessionID: string) => Ref.get(starts).pipe(Effect.map((all) => all.get(sessionID) ?? 0))
    const busy = (sessionID: string) => Ref.get(running).pipe(Effect.map((all) => all.has(sessionID)))
    /** At rest: an execution started since `before`, none runs, and none starts within a second. */
    const rested = (sessionID: string, before: number) =>
      Effect.gen(function* () {
        if ((yield* startsOf(sessionID)) <= before || (yield* busy(sessionID))) return false
        yield* Effect.sleep("1 second")
        return !(yield* busy(sessionID))
      })
    const turn = <A, E>(sessionID: string, action: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        const before = yield* startsOf(sessionID)
        const result = yield* action
        for (let waited = 0; !(yield* rested(sessionID, before)); waited += 100) {
          if (waited > 60_000) return yield* Effect.fail(new LawBroken({ message: `session ${sessionID} ran no execution to its end within 60 s` }))
          yield* Effect.sleep("100 millis")
        }
        return result
      })
    const client = (ask: ClientAsk) => Effect.logInfo(`${CLIENT}${encodeAsk(ask)}`)
    const probe: Probe = { requests: Ref.get(requests), turn, client }
    return probe
  })

/** A law call's input: a JSON object, as its text. */
const CallInput = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
/** A law's prompt that asks the model to call `tool` with `input`. */
const callFor = (tool: string, input: typeof CallInput.Type) => lawCall(tool, Schema.encodeSync(CallInput)(input))

const fresh = (ctx: Plugin.Context) => ctx.session.create({ title: "law" })

/** A session as `session.get` answers it. */
type SessionInfo = Effect.Success<ReturnType<Plugin.Context["session"]["get"]>>
/** A compaction's ended event's summary (a started one has none). */
const Summary = Schema.Struct({ text: Schema.String })
/** A text part of an assistant message's content. */
const TextPart = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })
/** An assistant message of a session's context, by its content's parts. */
const AssistantText = Schema.Struct({
  type: Schema.Literal("assistant"),
  content: Schema.Array(Schema.Unknown),
})

/** What a session's context holds, as one JSON text, for a law to look into. */
const contextText = (ctx: Plugin.Context, sessionID: SessionID) =>
  ctx.session.context({ sessionID }).pipe(Effect.flatMap((messages) => Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(messages)))

const count = (text: string, part: string) => text.split(part).length - 1
/** How a finished call took the late progress of its detached work (HL1a). */
const lateWords = (late: number) => {
  if (late === 0) return "kept its answer"
  return "took the late progress"
}

/** How many notices of `childID`'s idle reports the session's context holds, in either envelope (envelope.ts). */
const childNotices = (ctx: Plugin.Context, sessionID: SessionID, childID: string) =>
  contextText(ctx, sessionID).pipe(Effect.map((text) => envelopesInJson(text).filter((each) => each.kind === "subagent" && each.attributes.sessionID === childID).length))

/** A provider's socket frame's event type, as OpenAI's Responses names it, or `?` for a frame that names none. */
const frameType = (frame: string) =>
  Option.match(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ type: Schema.String })))(frame), {
    onNone: () => "?",
    onSome: (event) => event.type,
  })

/** A shell call's command, from a tool call's input as a hook sees it: none when the input is not an object holding one. */
const decodeCommand = Schema.decodeUnknownOption(Schema.Struct({ command: Schema.String }))

/** A provider's 429 with `body`, as the law puts it in place of an answer. */
const limited = (body: string) => new Response(body, { status: 429, headers: { "content-type": "application/json" } })

/** A short wait on the host's clock: long enough for work that would start to start. */
const settle = Effect.sleep("2 seconds")

/** A gap on the host's clock between two session writes, so their update times differ (the store keeps ms). */
const STEP = "20 millis"

/** A session list's "no parent", as the fork's API takes it and idle compaction asks for its roots (JSON null). */
const ROOT = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Null))("null")

/** The law's RPC: one method that answers its input. */
const LAW_RPC = {
  id: "dotfiles-opencode.sim-law",
  methods: { echo: { input: { type: "object" }, output: { type: "object" } } },
  events: {},
}

/** A law's RPC whose handlers break: one dies, one never answers. */
const LAW_FAULT_RPC = {
  id: "dotfiles-opencode.sim-law-faults",
  methods: { dies: { input: { type: "object" }, output: { type: "object" } }, hangs: { input: { type: "object" }, output: { type: "object" } } },
  events: {},
}

/** The terminal event's identity must name the same call the host gave the tool, and that part must already be readable. */
const terminalTool = (status: "completed" | "error"): Law["check"] => (ctx, probe) =>
  Effect.gen(function* () {
    const session = yield* fresh(ctx)
    const calls = yield* Ref.make<ReadonlyArray<string>>([])
    const ends = yield* Ref.make<ReadonlyArray<string>>([])
    const tool = `law_terminal_${status}`
    yield* ctx.tool.transform((editor) =>
      editor.add({
        name: tool,
        description: "Answers or fails for the terminal event law.",
        options: { codemode: false },
        input: Schema.Struct({}),
        execute: (_input, call) =>
          Ref.update(calls, (all) => [...all, `${call.sessionID}/${call.messageID}/${call.id}`]).pipe(
            Effect.andThen(() => {
              if (status === "error") return Effect.fail(new Tool.Error({ message: "law: tool failed" }))
              return Effect.succeed({ content: "law: tool answered" })
            }),
          ),
      }),
    )
    yield* Effect.forkScoped(
      ctx.event.subscribe({ types: ["session.tool.success", "session.tool.failed"] }).pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            const { sessionID, assistantMessageID, id } = event.data
            if (sessionID !== session.id) return
            const messages = yield* ctx.session.context({ sessionID })
            const assistant = messages.find((message) => message.type === "assistant" && message.id === assistantMessageID)
            const part = assistant?.type === "assistant" && assistant.content.find((item) => item.type === "tool" && item.id === id)
            let seen = "missing"
            if (part && part.type === "tool") seen = part.state.status
            yield* Ref.update(ends, (all) => [...all, `${event.type} ${sessionID}/${assistantMessageID}/${id} ${seen}`])
          }),
        ),
      ),
      { startImmediately: true },
    )
    yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: callFor(tool, {}) }))
    const ran = yield* Ref.get(calls)
    yield* ensure(ran.length === 1, `the tool executed ${ran.length} times`)
    const kind = { completed: "session.tool.success", error: "session.tool.failed" }[status]
    const seen = (yield* Ref.get(ends)).join(", ")
    yield* ensure(seen === `${kind} ${ran[0]} ${status}`, `the terminal event and its tool part were ${seen || "(none)"}`)
  })

const fixtureSkill = Skill.ID.make("sim-law-catalog-entry")
const fixtureAgent = Agent.ID.make("sim-law-permission")
const readPermissionDenial = Schema.decodeUnknownEffect(Schema.TaggedStruct("Permission.BlockedError", {
  rules: Permission.Ruleset,
  permission: Schema.String,
  resources: Schema.Array(Schema.String),
}))
const readSkillAnswer = Schema.decodeUnknownEffect(Schema.Struct({
  location: Schema.Struct({ directory: AbsolutePath }),
  data: Schema.Array(Skill.Info),
}))

export const LAWS: ReadonlyArray<Law> = [
  {
    name: LAW.stop,
    operations: ["session.stop", "session.create", "session.hook", "session.prompt", "session.context", "event.subscribe"],
    check: (ctx, probe) => Effect.gen(function* () {
      const { id: sessionID } = yield* fresh(ctx)
      const idle = yield* readStopReply(yield* ctx.session.stop({ sessionID }), { onExcessProperty: "error" })
      const entered = yield* Deferred.make<void>()
      const interrupted = yield* Deferred.make<string>()
      const cancelled = yield* Deferred.make<void>()
      const queued = SessionMessage.ID.make("msg_law_stop_queued")
      yield* Effect.scoped(Effect.gen(function* () {
        yield* ctx.session.hook("model.request", (input) => {
          if (input.sessionID !== sessionID || input.kind !== "primary") return Effect.void
          return Deferred.succeed(entered, void 0).pipe(Effect.andThen(Effect.never))
        })
        yield* Effect.forkScoped(ctx.event.subscribe({
          types: ["session.execution.interrupted", "session.inbox.cancelled"],
        }).pipe(Stream.runForEach((event) => {
          if (event.data.sessionID !== sessionID) return Effect.void
          if (event.type === "session.execution.interrupted") return Deferred.succeed(interrupted, event.data.reason).pipe(Effect.asVoid)
          if (event.data.inboxID === queued) return Deferred.succeed(cancelled, void 0).pipe(Effect.asVoid)
          return Effect.void
        })), { startImmediately: true })
        yield* ctx.session.prompt({ sessionID, text: "law: stop running" })
        yield* Deferred.await(entered).pipe(Effect.timeout(STOP_WITNESS_DEADLINE))
        yield* ctx.session.prompt({ sessionID, id: queued, text: "law: stop queued" })
        const active = yield* readStopReply(yield* ctx.session.stop({ sessionID }), { onExcessProperty: "error" })
        const reason = yield* Deferred.await(interrupted).pipe(Effect.timeout(STOP_WITNESS_DEADLINE))
        yield* Deferred.await(cancelled).pipe(Effect.timeout(STOP_WITNESS_DEADLINE))
        const again = yield* readStopReply(yield* ctx.session.stop({ sessionID }), { onExcessProperty: "error" })
        yield* ensure(!idle.interrupted && active.interrupted && !again.interrupted && reason === "user", "stop did not interrupt exactly the live turn as user")
      }))
      const primaries = Effect.map(probe.requests, (requests) => requests.filter((request) => request.sessionID === sessionID && request.kind === "primary").length)
      const before = yield* primaries
      yield* probe.turn(sessionID, ctx.session.prompt({ sessionID, text: "law: stop fresh" }))
      yield* ensure((yield* primaries) === before + 1, "a new request did not run after stop")
      const texts = yield* contextText(ctx, sessionID)
      yield* ensure(count(texts, "law: stop queued") === 0, "the cancelled queued prompt was delivered")
    }),
  },
  {
    // HL1c (kernel-wake spec): what a plugin sees when the owner stops a session at rest, as one is after a cut cell.
    name: LAW.idleStop,
    operations: ["session.stop", "session.create", "session.prompt", "event.subscribe"],
    check: (ctx, probe) => Effect.gen(function* () {
      const { id: sessionID } = yield* fresh(ctx)
      yield* probe.turn(sessionID, ctx.session.prompt({ sessionID, text: "law: idle stop" }))
      const seen = yield* Ref.make<ReadonlyArray<string>>([])
      const reply = yield* Effect.scoped(Effect.gen(function* () {
        yield* Effect.forkScoped(ctx.event.subscribe({
          types: ["session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.inbox.cancelled"],
        }).pipe(Stream.runForEach((event) => {
          if (event.data.sessionID !== sessionID) return Effect.void
          return Ref.update(seen, (types) => [...types, event.type])
        })), { startImmediately: true })
        const stopped = yield* readStopReply(yield* ctx.session.stop({ sessionID }), { onExcessProperty: "error" })
        // Long enough for a published event to reach a subscriber on either host.
        yield* Effect.sleep("2 seconds")
        return stopped
      }))
      const types = yield* Ref.get(seen)
      yield* ensure(!reply.interrupted && types.length === 0, `an idle stop answered ${String(reply.interrupted)} and published ${types.join(", ") || "nothing"}`)
    }),
  },
  {
    // HL1a (kernel-wake spec): the kernel keeps a cut cell's call running in a scope of its own after the kernel call ended.
    name: LAW.detached,
    operations: ["tool.transform", "session.create", "session.prompt", "session.context"],
    check: (ctx, probe) => Effect.gen(function* () {
      const scope = yield* Effect.scope
      const done = yield* Deferred.make<string>()
      const tool = "law_detach"
      yield* ctx.tool.transform((editor) =>
        editor.add({
          name: tool,
          description: "Starts work that outlives the call, for the detached-work law.",
          options: { codemode: false },
          input: Schema.Struct({}),
          execute: (_input, call) =>
            Effect.sleep("1 second").pipe(
              Effect.andThen(Effect.exit(call.progress({ title: "law: late progress" }))),
              Effect.flatMap((exit) => Deferred.succeed(done, exit._tag)),
              Effect.forkIn(scope),
              Effect.as({ content: "law: detached answered" }),
            ),
        }),
      )
      const session = yield* fresh(ctx)
      yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: callFor(tool, {}) }))
      // The call is finished and the turn over; the work it started ends after.
      const progressed = yield* Deferred.await(done).pipe(Effect.timeout("10 seconds"))
      yield* settle
      const text = yield* contextText(ctx, session.id)
      yield* ensure(
        count(text, "law: detached answered") >= 1 && count(text, "law: late progress") === 0,
        `the detached work ended (its progress ${progressed}) and the finished call ${lateWords(count(text, "law: late progress"))}`,
      )
    }),
  },
  {
    // HL1b (kernel-wake spec): a detached call's permission ask, answered after the kernel call ended.
    name: LAW.detachedAsk,
    operations: ["permission.assert", "permission.list", "permission.get", "permission.reply", "agent.transform", "session.create"],
    check: (ctx) => Effect.gen(function* () {
      const action = "law-ask"
      yield* ctx.agent.transform((editor) => editor.update(fixtureAgent, (entry) => {
        entry.permissions = [...entry.permissions.filter((rule) => rule.action !== action), { action, resource: "*", effect: "ask" }]
      }))
      const { id: sessionID } = yield* ctx.session.create({ title: "Detached ask", agent: fixtureAgent })
      const asked = yield* Effect.forkScoped(Effect.exit(ctx.permission.assert({
        sessionID, agent: fixtureAgent, action, resources: ["law-detached"], save: ["*"], metadata: { route: "fixture" },
        source: { type: "tool" as const, messageID: "msg_law_ask", id: "law-ask-call" },
      })))
      const pending = () => ctx.permission.list({ sessionID }).pipe(Effect.map((requests) => requests.filter((request) => request.action === action)))
      yield* waitFor(Effect.map(pending(), (requests) => requests.length === 1), "the ask never became pending")
      const found = Arr.head(yield* pending())
      yield* ensure(Option.isSome(found), "the pending ask went away")
      if (Option.isNone(found)) return
      const request = found.value
      const read = yield* ctx.permission.get({ sessionID, requestID: request.id })
      yield* ensure(read.id === request.id && read.action === action, "permission.get did not answer the pending ask")
      yield* ctx.permission.reply({ sessionID, requestID: request.id, decision: "reject" })
      const exit = yield* Fiber.join(asked).pipe(Effect.timeout("10 seconds"))
      const tag = Exit.match(exit, { onSuccess: () => Option.none(), onFailure: (cause) => Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.String }))(Cause.squash(cause)) })
      yield* ensure(
        Exit.isFailure(exit) && Cause.hasDies(exit.cause) && Option.exists(tag, (each) => each._tag === "Permission.DeclinedError") && (yield* pending()).length === 0,
        `the rejected ask ended ${Exit.match(exit, { onSuccess: () => "allowed", onFailure: () => Option.match(tag, { onNone: () => "with no tag", onSome: (each) => each._tag }) })}`,
      )
    }),
  },
  {
    name: LAW.permission,
    operations: ["permission.assert"],
    check: (ctx) => Effect.gen(function* () {
      const action = "law-action"
      yield* ctx.agent.transform((editor) => editor.update(fixtureAgent, (entry) => {
        entry.permissions = [
          { action, resource: "proof", effect: "allow" },
          { action, resource: "denied", effect: "deny" },
        ]
      }))
      const { id: sessionID } = yield* ctx.session.create({ title: "Assert permission", agent: fixtureAgent })
      const input = {
        sessionID, agent: fixtureAgent, action, save: ["*"], metadata: { route: "fixture" },
        source: { type: "tool" as const, messageID: "msg_law", id: "law-call" },
      }
      const allowed = yield* ctx.permission.assert({ ...input, resources: ["proof"] })
      yield* ensure(Schema.is(Schema.Void)(allowed), "allow did not return void")
      const denied = yield* Effect.flip(ctx.permission.assert({ ...input, resources: ["denied"] }))
      const detail = yield* readPermissionDenial(denied.error)
      yield* ensure(
        denied._tag === "Tool.Error" && denied.message === `Permission denied: ${action}` &&
        detail.permission === action && detail.resources.join(",") === "denied" &&
        detail.rules.map(({ effect, resource }) => `${effect}:${resource}`).join(",") === "allow:proof,deny:denied",
        "deny did not return the requested resource and its action's rules",
      )
    }),
  },
  {
    name: LAW.skills,
    operations: ["skill.list", "skill.transform", "skill.reload"],
    check: (ctx) => Effect.gen(function* () {
      const listed = ctx.skill.list().pipe(Effect.flatMap(readSkillAnswer))
      const find = (data: ReadonlyArray<Skill.Info>) => Arr.findFirst(data, ({ id }) => id === fixtureSkill)
      const current = listed.pipe(Effect.map(({ data }) => Option.map(find(data), ({ content }) => content)))
      const before = yield* listed
      yield* ensure(before.location.directory === ctx.location.directory && Option.isNone(find(before.data)), "list did not begin at the caller's location without the fixture")
      let content = "first"
      let edits = 0
      const registration = yield* ctx.skill.transform((editor) => {
        edits += 1
        editor.list()
        editor.add(Skill.Info.make({
          id: fixtureSkill, name: Skill.Name.make("sim-law-catalog-entry"), description: "Fixture skill",
          path: AbsolutePath.make(`${ctx.location.directory}/sim-law-catalog-entry/SKILL.md`), content,
        }))
      })
      yield* ensure(Option.contains(yield* current, "first") && edits === 1, "the registered transform did not apply once")
      content = "second"
      yield* ensure(Option.contains(yield* current, "first") && edits === 1, "the catalog read executed an already-cached transform")
      const reloaded = yield* ctx.skill.reload()
      yield* ensure(Schema.is(Schema.Void)(reloaded), "reload did not return void")
      yield* ensure(Option.contains(yield* current, "second") && edits === 2, "the read after reload did not apply the transform again")
      yield* registration.dispose
      yield* ensure(Option.isNone(yield* current), "disposing the transform left the skill registered")
    }),
  },
  {
    name: LAW.storage,
    operations: ["storage.get", "storage.set", "storage.setIf", "storage.remove", "storage.scan"],
    check: (ctx) =>
      Effect.gen(function* () {
        for (const key of ["law:c", "law:a", "law:b", "other:z"]) yield* ctx.storage.set(key, { key })
        yield* ensure(Schema.is(Schema.Struct({ key: Schema.Literal("law:a") }))(yield* ctx.storage.get("law:a")), "get answered another value")
        const first = yield* ctx.storage.scan({ prefix: "law:", limit: 2 })
        const keys = first.entries.map((entry) => entry.key).join(",")
        yield* ensure(keys === "law:a,law:b", `the first page held ${keys}`)
        yield* ensure(first.next === "law:b", `the first page's next was ${String(first.next)}`)
        const second = yield* ctx.storage.scan({ prefix: "law:", after: first.next ?? "", limit: 2 })
        yield* ensure(second.entries.map((entry) => entry.key).join(",") === "law:c", `the second page held ${second.entries.length} entries`)
        yield* ensure(Option.isNone(Option.fromNullishOr(second.next)), "the last page has a next")
        yield* ctx.storage.remove("law:a")
        yield* ensure(Option.isNone(Option.fromNullishOr(yield* ctx.storage.get("law:a"))), "a removed key still answered")
        // setIf: into an absent key only with no rev; over a stored value only at its rev (none counts as 0).
        yield* ensure(yield* ctx.storage.setIf("law:rev", { rev: 1 }), "setIf did not insert an absent key")
        yield* ensure(!(yield* ctx.storage.setIf("law:rev", { rev: 1 })), "setIf inserted over a present key")
        yield* ensure(!(yield* ctx.storage.setIf("law:rev", { rev: 2 }, 0)), "setIf wrote over another rev")
        yield* ensure(yield* ctx.storage.setIf("law:rev", { rev: 2 }, 1), "setIf refused its own rev")
        yield* ensure(yield* ctx.storage.setIf("law:c", { rev: 1 }, 0), "setIf refused a value without a rev at rev 0")
        yield* ensure(Schema.is(Schema.Struct({ rev: Schema.Literal(2) }))(yield* ctx.storage.get("law:rev")), "setIf kept another value")
      }),
  },
  {
    name: LAW.prompt,
    operations: ["session.create", "session.prompt", "session.get", "session.context", "event.subscribe"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const seen = yield* Ref.make<ReadonlyArray<string>>([])
        const session = yield* fresh(ctx)
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["session.inbox.enqueued", "session.inbox.delivered"] }).pipe(
            Stream.runForEach((event) =>
              Effect.when(
                Ref.update(seen, (all) => [...all, event.type]),
                Effect.succeed(event.data.sessionID === session.id),
              ),
            ),
          ),
          { startImmediately: true },
        )
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: prompt" }))
        const events = (yield* Ref.get(seen)).join(",")
        yield* ensure(events === "session.inbox.enqueued,session.inbox.delivered", `the inbox events were ${events}`)
        const primary = (yield* probe.requests).filter((request) => request.sessionID === session.id && request.kind === "primary")
        yield* ensure(primary.length === 1, `the prompt brought ${primary.length} requests`)
        yield* ensure(count(yield* contextText(ctx, session.id), "heard prompt") === 1, "the session does not hold the model's answer to the prompt")
        // The answer is the assistant message's text content, as a plugin reads a session's last words.
        const answers = (yield* ctx.session.context({ sessionID: session.id })).flatMap((message) =>
          Option.toArray(Schema.decodeUnknownOption(AssistantText)(message)).flatMap((assistant) => assistant.content.flatMap((part) => Option.toArray(Option.liftPredicate(part, Schema.is(TextPart))).map((text) => text.text))),
        )
        yield* ensure(answers.includes("heard prompt"), `the assistant's text content was ${answers.join(" / ")}`)
        const info = yield* ctx.session.get({ sessionID: session.id })
        yield* ensure(info.id === session.id, "get answered another session")
        // A prompt with an id (wake's): a second admission of the id is not taken again.
        const once = { sessionID: session.id, id: SessionMessage.ID.make("msg_lawpromptonce001"), text: "law: prompt once" }
        yield* probe.turn(session.id, ctx.session.prompt(once))
        yield* ctx.session.prompt(once).pipe(Effect.ignore)
        yield* settle
        const asked = (yield* probe.requests).filter((request) => request.sessionID === session.id && request.kind === "primary")
        yield* ensure(asked.length === 2, `the two prompts, the second with a repeated id, brought ${asked.length} requests`)
        const held = count(yield* contextText(ctx, session.id), "law: prompt once")
        yield* ensure(held === 1, `the session holds the prompt with an id ${held} times`)
      }),
  },
  {
    name: LAW.steer,
    operations: ["session.synthetic", "session.context"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        // As wake and questions steer a letter: an id, a description, metadata and `delivery: "steer"`, the host's default.
        const steer = ctx.session.synthetic({
          sessionID: session.id,
          id: SessionMessage.ID.make("msg_lawsteeronce0001"),
          text: "law: steer once",
          description: "law",
          metadata: { law: "steer" },
          delivery: "steer",
          resume: true,
        })
        yield* probe.turn(session.id, steer)
        yield* steer.pipe(Effect.ignore)
        yield* settle
        const text = yield* contextText(ctx, session.id)
        yield* ensure(count(text, "heard steer once") === 1, `the model answered the steer ${count(text, "heard steer once")} times`)
        yield* ensure(count(text, "law: steer once") === 1, `the session holds the steer ${count(text, "law: steer once")} times`)
        const kept = (yield* ctx.session.context({ sessionID: session.id })).filter((message) =>
          Schema.is(Schema.Struct({ type: Schema.Literal("synthetic"), metadata: Schema.Struct({ law: Schema.Literal("steer") }) }))(message),
        )
        yield* ensure(kept.length === 1, `${kept.length} synthetic messages keep the steer's metadata`)
      }),
  },
  {
    name: LAW.notice,
    operations: ["session.synthetic", "session.prompt"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        yield* ctx.session.synthetic({ sessionID: session.id, text: "law: read me later", description: "law", resume: false })
        yield* settle
        const asked = (yield* probe.requests).filter((request) => request.sessionID === session.id && request.kind === "primary")
        yield* ensure(asked.length === 0, "a synthetic message without resume started a turn")
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: now" }))
        yield* ensure(count(yield* contextText(ctx, session.id), "heard read me later|now") === 1, "the next turn did not read the waiting message")
      }),
  },
  {
    name: LAW.settled,
    operations: ["session.wait", "session.synthetic", "session.hook", "session.prompt"],
    // As the wakes leave a notice that comes while a turn ends: what the host finds in the inbox before then starts a turn.
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const ending = yield* Deferred.make<void>()
        yield* ctx.session.hook("experimental.idle", (input) => Effect.asVoid(Effect.when(Deferred.succeed(ending, void 0), Effect.succeed(input.sessionID === session.id))))
        const left = yield* Deferred.await(ending).pipe(
          Effect.andThen(ctx.session.wait({ sessionID: session.id })),
          Effect.andThen(ctx.session.synthetic({ sessionID: session.id, text: "law: left at the end", description: "law", delivery: "steer", resume: false })),
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: ends" }))
        yield* Fiber.join(left)
        yield* settle
        const asked = (yield* probe.requests).filter((request) => request.sessionID === session.id && request.kind === "primary")
        yield* ensure(asked.length === 1, `the turn and the message left as it ended made ${asked.length} requests`)
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: now" }))
        yield* ensure(count(yield* contextText(ctx, session.id), "heard ends|left at the end|now") === 1, "the next turn did not read the message left")
      }),
  },
  {
    name: LAW.held,
    operations: ["session.hook", "session.synthetic", "session.prompt", "session.context"],
    // As the orchestrate plugin leaves a progress line from its idle hook, where input that is not held goes on with the turn.
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const leave = (sessionID: SessionID, name: string, metadata: Record<string, string>) =>
          ctx.session.synthetic({ sessionID, text: `law: ${name}`, description: "law", metadata, delivery: "steer", resume: false })
        const heldBy = (name: string) => ({ source: "subagent-waiting", childID: `law:${name}` })
        /** The requests of a new session whose first turn's end leaves it one message. */
        const ended = (name: string, metadata: Record<string, string>) =>
          Effect.gen(function* () {
            const session = yield* fresh(ctx)
            const once = yield* Deferred.make<void>()
            yield* ctx.session.hook("experimental.idle", (input) =>
              Effect.gen(function* () {
                if (input.sessionID === session.id && (yield* Deferred.succeed(once, void 0))) yield* leave(session.id, name, metadata).pipe(Effect.orDie)
              }))
            yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: ends" }))
            yield* settle
            return { session, asked: (yield* probe.requests).filter((request) => request.sessionID === session.id && request.kind === "primary").length }
          })
        const steered = yield* ended("steered at the end", { law: "steer" })
        yield* ensure(steered.asked === 2, `a turn and a message not held, left as it ended, made ${steered.asked} requests`)
        const { session, asked } = yield* ended("held at the end", heldBy("end"))
        yield* leave(session.id, "held while idle", heldBy("idle"))
        yield* settle
        const after = (yield* probe.requests).filter((request) => request.sessionID === session.id && request.kind === "primary").length
        yield* ensure(asked === 1 && after === 1, `the turn and the held notices made ${asked} then ${after} requests`)
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: now" }))
        yield* ensure(count(yield* contextText(ctx, session.id), "held at the end|held while idle|now") === 1, "the next turn did not read each held notice once, before its prompt")
      }),
  },
  {
    name: LAW.takenBack,
    operations: ["session.synthetic", "event.subscribe", "session.prompt", "session.context"],
    // As the orchestrate plugin hears an item leave the inbox: delivered, or cancelled when the owner takes it back.
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const id = SessionMessage.ID.make("msg_lawtakenback0001")
        const seen = yield* Ref.make<ReadonlyArray<string>>([])
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["session.inbox.delivered", "session.inbox.cancelled"] }).pipe(
            Stream.runForEach((event) =>
              Effect.when(
                Ref.update(seen, (all) => [...all, event.type]),
                Effect.succeed(event.data.sessionID === session.id && event.data.inboxID === id),
              ),
            ),
          ),
          { startImmediately: true },
        )
        yield* ctx.session.synthetic({ sessionID: session.id, id, text: "law: taken back", description: "law", resume: false })
        yield* settle
        yield* probe.client({ action: "cancel", sessionID: session.id, inboxID: id })
        yield* waitFor(
          Ref.get(seen).pipe(Effect.map((all) => all.includes("session.inbox.cancelled"))),
          "the client's take-back published no session.inbox.cancelled for the item",
        )
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: after the take-back" }))
        const events = (yield* Ref.get(seen)).join(",")
        yield* ensure(events === "session.inbox.cancelled", `the item's inbox events were ${events}`)
        yield* ensure(count(yield* contextText(ctx, session.id), "law: taken back") === 0, "the next turn read the item taken back")
      }),
  },
  {
    name: LAW.deliveryChanged,
    operations: ["session.synthetic", "event.subscribe", "session.hook", "session.prompt", "session.context"],
    // As the wakes know whether all a session's unread input is queued (mods/wake/opencode/inbox.ts): by each item's
    // delivery as it is enqueued, and as a client changes it.
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const id = SessionMessage.ID.make("msg_lawdelivery00001")
        const later = SessionMessage.ID.make("msg_lawdelivery00002")
        const seen = yield* Ref.make<ReadonlyArray<string>>([])
        const hear = (sessionID: string, line: string) => Effect.when(Ref.update(seen, (all) => [...all, line]), Effect.succeed(sessionID === session.id))
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["session.inbox.enqueued", "session.inbox.delivery.changed"] }).pipe(
            Stream.runForEach((event) => {
              if (event.type === "session.inbox.enqueued") return hear(event.data.sessionID, `${event.data.inboxID} enqueued ${event.data.item.delivery}`)
              return hear(event.data.sessionID, `${event.data.inboxID} changed ${event.data.delivery}`)
            }),
          ),
          { startImmediately: true },
        )
        /** How often each primary request's conversation held the queued message. */
        const read = yield* Ref.make<ReadonlyArray<number>>([])
        yield* ctx.session.hook("model.request", (input) =>
          Effect.gen(function* () {
            if (input.sessionID !== session.id || input.kind !== "primary") return
            const texts = yield* contextText(ctx, session.id)
            yield* Ref.update(read, (all) => [...all, count(texts, "law: queued by a client")])
          }).pipe(Effect.orDie),
        )
        const change = (inboxID: string, delivery: "steer" | "queue") => probe.client({ action: "deliver", sessionID: session.id, inboxID, delivery })
        const heard = (line: string) => waitFor(Ref.get(seen).pipe(Effect.map((all) => all.includes(line))), `the client's change published no "${line}"`)

        yield* ctx.session.synthetic({ sessionID: session.id, id, text: "law: queued by a client", description: "law", resume: false })
        yield* change(id, "queue")
        yield* heard(`${id} changed queue`)
        yield* settle
        yield* ensure((yield* Ref.get(read)).length === 0, "an item changed to queue started a turn")
        // Steered input goes first; the queued item starts the turn after it.
        const prompt = SessionMessage.ID.make("msg_lawdelivery00003")
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, id: prompt, text: "law: goes ahead of the queue" }))
        const counts = (yield* Ref.get(read)).join(",")
        yield* ensure(counts === "0,1", `the requests held the queued message ${counts || "(no request)"} times`)

        yield* ctx.session.synthetic({ sessionID: session.id, id: later, text: "law: steered by a client", description: "law", resume: false })
        yield* change(later, "queue")
        yield* heard(`${later} changed queue`)
        yield* probe.turn(session.id, change(later, "steer"))
        yield* ensure(count(yield* contextText(ctx, session.id), "law: steered by a client") === 1, "the turn an item changed to steer started did not read it once")
        const events = (yield* Ref.get(seen)).join(", ")
        const expected = [`${id} enqueued steer`, `${id} changed queue`, `${prompt} enqueued steer`, `${later} enqueued steer`, `${later} changed queue`, `${later} changed steer`].join(", ")
        yield* ensure(events === expected, `the inbox events were ${events}`)
      }),
  },
  {
    name: LAW.compact,
    operations: ["session.compact", "session.context", "session.hook"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const idles = yield* Ref.make<ReadonlyArray<string>>([])
        yield* ctx.session.hook("experimental.idle", (input) => Ref.update(idles, (all) => [...all, input.sessionID]))
        const session = yield* fresh(ctx)
        const ran = Ref.get(idles).pipe(Effect.map((all) => all.filter((id) => id === session.id).length))
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: before the compaction" }))
        yield* ensure((yield* ran) === 1, "experimental.idle did not run once after one turn")
        yield* probe.turn(session.id, ctx.session.compact({ sessionID: session.id, reason: "auto" }))
        const compactions = (yield* probe.requests).filter((request) => request.sessionID === session.id && request.kind === "compaction")
        yield* ensure(compactions.length === 1, `the compaction asked the model ${compactions.length} times`)
        const messages = yield* ctx.session.context({ sessionID: session.id })
        const first = Schema.decodeUnknownOption(
          Schema.Struct({ type: Schema.Literal("compaction"), status: Schema.Literal("completed"), reason: Schema.Literal("auto") }),
        )(messages[0])
        yield* ensure(Option.isSome(first), "the context does not start at a completed automatic compaction")
        yield* ensure((yield* ran) === 1, "experimental.idle ran after the compaction alone")
      }),
  },
  {
    name: LAW.request,
    operations: ["session.hook"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        // A host's own requests (a goal check, cache warming) run the `generate` hook, which a plugin may hold; the world
        // makes none of them, so only the hook's registration is the law here.
        yield* ctx.session.hook("generate", () => Effect.void)
        const session = yield* fresh(ctx)
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: hooked" }))
        const kinds = (yield* probe.requests).filter((request) => request.sessionID === session.id).map((request) => request.kind)
        yield* ensure(kinds.includes("primary"), `the hook saw ${kinds.join(",")}`)
      }),
  },
  {
    // Both hosts run with `automations` on, so the automation tools are built in.
    name: LAW.tools,
    operations: ["tool.transform", "tool.list"],
    check: (ctx) =>
      Effect.gen(function* () {
        const before = (yield* ctx.tool.list()).map((tool) => tool.id)
        // Its id differs by fork (mods/wake/automations.ts); the law removes the one this host offers.
        const automation = Arr.findFirst(before, isAutomationTool)
        yield* ensure(Option.isSome(automation), `the built-in tools were ${before.join(",")}`)
        yield* ctx.tool.transform((editor) => {
          editor.add({
            name: "law_echo",
            description: "echoes",
            input: Schema.Struct({ text: Schema.String }),
            execute: (input) => Effect.succeed({ content: input.text }),
          })
          if (Option.isSome(automation)) editor.remove(automation.value)
        })
        const after = (yield* ctx.tool.list()).map((tool) => tool.id)
        yield* ensure(after.includes("law_echo"), "the added tool is not offered")
        yield* ensure(!Option.exists(automation, (id) => after.includes(id)), "the removed tool is offered")
      }),
  },
  {
    name: LAW.rpc,
    operations: ["rpc", "rpc.register"],
    check: (ctx) =>
      Effect.gen(function* () {
        yield* ctx.rpc.register(LAW_RPC, { echo: (input) => Effect.succeed({ echoed: input }) })
        const reply = yield* ctx.rpc(LAW_RPC).echo({ text: "law: rpc" })
        yield* ensure(Schema.is(Schema.Struct({ echoed: Schema.Struct({ text: Schema.Literal("law: rpc") }) }))(reply), "the RPC answered something else")
      }),
  },
  {
    name: LAW.rpcFaults,
    operations: ["rpc", "rpc.register"],
    // What a plugin meets when another's handler breaks (the world's RPC faults make a handler do either).
    check: (ctx) =>
      Effect.gen(function* () {
        yield* ctx.rpc.register(LAW_FAULT_RPC, { dies: () => Effect.die(new Error("law: the handler died")), hangs: () => Effect.never })
        const died = yield* Effect.exit(ctx.rpc(LAW_FAULT_RPC).dies({}))
        yield* ensure(Exit.isFailure(died) && !Cause.hasDies(died.cause), "a handler that died did not fail the call as a failure")
        const hung = yield* ctx.rpc(LAW_FAULT_RPC).hangs({}).pipe(Effect.timeoutOption("200 millis"))
        yield* ensure(Option.isNone(hung), "a handler that never answers answered")
      }),
  },
  {
    name: LAW.sessions,
    operations: ["session.create", "session.list", "session.get", "session.update", "session.prompt", "event.subscribe"],
    // Every argument our plugins pass to session.list (idle-compact: parentID, ROOT with directory,
    // order "desc", limit) and the key it sorts by: the last update (an update or an admitted prompt
    // bumps it), newest first by default.
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const ids = (list: { readonly data: ReadonlyArray<{ readonly id: string }> }) => list.data.map((session) => session.id).join(",")
        // A session created as wake creates one: its own id, a location and metadata; created again, the same session.
        const chosen = { id: SessionID.make("ses_lawchosen0000001"), location: { directory: ctx.location.directory }, title: "law chosen", metadata: { law: "chosen" } }
        const told = yield* Ref.make<ReadonlyArray<string>>([])
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["session.created", "session.metadata.updated"] }).pipe(
            Stream.runForEach((event) => {
              if (event.type === "session.created") return Ref.update(told, (all) => [...all, `created ${event.data.sessionID}`])
              return Ref.update(told, (all) => [...all, `metadata ${event.data.sessionID} ${String(event.data.metadata["law"])}`])
            }),
          ),
          { startImmediately: true },
        )
        const made = yield* ctx.session.create(chosen)
        const again = yield* ctx.session.create({ ...chosen, metadata: { law: "again" } })
        const found = yield* ctx.session.get({ sessionID: chosen.id })
        yield* ensure(made.id === chosen.id && again.id === chosen.id, `create with an id answered ${made.id} and ${again.id}`)
        yield* ensure(found.location.directory === ctx.location.directory, `the chosen session is in ${found.location.directory}`)
        yield* ensure(Schema.is(Schema.Struct({ law: Schema.Literal("chosen") }))(found.metadata), "the chosen session's metadata is not the first create's")
        const parent = yield* fresh(ctx)
        const older = yield* ctx.session.create({ parentID: parent.id, title: "law older child" })
        yield* Effect.sleep(STEP)
        const newer = yield* ctx.session.create({ parentID: parent.id, title: "law newer child" })
        const children = yield* ctx.session.list({ parentID: parent.id })
        yield* ensure(ids(children) === `${newer.id},${older.id}`, `with no order the children were ${ids(children)}, not the newer child first`)
        const roots = yield* ctx.session.list({ parentID: ROOT, directory: ctx.location.directory })
        yield* ensure(
          roots.data.some((session) => session.id === parent.id),
          "the roots miss the parent",
        )
        yield* ensure(!roots.data.some((session) => session.id === older.id), "the roots list a child")
        const elsewhere = yield* ctx.session.list({ parentID: ROOT, directory: AbsolutePath.make(`${ctx.location.directory}-elsewhere`) })
        yield* ensure(!elsewhere.data.some((session) => session.id === parent.id), "the roots of another directory list the parent")
        yield* Effect.sleep(STEP)
        yield* ctx.session.update({ sessionID: older.id, metadata: { law: "kept" } })
        const info = yield* ctx.session.get({ sessionID: older.id })
        yield* ensure(Schema.is(Schema.Struct({ law: Schema.Literal("kept") }))(info.metadata), "get does not answer the updated metadata")
        const latest = yield* ctx.session.list({ parentID: parent.id, order: "desc", limit: 1 })
        yield* ensure(Option.exists(Option.fromNullishOr(latest.cursor.next), (next) => next !== ""), "a full page has no cursor to the next one")
        const following = yield* ctx.session.list({ cursor: latest.cursor.next!, limit: 1 })
        yield* ensure(ids(following) === newer.id, `the page after the updated child was ${ids(following)}, not the other child: a cursor carries its list's filter and order`)
        const past = yield* ctx.session.list({ cursor: following.cursor.next!, limit: 1 })
        yield* ensure(past.data.length === 0 && Option.isNone(Option.fromNullishOr(past.cursor.next)), `past the last page came ${ids(past)}`)
        yield* ensure(ids(latest) === older.id, `desc limit 1 after the older child's update was ${ids(latest)}, not the updated child`)
        const ascending = yield* ctx.session.list({ parentID: parent.id, order: "asc" })
        yield* ensure(ids(ascending) === `${newer.id},${older.id}`, `asc after the update was ${ids(ascending)}`)
        yield* Effect.sleep(STEP)
        yield* probe.turn(newer.id, ctx.session.prompt({ sessionID: newer.id, text: "law: list order" }))
        const prompted = yield* ctx.session.list({ parentID: parent.id, order: "desc", limit: 1 })
        yield* ensure(ids(prompted) === newer.id, `desc limit 1 after a prompt to the newer child was ${ids(prompted)}`)
        const events = yield* Ref.get(told)
        const once = (line: string) => events.filter((each) => each === line).length === 1
        yield* ensure([made.id, parent.id, older.id, newer.id].every((id) => once(`created ${id}`)), `the creates published ${events.join(", ")}`)
        yield* ensure(once(`metadata ${older.id} kept`), `the update of the metadata published ${events.join(", ")}`)
      }),
  },
  {
    name: LAW.steps,
    operations: ["event.subscribe", "session.prompt", "session.context"],
    // The pool prices a step from its end and its model from its start, and releases a session when its execution
    // ends (cmd/pool/server.ts `EXECUTION_ENDED`): the host has no session.idle.
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const seen = yield* Ref.make<ReadonlyArray<string>>([])
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["session.step.started", "session.step.ended", "session.idle", "session.execution.succeeded"] }).pipe(
            Stream.runForEach((event) => {
              if (event.type === "session.idle") return Ref.update(seen, (all) => [...all, "idle"])
              if (event.data.sessionID !== session.id) return Effect.void
              if (event.type === "session.execution.succeeded") return Ref.update(seen, (all) => [...all, "succeeded"])
              if (event.type === "session.step.started") {
                const { agent, model, assistantMessageID } = event.data
                return Ref.update(seen, (all) => [...all, `started ${assistantMessageID} ${agent} ${model.providerID}/${model.id}`])
              }
              return Ref.update(seen, (all) => [...all, `ended ${event.data.assistantMessageID}`])
            }),
          ),
          { startImmediately: true },
        )
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: steps" }))
        yield* settle
        const assistant = (yield* ctx.session.context({ sessionID: session.id })).flatMap((message) => {
          if (message.type === "assistant") return [message.id]
          return []
        })
        yield* ensure(assistant.length === 1, `the turn holds ${assistant.length} assistant messages`)
        const lines = (yield* Ref.get(seen)).join(", ")
        yield* ensure(lines === `started ${assistant[0]} build sim/sim-model, ended ${assistant[0]}, succeeded`, `the step events were ${lines}`)
      }),
  },
  {
    name: LAW.toolSuccess,
    operations: ["tool.transform", "session.create", "session.prompt", "session.context", "event.subscribe"],
    // Fork: packages/schema/src/session-event.ts Tool.Success; packages/core/src/session/runner/publish-llm-event.ts toolExecution.
    check: terminalTool("completed"),
  },
  {
    name: LAW.toolFailed,
    operations: ["tool.transform", "session.create", "session.prompt", "session.context", "event.subscribe"],
    // Fork: packages/schema/src/session-event.ts Tool.Failed; packages/core/src/session/runner/publish-llm-event.ts failTool.
    check: terminalTool("error"),
  },
  {
    name: LAW.revertCommitted,
    operations: ["session.create", "session.prompt", "session.context", "event.subscribe"],
    // Fork: packages/schema/src/session-event.ts RevertEvent.Committed; packages/core/src/session/{revert,projector}.ts.
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const seen = yield* Ref.make<ReadonlyArray<string>>([])
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["session.revert.committed"] }).pipe(
            Stream.runForEach((event) =>
              Effect.gen(function* () {
                if (event.data.sessionID !== session.id) return
                const visible = yield* ctx.session.context({ sessionID: event.data.sessionID })
                yield* Ref.update(seen, (all) => [...all, `${event.data.sessionID}/${event.data.to}: ${visible.map((message) => message.id).join(",")}`])
              }),
            ),
          ),
          { startImmediately: true },
        )
        const kept = SessionMessage.ID.make("msg_lawbeforecut")
        const cut = SessionMessage.ID.make("msg_lawaftercut")
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, id: kept, text: "law: before the cut" }))
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, id: cut, text: "law: after the cut" }))
        const before = yield* ctx.session.context({ sessionID: session.id })
        // The fork projects each terminal execution as an idle record (session/message-updater.ts `idle`).
        // Count turns without those records, but require them to be gone too when reading the committed context.
        const turns = before.filter((message) => message.type !== "idle")
        const boundary = yield* Effect.fromOption(Arr.findFirst(turns, (message) => message.type === "assistant"))
        yield* ensure(
          turns.length === 4 &&
            turns[0]?.type === "user" && turns[0].id === kept && turns[1]?.id === boundary.id &&
            turns[2]?.type === "user" && turns[2].id === cut && turns[3]?.type === "assistant",
          `expected two complete turns before the revert; context was ${before.map((message) => `${message.type}:${message.id}`).join(",")}`,
        )
        yield* probe.client({ action: "revert", sessionID: session.id, messageID: boundary.id })
        yield* waitFor(Ref.get(seen).pipe(Effect.map((lines) => lines.length > 0)), "no session.revert.committed event")
        const lines = (yield* Ref.get(seen)).join(", ")
        yield* ensure(lines === `${session.id}/${boundary.id}: ${kept}`, `the revert event and its visible context were ${lines}`)
      }),
  },
  {
    name: LAW.removed,
    operations: ["session.remove", "event.subscribe", "session.get"],
    check: (ctx) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const deleted = yield* Ref.make(0)
        yield* Effect.forkScoped(
          ctx.event
            .subscribe({ types: ["session.deleted"] })
            .pipe(Stream.runForEach((event) => Effect.when(Ref.update(deleted, (n) => n + 1), Effect.succeed(event.data.sessionID === session.id)))),
          { startImmediately: true },
        )
        yield* ctx.session.remove({ sessionID: session.id })
        yield* settle
        yield* ensure((yield* Ref.get(deleted)) === 1, `the removal published session.deleted ${yield* Ref.get(deleted)} times`)
        const gone = yield* Effect.exit(ctx.session.get({ sessionID: session.id }))
        yield* ensure(gone._tag === "Failure", "get still answers a removed session")
      }),
  },
  {
    name: LAW.archived,
    operations: ["session.update", "event.subscribe", "session.list", "session.get"],
    // Questions forgets an archived session's questions: the owner archives it, from a client. Mail lists the
    // sessions it may deliver to with `archived: false`.
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const archived = yield* Ref.make(0)
        yield* Effect.forkScoped(
          ctx.event
            .subscribe({ types: ["session.archived"] })
            .pipe(Stream.runForEach((event) => Effect.when(Ref.update(archived, (n) => n + 1), Effect.succeed(event.data.sessionID === session.id)))),
          { startImmediately: true },
        )
        // `session.get` answers `time.archived` exactly while the session is archived (Session.Info,
        // packages/schema/src/session.ts; the projector sets and clears `time_archived`). Leaf retires a review
        // whose session is archived by it.
        const archivedAt = ctx.session.get({ sessionID: session.id }).pipe(Effect.map((info) => Option.isSome(Option.fromUndefinedOr(info.time.archived))))
        // A plugin's update archives it (the fork's plugin host since upstream 3c019e9199); an update with no
        // `archived` leaves it be.
        yield* ctx.session.update({ sessionID: session.id, metadata: { kept: true } })
        yield* settle
        yield* ensure((yield* Ref.get(archived)) === 0, "an update naming no archived archived the session")
        yield* ensure(!(yield* archivedAt), "get answers time.archived for a session not archived")
        yield* ctx.session.update({ sessionID: session.id, archived: true })
        yield* waitFor(
          Ref.get(archived).pipe(Effect.map((n) => n > 0)),
          "a plugin's update with archived: true published no session.archived",
        )
        yield* waitFor(archivedAt, "get does not answer time.archived for the archived session")
        yield* probe.client({ action: "archive", sessionID: session.id })
        yield* ctx.session.update({ sessionID: session.id, archived: true })
        yield* settle
        yield* ensure((yield* Ref.get(archived)) === 1, `archiving an archived session published session.archived ${yield* Ref.get(archived)} times`)
        const kept = yield* fresh(ctx)
        const listed = (archivedOnly: boolean) =>
          ctx.session.list({ archived: archivedOnly, order: "desc", limit: 100 }).pipe(Effect.map((page) => page.data.map((info) => info.id)))
        const live = yield* listed(false)
        yield* ensure(live.includes(kept.id) && !live.includes(session.id), "a list with archived: false did not leave out only the archived session")
        const gone = yield* listed(true)
        yield* ensure(gone.includes(session.id) && !gone.includes(kept.id), "a list with archived: true did not list only the archived session")
      }),
  },
  {
    name: LAW.unarchived,
    operations: ["event.subscribe", "session.list", "session.get"],
    // Wakes owes an archived session's parked letters again once a client brings it back (session.unarchived).
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const archived = yield* Ref.make(0)
        const unarchived = yield* Ref.make(0)
        const count = (ref: Ref.Ref<number>) => (event: { readonly data: { readonly sessionID: string } }) =>
          Effect.when(Ref.update(ref, (n) => n + 1), Effect.succeed(event.data.sessionID === session.id))
        yield* Effect.forkScoped(ctx.event.subscribe({ types: ["session.archived"] }).pipe(Stream.runForEach(count(archived))), { startImmediately: true })
        yield* Effect.forkScoped(ctx.event.subscribe({ types: ["session.unarchived"] }).pipe(Stream.runForEach(count(unarchived))), { startImmediately: true })
        yield* probe.client({ action: "unarchive", sessionID: session.id })
        yield* settle
        yield* ensure((yield* Ref.get(unarchived)) === 0, "unarchiving a session never archived published session.unarchived")
        yield* probe.client({ action: "archive", sessionID: session.id })
        yield* waitFor(Ref.get(archived).pipe(Effect.map((n) => n > 0)), "the client's archive published no session.archived")
        yield* probe.client({ action: "unarchive", sessionID: session.id })
        yield* waitFor(Ref.get(unarchived).pipe(Effect.map((n) => n > 0)), "the client's unarchive published no session.unarchived")
        yield* waitFor(
          ctx.session.get({ sessionID: session.id }).pipe(Effect.map((info) => Option.isNone(Option.fromUndefinedOr(info.time.archived)))),
          "get still answers time.archived for the unarchived session",
        )
        yield* probe.client({ action: "unarchive", sessionID: session.id })
        yield* settle
        yield* ensure((yield* Ref.get(unarchived)) === 1, `unarchiving twice published session.unarchived ${yield* Ref.get(unarchived)} times`)
        const live = yield* ctx.session.list({ archived: false, order: "desc", limit: 100 }).pipe(Effect.map((page) => page.data.map((info) => info.id)))
        yield* ensure(live.includes(session.id), "a list with archived: false did not list the unarchived session")
      }),
  },
  {
    name: LAW.form,
    operations: ["event.subscribe"],
    // Questions hears the owner's answers to its form from form.replied.
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const replies = yield* Ref.make<ReadonlyArray<string>>([])
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["form.replied"] }).pipe(
            Stream.runForEach((event) =>
              Ref.update(replies, (all) => [...all, `${event.data.sessionID === session.id} ${String(event.data.answer["law"])}`]),
            ),
          ),
          { startImmediately: true },
        )
        yield* probe.client({ action: "form", sessionID: session.id, key: "law", value: "answered" })
        yield* waitFor(
          Ref.get(replies).pipe(Effect.map((all) => all.length > 0)),
          "the client's answer published no form.replied",
        )
        yield* settle
        const seen = (yield* Ref.get(replies)).join(",")
        yield* ensure(seen === "true answered", `form.replied carried ${seen}`)
      }),
  },
  {
    name: LAW.agent,
    operations: ["agent.transform", "agent.get", "event.subscribe", "session.create", "session.get", "session.prompt", "session.hook"],
    // Wake creates a fire's session with the agent and model the alarm names.
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const updates = yield* Ref.make(0)
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        yield* Effect.forkScoped(ctx.event.subscribe({ types: ["agent.updated"] }).pipe(Stream.runForEach(() => Ref.update(updates, (n) => n + 1))), {
          startImmediately: true,
        })
        yield* ctx.session.hook("model.request", (event) =>
          Ref.update(asked, (all) => [...all, `${event.sessionID} ${event.kind} ${event.agent} ${event.model.providerID}/${event.model.id}`]),
        )
        yield* ctx.agent.transform((editor) =>
          editor.update("law", (agent) => {
            agent.description = "law: an agent a plugin adds"
          }),
        )
        yield* settle
        yield* ensure((yield* Ref.get(updates)) >= 1, "adding an agent published no agent.updated")
        yield* ctx.agent.get({ agentID: Agent.ID.make("law"), location: { directory: ctx.location.directory } })
        const model = { providerID: Provider.ID.make("sim"), id: Model.ID.make("sim-model"), variant: Model.VariantID.make("default") }
        const session = yield* ctx.session.create({ title: "law agent", agent: Agent.ID.make("law"), model })
        const info = yield* ctx.session.get({ sessionID: session.id })
        yield* ensure(info.agent === "law", `the session's agent is ${String(info.agent)}`)
        yield* ensure(info.model?.providerID === "sim" && info.model.id === "sim-model", `the session's model is ${info.model?.providerID}/${info.model?.id}`)
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: agent" }))
        const mine = (yield* Ref.get(asked)).filter((line) => line.startsWith(`${session.id} primary `))
        yield* ensure(mine.join(",") === `${session.id} primary law sim/sim-model`, `the session's requests were ${mine.join(",")}`)
      }),
  },
  {
    name: LAW.socket,
    operations: ["session.create", "session.prompt", "session.hook"],
    // The pool can refuse a known hold during routing, and must check again
    // once the host has the concrete frame, including on a reused socket.
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const frames = yield* Ref.make<ReadonlyArray<string>>([])
        const model = { providerID: Provider.ID.make(LAW_SOCKET.providerID), id: Model.ID.make(LAW_SOCKET.id) }
        const session = yield* ctx.session.create({ title: "law socket", model })
        const see = (sessionID: string, fact: string) => Effect.when(
          Ref.update(frames, (all) => [...all, fact]),
          Effect.succeed(sessionID === session.id),
        ).pipe(Effect.asVoid)
        yield* ctx.session.hook("experimental.model.resolve", (event) =>
          see(event.sessionID, `resolve ${event.kind} ${event.model.providerID}/${event.model.id}`),
        )
        yield* ctx.session.hook("model.request", (event) =>
          see(event.sessionID, `request ${event.kind} ${event.model.providerID}/${event.model.id}`),
        )
        yield* ctx.session.hook("experimental.ws.handshake", (event) =>
          see(event.sessionID, `handshake ${event.kind} ${event.model.providerID}/${event.model.id} ${event.url.endsWith("/responses")}`),
        )
        yield* ctx.session.hook("experimental.ws.send", (event) =>
          see(event.sessionID, `send ${event.kind} ${event.model.providerID}/${event.model.id} ${frameType(event.frame)}`),
        )
        yield* ctx.session.hook("experimental.ws.receive", (event) =>
          see(event.sessionID, `receive ${event.kind} ${event.model.providerID}/${event.model.id} ${frameType(event.frame)}`),
        )
        for (const text of ["law: socket warm", "law: socket next"]) {
          yield* Ref.set(frames, [])
          yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text }))
          const seen = (yield* Ref.get(frames)).filter((fact) => fact.includes(" primary "))
          const on = `primary ${LAW_SOCKET.providerID}/${LAW_SOCKET.id}`
          const before = [`resolve ${on}`, `request ${on}`, `handshake ${on} true`, `send ${on} response.create`, `receive ${on} response.created`]
          yield* ensure(seen.slice(0, 5).join(",") === before.join(",") && seen.at(-1) === `receive ${on} response.completed`, `the socket hooks were ${seen.join(",")}`)
          yield* ensure(seen.includes(`receive ${on} response.output_text.delta`), `no text frame among ${seen.join(",")}`)
        }
      }),
  },
  {
    name: LAW.catalog,
    operations: ["model.list", "model.default", "provider.list", "provider.get", "agent.list", "agent.get"],
    check: (ctx) =>
      Effect.gen(function* () {
        const location = { directory: ctx.location.directory }
        const models = yield* ctx.model.list({ location })
        yield* ensure(
          models.data.some((model) => model.providerID === "sim" && model.id === "sim-model"),
          "the model list lacks sim/sim-model",
        )
        // A model configured with a family and a release date lists both: the release as epoch ms.
        const sol = models.data.find((model) => model.providerID === "sim" && model.id === LAW_SOL.id)
        yield* ensure(
          sol?.family === LAW_SOL.family && sol.time?.released === Date.parse(LAW_SOL.releaseDate),
          `the model list gives sim/${LAW_SOL.id} the family ${sol?.family} and the release ${sol?.time?.released}`,
        )
        const chosen = (yield* ctx.model.default({ location })).data
        yield* ensure(chosen?.providerID === "sim" && chosen.id === "sim-model", `the default model is ${chosen?.providerID}/${chosen?.id}`)
        const providers = yield* ctx.provider.list({ location })
        yield* ensure(
          providers.data.some((provider) => provider.id === "sim"),
          "the provider list lacks sim",
        )
        yield* ctx.provider.get({ providerID: Provider.ID.make("sim"), location })
        const missing = yield* Effect.exit(ctx.provider.get({ providerID: Provider.ID.make("law-none"), location }))
        yield* ensure(missing._tag === "Failure", "a provider the host lacks was found")
        const agents = yield* ctx.agent.list({ location })
        yield* ensure(
          agents.data.some((agent) => agent.id === "build"),
          "the agent list lacks build",
        )
        yield* ctx.agent.get({ agentID: Agent.ID.make("build"), location })
        const none = yield* Effect.exit(ctx.agent.get({ agentID: Agent.ID.make("law-none"), location }))
        yield* ensure(none._tag === "Failure", "an agent the host lacks was found")
      }),
  },
  {
    name: LAW.http,
    operations: ["session.hook"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const seen = yield* Ref.make<ReadonlyArray<string>>([])
        const mine = (sessionID: string) => sessionID === session.id
        yield* ctx.session.hook("model.request", (event) =>
          Effect.sync(() => {
            if (mine(event.sessionID)) event.headers["x-law-mark"] = "marked"
          }),
        )
        yield* ctx.session.hook("http.request", (event) =>
          Effect.gen(function* () {
            if (!mine(event.sessionID)) return
            yield* Ref.update(seen, (all) => [...all, `request ${event.kind} ${event.request.headers.get("x-law-mark") ?? "unmarked"}`])
            const headers = new Headers(event.request.headers)
            headers.set("x-law-second", "replaced")
            event.request = new Request(event.request, { headers })
          }),
        )
        yield* ctx.session.hook("http.response", (event) =>
          Effect.gen(function* () {
            if (!mine(event.sessionID)) return
            yield* Ref.update(seen, (all) => [...all, `response ${event.kind} ${event.request.headers.get("x-law-second") ?? "kept"} ${event.response.status}`])
          }),
        )
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: http" }))
        const lines = yield* Ref.get(seen)
        const primary = lines.filter((entry) => entry.includes(" primary "))
        yield* ensure(primary.join(",") === "request primary marked,response primary replaced 200", `the HTTP hooks saw ${lines.join(", ")}`)
        yield* ensure(count(yield* contextText(ctx, session.id), "heard http") === 1, "the replaced request was not answered")
      }),
  },
  {
    name: LAW.retry,
    operations: ["session.hook"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const answered = yield* Ref.make(0)
        const decisions = yield* Ref.make<ReadonlyArray<string>>([])
        const scheduled = yield* Ref.make<ReadonlyArray<number>>([])
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["session.retry.scheduled"] }).pipe(
            Stream.runForEach((event) => Effect.when(Ref.update(scheduled, (all) => [...all, event.data.attempt]), Effect.succeed(event.data.sessionID === session.id))),
          ),
          { startImmediately: true },
        )
        yield* ctx.session.hook("http.response", (event) =>
          Effect.gen(function* () {
            if (event.sessionID !== session.id || event.kind !== "primary") return
            const index = yield* Ref.getAndUpdate(answered, (n) => n + 1)
            if (index === 0) event.response = limited(RATE_LIMITED)
            if (index === 1) event.response = limited(USAGE_LIMITED)
          }),
        )
        yield* ctx.session.hook("retry", (event) =>
          Effect.gen(function* () {
            if (event.sessionID !== session.id) return
            yield* Ref.update(decisions, (all) => [...all, String(event.decision.retry)])
            event.decision = { retry: true, delay: 0 }
          }),
        )
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: retry" }))
        const decided = (yield* Ref.get(decisions)).join(",")
        yield* ensure(decided === "true,false", `the retry hook saw the decisions ${decided}`)
        const primary = (yield* probe.requests).filter((request) => request.sessionID === session.id && request.kind === "primary")
        yield* ensure(primary.length === 3, `model.request ran ${primary.length} times for the retried turn`)
        yield* ensure(count(yield* contextText(ctx, session.id), "heard retry") === 1, "the retried request was not answered once")
        yield* ensure((yield* Ref.get(scheduled)).join() === "2,3", `the retries were scheduled as attempts ${(yield* Ref.get(scheduled)).join()}`)
      }),
  },
  {
    name: LAW.refused,
    operations: ["session.hook"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const idles = yield* Ref.make(0)
        const failed = yield* Ref.make<ReadonlyArray<string>>([])
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["session.step.failed"] }).pipe(
            Stream.runForEach((event) => Effect.when(Ref.update(failed, (all) => [...all, event.data.error.message]), Effect.succeed(event.data.sessionID === session.id))),
          ),
          { startImmediately: true },
        )
        yield* ctx.session.hook("http.response", (event) =>
          Effect.sync(() => {
            if (event.sessionID === session.id && event.kind === "primary") event.response = limited(USAGE_LIMITED)
          }),
        )
        yield* ctx.session.hook("experimental.idle", (event) => Effect.when(Ref.update(idles, (n) => n + 1), Effect.succeed(event.sessionID === session.id)))
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: refused" }))
        const primary = (yield* probe.requests).filter((request) => request.sessionID === session.id && request.kind === "primary")
        yield* ensure(primary.length === 1, `a refused turn made ${primary.length} requests`)
        yield* ensure(count(yield* contextText(ctx, session.id), "heard refused") === 0, "a refused turn was answered")
        yield* ensure((yield* Ref.get(idles)) === 0, "experimental.idle ran after a failed turn")
        const said = yield* Ref.get(failed)
        yield* ensure(said.length === 1 && (said[0] ?? "").includes("session usage limit"), `the failed step published ${said.join(" / ")}`)
      }),
  },
  {
    name: LAW.died,
    operations: ["session.hook"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const retries = yield* Ref.make(0)
        yield* ctx.session.hook("http.request", (event) =>
          Effect.suspend(() => {
            if (event.sessionID === session.id && event.kind === "primary") return Effect.die(new Error("law: the hook died"))
            return Effect.void
          }),
        )
        yield* ctx.session.hook("retry", (event) => Effect.when(Ref.update(retries, (n) => n + 1), Effect.succeed(event.sessionID === session.id)))
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: died" }))
        const primary = (yield* probe.requests).filter((request) => request.sessionID === session.id && request.kind === "primary")
        yield* ensure(primary.length === 1, `a turn whose hook died made ${primary.length} requests`)
        yield* ensure(count(yield* contextText(ctx, session.id), "heard died") === 0, "a turn whose hook died was answered")
        yield* ensure((yield* Ref.get(retries)) === 0, "the retry hook was asked about a hook that died")
      }),
  },
  {
    name: LAW.unauthorized,
    operations: ["session.hook"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const answers = yield* Ref.make<ReadonlyArray<string>>([])
        const decisions = yield* Ref.make<ReadonlyArray<string>>([])
        yield* ctx.session.hook("http.request", (event) =>
          Effect.sync(() => {
            if (event.sessionID === session.id && event.kind === "primary")
              event.request = new Request("data:text/plain,law%3A%20offline", { method: "GET", signal: event.request.signal })
          }),
        )
        yield* ctx.session.hook("http.response", (event) =>
          Effect.gen(function* () {
            if (event.sessionID !== session.id || event.kind !== "primary") return
            const sent = event.response
            const text = yield* Effect.promise(() => sent.text())
            yield* Ref.update(answers, (all) => [...all, `${sent.status} ${text}`])
            event.response = new Response(UNAUTHORIZED, { status: 401, headers: { "content-type": "application/json" } })
          }),
        )
        yield* ctx.session.hook("retry", (event) =>
          Effect.when(
            Ref.update(decisions, (all) => [...all, `${event.decision.retry} ${event.error.message.includes("law: sign in again")}`]),
            Effect.succeed(event.sessionID === session.id),
          ),
        )
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: unauthorized" }))
        const answered = (yield* Ref.get(answers)).join(",")
        yield* ensure(answered === "200 law: offline", `the data: request was answered ${answered}`)
        const decided = (yield* Ref.get(decisions)).join(",")
        yield* ensure(decided === "false true", `the retry hook saw ${decided}`)
        const primary = (yield* probe.requests).filter((request) => request.sessionID === session.id && request.kind === "primary")
        yield* ensure(primary.length === 1, `a turn its 401 ended made ${primary.length} requests`)
        yield* ensure(count(yield* contextText(ctx, session.id), "heard unauthorized") === 0, "a turn its 401 ended was answered")
      }),
  },
  {
    name: LAW.integration,
    operations: ["integration.get", "integration.transform", "integration.connection"],
    check: (ctx) =>
      Effect.gen(function* () {
        const held = yield* ctx.integration.get({ integrationID: Integration.ID.make("anthropic") })
        const login = held.data.connections.filter((connection) => connection.type === "credential" && connection.id === LAW_LOGIN.id)
        yield* ensure(login.length === 1, `the integration lists ${held.data.connections.length} connections, the law login ${login.length} times`)
        const active = yield* ctx.integration.connection.active("anthropic")
        yield* ensure(active?.type === "credential" && active.id === LAW_LOGIN.id, "the active login is not the one held")
        const credential = Option.fromNullishOr(yield* ctx.integration.connection.resolve(login[0]))
        yield* ensure(
          Option.exists(credential, (value) => value.type === "oauth" && value.access === LAW_LOGIN.access),
          "resolve does not answer the login's credential",
        )
        yield* ctx.integration.connection.status({ integrationID: "anthropic", connection: login[0], status: { status: "needs_auth", message: "law: sign in again", url: "https://law.invalid/sign-in" } })
        const marked = (yield* ctx.integration.get({ integrationID: Integration.ID.make("anthropic") })).data.connections.filter(
          (connection) => connection.type === "credential" && connection.id === LAW_LOGIN.id,
        )
        yield* ensure(marked[0]?.type === "credential" && marked[0].status?.status === "needs_auth" && marked[0].status.url === "https://law.invalid/sign-in", "the login's mark is not on its connection")
        yield* ctx.integration.transform((draft) => {
          draft.method.update({
            integrationID: "anthropic",
            method: { id: "law-method", type: "oauth", label: "Law" },
            authorize: () => Effect.die(new LawBroken({ message: "the law's method was asked to authorize" })),
          })
        })
        const unknown = yield* Effect.exit(ctx.integration.get({ integrationID: Integration.ID.make("law-none") }))
        yield* ensure(unknown._tag === "Failure", "an integration the host lacks was found")
      }),
  },
  {
    name: LAW.provider,
    operations: ["provider.transform", "provider.list", "event.subscribe"],
    // Idle compaction looks at the catalog again on these events, its own location's alone.
    check: (ctx) =>
      Effect.gen(function* () {
        const seen = yield* Ref.make<ReadonlyArray<string>>([])
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["provider.updated", "model.updated"] }).pipe(
            Stream.runForEach((event) =>
              Effect.when(
                Ref.update(seen, (all) => [...all, event.type]),
                Effect.succeed(event.location?.directory === ctx.location.directory),
              ),
            ),
          ),
          { startImmediately: true },
        )
        yield* ctx.provider.transform((editor) => {
          if (editor.get("openai")?.provider.activation === "auto")
            editor.update("openai", (provider) => {
              provider.activation = "enabled"
            })
        })
        const providers = yield* ctx.provider.list({ location: { directory: ctx.location.directory } })
        yield* ensure(
          providers.data.some((provider) => provider.id === "openai"),
          `the provider list after the transform is ${providers.data.map((provider) => provider.id).join(",")}`,
        )
        yield* settle
        const events = new Set(yield* Ref.get(seen))
        yield* ensure(events.has("provider.updated") && events.has("model.updated"), `the transform published ${[...events].join(",")} for this location`)
      }),
  },
  {
    name: LAW.toolHook,
    operations: ["tool.hook", "shell.hook"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const repaired = yield* fresh(ctx)
        const refused = yield* fresh(ctx)
        const ours = new Set<string>([repaired.id, refused.id])
        const seen = yield* Ref.make<ReadonlyArray<string>>([])
        const spawned = yield* Ref.make<ReadonlyArray<string>>([])
        yield* ctx.tool.hook("execute.before", (event) =>
          Effect.gen(function* () {
            if (!ours.has(event.sessionID)) return
            const command = Option.match(decodeCommand(event.input), { onNone: () => "an input not an object", onSome: (input) => input.command })
            yield* Ref.update(seen, (all) => [...all, `${event.tool} ${command}`])
            if (event.sessionID === refused.id) return yield* Effect.fail(new Tool.Error({ message: REFUSAL }))
          }),
        )
        yield* ctx.shell.hook("create.before", (invocation) => Effect.when(Ref.update(spawned, (all) => [...all, invocation.command]), Effect.succeed(invocation.command.includes("law-"))))
        yield* probe.turn(repaired.id, ctx.session.prompt({ sessionID: repaired.id, text: "law: call bash" }))
        yield* probe.turn(refused.id, ctx.session.prompt({ sessionID: refused.id, text: "law: call refused" }))
        const hooked = (yield* Ref.get(seen)).join(", ")
        yield* ensure(hooked === `shell echo ${REPAIRED}, shell echo ${REFUSED}`, `execute.before saw ${hooked}`)
        const ran = (yield* Ref.get(spawned)).join(", ")
        yield* ensure(ran === `echo ${REPAIRED}`, `the shell spawned ${ran}`)
        const first = yield* contextText(ctx, repaired.id)
        yield* ensure(count(first, "so this ran as") >= 1, "the repaired call's answer does not name the tool that ran")
        yield* ensure(count(first, "heard call bash") === 1, "the model did not answer once after the repaired call")
        const second = yield* contextText(ctx, refused.id)
        yield* ensure(count(second, REFUSAL) >= 1, "the model does not read the hook's refusal")
        yield* ensure(count(second, "heard call refused") === 1, "the model did not answer once after the refused call")
      }),
  },
  {
    name: LAW.shellHook,
    operations: ["shell.hook"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const command = `echo ${SPAWNED}`
        const seen = yield* Ref.make<ReadonlyArray<string>>([])
        yield* ctx.shell.hook("create.before", (invocation) =>
          Effect.sync(() => {
            if (invocation.command === command) invocation.shell = LAW_SHELL
          }),
        )
        yield* ctx.shell.hook("create.before", (invocation) =>
          Effect.when(
            Ref.update(seen, (all) => [...all, `${invocation.command} ${invocation.shell} ${invocation.cwd.endsWith(`/${LAW_FOLDER}`)}`]),
            Effect.succeed(invocation.command === command),
          ),
        )
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: call shell" }))
        const spawned = (yield* Ref.get(seen)).join(", ")
        yield* ensure(spawned === `${command} ${LAW_SHELL} true`, `the second create.before hook saw ${spawned}`)
        yield* ensure(count(yield* contextText(ctx, session.id), "heard call shell") === 1, "the model did not answer once after the shell call")
      }),
  },
  {
    name: LAW.agents,
    operations: ["agent.transform", "agent.list", "agent.get", "session.create"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const location = { directory: ctx.location.directory }
        yield* ctx.agent.transform((editor) =>
          editor.update(LAW_AGENT, (agent) => {
            agent.description = "law: the agent description"
            agent.system = "law: the agent system"
          }),
        )
        const listed = (yield* ctx.agent.list({ location })).data.filter((agent) => agent.id === LAW_AGENT)
        yield* ensure(listed.length === 1, `the agent list holds the defined agent ${listed.length} times`)
        const got = yield* ctx.agent.get({ agentID: Agent.ID.make(LAW_AGENT), location })
        yield* ensure(got.data.description === "law: the agent description", `get answered the description ${String(got.data.description)}`)
        yield* ensure(got.data.mode === "primary", `an agent made by an update is ${got.data.mode}, not primary`)
        const session = yield* ctx.session.create({ title: "law", agent: Agent.ID.make(LAW_AGENT) })
        yield* ensure((yield* ctx.session.get({ sessionID: session.id })).agent === LAW_AGENT, "the session does not run as the agent it was created on")
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: on the agent" }))
        const text = yield* contextText(ctx, session.id)
        yield* ensure(count(text, "heard the agent system|on the agent") === 1, "the model did not read the agent's system prompt before the prompt")
      }),
  },
  {
    name: LAW.subagent,
    operations: ["session.prompt", "session.list", "session.get", "session.context"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        yield* ctx.agent.transform((editor) =>
          editor.update(LAW_CHILD, (agent) => {
            agent.mode = "subagent"
          }),
        )
        const parent = yield* fresh(ctx)
        const notices = yield* Ref.make(0)
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["session.inbox.enqueued"] }).pipe(
            Stream.runForEach((event) =>
              Effect.when(
                Ref.update(notices, (n) => n + 1),
                Effect.succeed(event.data.sessionID === parent.id && event.data.item.type === "synthetic" && envelopesOf(event.data.item.payload.text, "subagent").length > 0),
              ),
            ),
          ),
          { startImmediately: true },
        )
        const call = callFor("subagent", { agent: LAW_CHILD, description: "law child", prompt: "law: the child task" })
        yield* probe.turn(parent.id, ctx.session.prompt({ sessionID: parent.id, text: call }))
        const children = (yield* ctx.session.list({ parentID: parent.id })).data
        yield* ensure(children.length === 1, `the call made ${children.length} children`)
        const child = children[0]!
        yield* ensure(child.agent === LAW_CHILD, `the child runs as ${child.agent}`)
        const answered = yield* contextText(ctx, parent.id)
        yield* ensure(count(answered, "is working in the background") === 1, "the call did not answer that the child runs in the background")
        // The child's idle reports to the parent, which wakes and reads it.
        for (let waited = 0; (yield* childNotices(ctx, parent.id, child.id)) === 0 && waited < 60_000; waited += 100) yield* Effect.sleep("100 millis")
        yield* settle
        const told = yield* contextText(ctx, child.id)
        yield* ensure(count(told, "You are a subagent spawned by another session.") === 1, "the child was not told it is a subagent")
        yield* ensure(count(told, "heard the child task") === 1, "the child did not answer its task")
        const after = yield* contextText(ctx, parent.id)
        yield* ensure((yield* Ref.get(notices)) === 1, `the parent got ${yield* Ref.get(notices)} subagent notices`)
        yield* ensure((yield* childNotices(ctx, parent.id, child.id)) === 1, "the parent's context does not hold the child's notice")
        // The parent's answer to its call, the notice with the child's, and the parent's answer to the notice.
        yield* ensure(count(after, "heard the child task") >= 3, `the parent's context holds ${count(after, "heard the child task")} answers to the task, not its own, the child's and its own to the notice`)
      }),
  },
  {
    // What the kernel's second look ends a turn with (mods/kernel/second-look.ts), and where the wakes tell an end no request read.
    name: LAW.turnEnds,
    operations: ["tool.transform", "session.hook", "session.synthetic", "session.context"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const tool = "law_turn_ends"
        yield* ctx.tool.transform((editor) =>
          editor.add({
            name: tool,
            description: "Ends the turn, for the turn's end law.",
            options: { codemode: false },
            input: Schema.Struct({}),
            execute: () => Effect.succeed({ content: "law: the turn ends", metadata: { turnEnds: true, kept: "law: metadata" } }),
          }),
        )
        const session = yield* fresh(ctx)
        const primaries = probe.requests.pipe(Effect.map((all) => all.filter((request) => request.sessionID === session.id && request.kind === "primary").length))
        const idles = yield* Ref.make<ReadonlyArray<number>>([])
        yield* ctx.session.hook("experimental.idle", (input) =>
          Effect.gen(function* () {
            if (input.sessionID !== session.id) return
            const asked = yield* primaries
            const seen = yield* Ref.updateAndGet(idles, (all) => [...all, asked])
            if (seen.length === 1) yield* ctx.session.synthetic({ sessionID: session.id, text: "law: told at idle" })
          }).pipe(Effect.orDie),
        )
        const executions = yield* Ref.make(0)
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["session.execution.started"] }).pipe(
            Stream.runForEach((event) => Effect.when(Ref.update(executions, (n) => n + 1), Effect.succeed(event.data.sessionID === session.id))),
          ),
          { startImmediately: true },
        )
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: callFor(tool, {}) }))
        const [seen, ran] = [(yield* Ref.get(idles)).join(","), yield* Ref.get(executions)]
        yield* ensure(seen === "1,2", `the requests made at each experimental.idle were ${seen || "(none)"}`)
        yield* ensure(ran === 1, `the session ran ${ran} executions`)
        const text = yield* contextText(ctx, session.id)
        yield* ensure(count(text, "law: metadata") === 1 && count(text, "law: told at idle") === 1, "the call's metadata or the admitted message is not in the context once")
      }),
  },
  {
    name: LAW.idleBackground,
    operations: ["session.hook", "session.prompt", "session.list"],
    // What a plugin reads to hold off while a session's subagent still works (the orchestrate plugin's idle root).
    check: (ctx, probe) =>
      Effect.gen(function* () {
        yield* ctx.agent.transform((editor) =>
          editor.update(LAW_CHILD, (agent) => {
            agent.mode = "subagent"
          }),
        )
        const parent = yield* fresh(ctx)
        const idles = yield* Ref.make<ReadonlyArray<string>>([])
        yield* ctx.session.hook("experimental.idle", (input) => {
          if (input.sessionID !== parent.id) return Effect.void
          const listed = input.background.map((item) => {
            if (item.kind === "subagent") return `subagent ${item.childSessionID}`
            return item.kind
          })
          return Ref.update(idles, (all) => [...all, listed.join(",")])
        })
        // The child works a few seconds in a foreground shell, past the parent's own turn.
        const call = callFor("subagent", { agent: LAW_CHILD, description: "law busy child", prompt: callFor("shell", { command: "sleep 3" }) })
        yield* probe.turn(parent.id, ctx.session.prompt({ sessionID: parent.id, text: call }))
        const children = (yield* ctx.session.list({ parentID: parent.id })).data
        yield* ensure(children.length === 1, `the call made ${children.length} children`)
        const child = children[0]!
        // The child's notice wakes the parent, whose turn on it ends in a second idle.
        for (let waited = 0; (yield* Ref.get(idles)).length < 2 && waited < 60_000; waited += 100) yield* Effect.sleep("100 millis")
        yield* settle
        const seen = yield* Ref.get(idles)
        yield* ensure(seen[0] === `subagent ${child.id}`, `the parent's first idle listed [${seen[0] ?? "no idle"}], not its running child`)
        yield* ensure(seen.length >= 2 && seen.at(-1) === "", `after the child's notice the parent's idles listed ${seen.map((line) => `[${line}]`).join(" ")}`)
      }),
  },
  {
    name: LAW.hooks,
    operations: ["tool.hook", "tool.transform"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const seen = yield* Ref.make<ReadonlyArray<string>>([])
        const session = yield* fresh(ctx)
        const mine = (sessionID: string) => sessionID === session.id
        yield* ctx.tool.transform((editor) =>
          editor.add({
            name: "law_hooked",
            description: "echoes its text",
            // A direct tool, as the rift tool the orchestrate plugin hooks is.
            options: { codemode: false },
            input: Schema.Struct({ text: Schema.String }),
            execute: (input) => Effect.succeed({ content: `law: echoed ${input.text}` }),
          }),
        )
        yield* ctx.tool.hook("execute.before", (event) =>
          Effect.gen(function* () {
            if (!mine(event.sessionID) || event.tool !== "law_hooked") return
            const asked = Schema.decodeUnknownOption(Schema.Struct({ text: Schema.String }))(event.input)
            yield* Ref.update(seen, (all) => [...all, `before ${Option.match(asked, { onNone: () => "?", onSome: (input) => input.text })}`])
            if (Option.exists(asked, (input) => input.text === "refuse")) return yield* new Tool.Error({ message: "law: refused by the hook" })
            event.input = { text: "changed" }
          }),
        )
        yield* ctx.tool.hook("execute.after", (event) =>
          Effect.gen(function* () {
            if (!mine(event.sessionID) || event.tool !== "law_hooked") return
            yield* Ref.update(seen, (all) => [...all, `after ${event.status}`])
            if (event.status === "completed") event.result = { ...event.result, content: "law: after the hook" }
          }),
        )
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: callFor("law_hooked", { text: "asked" }) }))
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: callFor("law_hooked", { text: "refuse" }) }))
        const lines = (yield* Ref.get(seen)).join(",")
        yield* ensure(lines === "before asked,after completed,before refuse", `the tool hooks saw ${lines}`)
        const text = yield* contextText(ctx, session.id)
        yield* ensure(count(text, "law: after the hook") >= 1, "the model did not read the result execute.after left")
        yield* ensure(count(text, "law: echoed") === 0, "the model read the result execute.after replaced")
        yield* ensure(count(text, "law: refused by the hook") >= 1, "the model did not read the refusal's message")
      }),
  },
  {
    name: LAW.update,
    operations: ["tool.transform"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const wrapped = yield* Ref.make(0)
        yield* ctx.agent.transform((editor) =>
          editor.update(LAW_CHILD, (agent) => {
            agent.mode = "subagent"
          }),
        )
        yield* ctx.tool.transform((editor) =>
          editor.update("subagent", (tool) => {
            const execute = tool.execute
            tool.execute = (input, context) =>
              Ref.update(wrapped, (n) => n + 1).pipe(
                Effect.andThen(execute(input, context)),
                Effect.map((result) => ({ ...result, content: `law: through the wrapper\n${resultContent(result.content)}` })),
              )
          }),
        )
        const session = yield* fresh(ctx)
        const call = callFor("subagent", { agent: LAW_CHILD, description: "law wrapped", prompt: "law: the wrapped task" })
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: call }))
        yield* ensure((yield* Ref.get(wrapped)) === 1, `the wrapper ran ${yield* Ref.get(wrapped)} times`)
        yield* ensure(count(yield* contextText(ctx, session.id), "law: through the wrapper") >= 1, "the model did not read the wrapper's answer")
      }),
  },
  {
    name: LAW.shell,
    operations: ["shell.hook"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const seen = yield* Ref.make<ReadonlyArray<string>>([])
        yield* ctx.shell.hook("create.before", (event) =>
          Effect.gen(function* () {
            if (!event.command.includes("law-shell")) return
            yield* Ref.update(seen, (all) => [...all, event.command])
            event.env.LAW_SHELL = "set"
          }),
        )
        const session = yield* fresh(ctx)
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: callFor("shell", { command: "echo law-shell" }) }))
        const commands = (yield* Ref.get(seen)).join(",")
        yield* ensure(commands === "echo law-shell", `the create.before hook saw ${commands}`)
      }),
  },
  {
    name: LAW.compaction,
    operations: ["session.hook", "session.compact"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        yield* ctx.session.hook("compaction", (event) =>
          Effect.sync(() => {
            if (event.sessionID === session.id) event.messages.push({ role: "user", content: [{ type: "text", text: "law: kept for the summary" }] })
          }),
        )
        const seen = yield* Ref.make<ReadonlyArray<{ readonly id: string; readonly type: string; readonly text: string }>>([])
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["session.compaction.started", "session.compaction.ended"] }).pipe(
            Stream.runForEach((event) =>
              Effect.when(
                Ref.update(seen, (all) => [...all, { id: event.id, type: event.type, text: Option.getOrElse(Option.map(Schema.decodeUnknownOption(Summary)(event.data), (data) => data.text), () => "") }]),
                Effect.succeed(event.data.sessionID === session.id),
              ),
            ),
          ),
          { startImmediately: true },
        )
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: before the hooked compaction" }))
        yield* probe.turn(session.id, ctx.session.compact({ sessionID: session.id }))
        yield* ensure(count(yield* contextText(ctx, session.id), KEPT_IN_SUMMARY) === 1, "the compaction request did not carry the hook's message")
        // The compaction's start and end are one event each, each with an id of its own; the end carries the summary.
        const events = yield* Ref.get(seen)
        const types = events.map((event) => event.type).join(",")
        yield* ensure(types === "session.compaction.started,session.compaction.ended", `the compaction published ${types}`)
        yield* ensure(events[0]?.id !== events[1]?.id && events.every((event) => event.id !== ""), `the compaction events' ids were ${events.map((event) => event.id).join(",")}`)
        yield* ensure(events[1]?.text.includes(KEPT_IN_SUMMARY) === true, "the compaction's ended event does not carry its summary")
      }),
  },
  {
    name: LAW.compactionResult,
    operations: ["session.hook", "session.compact", "session.context"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const summary = "law: the hook's own summary"
        yield* ctx.session.hook("compaction", (event) =>
          Effect.sync(() => {
            if (event.sessionID === session.id) event.result = { summary }
          }),
        )
        const ended = yield* Ref.make<ReadonlyArray<string>>([])
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["session.compaction.ended"] }).pipe(
            Stream.runForEach((event) =>
              Effect.when(
                Ref.update(ended, (all) => [...all, Option.getOrElse(Option.map(Schema.decodeUnknownOption(Summary)(event.data), (data) => data.text), () => "")]),
                Effect.succeed(event.data.sessionID === session.id),
              ),
            ),
          ),
          { startImmediately: true },
        )
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: before the supplied compaction" }))
        yield* probe.turn(session.id, ctx.session.compact({ sessionID: session.id }))
        // The model's summary is never asked for: the compaction ends with the hook's, and the model's (law-names.ts
        // `answer`, SUMMARY) is nowhere in the session. The `model.request` hook still runs, as the request is built
        // before the hook's result is taken (core session/model-request.ts, then compaction.ts `deliver`).
        const texts = yield* Ref.get(ended)
        yield* ensure(texts.length === 1 && texts[0] === summary, `the compaction ended with [${texts.join(" | ")}], not the hook's summary`)
        const context = yield* contextText(ctx, session.id)
        yield* ensure(count(context, summary) === 1, "the session's context does not carry the hook's summary once")
        yield* ensure(count(context, SUMMARY.slice(SUMMARY.indexOf("- law"))) === 0, "the session's context carries the model's summary: the model was asked")
      }),
  },
  {
    name: LAW.switchModel,
    operations: ["session.switchModel", "session.get", "session.prompt", "session.hook", "event.subscribe"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        yield* ctx.session.hook("model.request", (event) =>
          Effect.when(
            Ref.update(asked, (all) => [...all, `${event.kind} ${event.model.providerID}/${event.model.id}`]),
            Effect.succeed(event.sessionID === session.id && event.kind === "primary"),
          ),
        )
        const selected = yield* Ref.make<ReadonlyArray<string>>([])
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["session.model.selected"] }).pipe(
            Stream.runForEach((event) =>
              Effect.when(
                Ref.update(selected, (all) => [...all, `${event.data.model.providerID}/${event.data.model.id}`]),
                Effect.succeed(event.data.sessionID === session.id),
              ),
            ),
          ),
          { startImmediately: true },
        )
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: before the switch" }))
        const sol = { providerID: Provider.ID.make("sim"), id: Model.ID.make(LAW_SOL.id) }
        yield* ctx.session.switchModel({ sessionID: session.id, model: sol })
        yield* waitFor(Ref.get(selected).pipe(Effect.map((all) => all.length > 0)), "switchModel published no session.model.selected")
        const info = yield* ctx.session.get({ sessionID: session.id })
        yield* ensure(info.model?.providerID === "sim" && info.model.id === LAW_SOL.id, `get answers the model ${info.model?.providerID}/${info.model?.id}`)
        // The same model again, at its default variant named, changes nothing.
        yield* ctx.session.switchModel({ sessionID: session.id, model: { ...sol, variant: Model.VariantID.make("default") } })
        yield* settle
        const events = (yield* Ref.get(selected)).join(",")
        yield* ensure(events === `sim/${LAW_SOL.id}`, `the selections published were ${events}`)
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: after the switch" }))
        const requests = (yield* Ref.get(asked)).join(",")
        yield* ensure(requests === `primary sim/sim-model,primary sim/${LAW_SOL.id}`, `the requests went to ${requests}`)
      }),
  },
  {
    name: LAW.compactionEnded,
    operations: ["session.hook", "session.compact", "session.switchModel"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const seen = yield* Ref.make<ReadonlyArray<string>>([])
        const sol = { providerID: Provider.ID.make("sim"), id: Model.ID.make(LAW_SOL.id) }
        yield* ctx.session.hook("model.request", (event) =>
          Effect.when(
            Ref.update(seen, (all) => [...all, `${event.kind} ${event.model.id}`]),
            Effect.succeed(event.sessionID === session.id && event.kind !== "title"),
          ),
        )
        yield* ctx.session.hook("experimental.compaction.ended", (event) =>
          Effect.gen(function* () {
            if (event.sessionID !== session.id) return
            yield* Ref.update(seen, (all) => [...all, `ended ${event.reason} ${event.agent} ${event.model.id}`])
            yield* ctx.session.switchModel({ sessionID: session.id, model: sol })
          }).pipe(Effect.orDie),
        )
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: before the compaction that switches" }))
        yield* probe.turn(session.id, ctx.session.compact({ sessionID: session.id }))
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: after the compaction that switched" }))
        const order = (yield* Ref.get(seen)).join(",")
        yield* ensure(
          order === `primary sim-model,compaction sim-model,ended manual build sim-model,primary ${LAW_SOL.id}`,
          `the requests and the hook came as ${order}`,
        )
      }),
  },
  {
    name: LAW.compactionFailed,
    operations: ["session.hook", "session.compact", "session.context"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const ended = yield* Ref.make(0)
        // The summary request is refused as a bad request: no retry, the compaction fails.
        yield* ctx.session.hook("http.response", (event) =>
          Effect.sync(() => {
            if (event.sessionID !== session.id || event.kind !== "compaction") return
            event.response = new Response(`{"error":{"message":"law: the summary is refused"}}`, { status: 400, headers: { "content-type": "application/json" } })
          }),
        )
        yield* ctx.session.hook("experimental.compaction.ended", (event) => Effect.when(Ref.update(ended, (n) => n + 1), Effect.succeed(event.sessionID === session.id)))
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: before the failed compaction" }))
        yield* probe.turn(session.id, ctx.session.compact({ sessionID: session.id })).pipe(Effect.ignore)
        yield* settle
        const messages = yield* ctx.session.context({ sessionID: session.id })
        const kinds = messages.map((message) => {
          if (message.type === "compaction") return `compaction ${message.status}`
          return message.type
        })
        // After the turn's answer; real OpenCode also keeps its idle marks there, which the world does not model.
        yield* ensure(kinds.lastIndexOf("compaction failed") > kinds.lastIndexOf("assistant"), `the context is ${kinds.join(",")}`)
        yield* ensure(!kinds.includes("compaction completed"), `the context holds ${kinds.join(",")}`)
        yield* ensure(count(yield* contextText(ctx, session.id), "law: before the failed compaction") === 1, "the failed compaction cut the conversation")
        yield* ensure((yield* Ref.get(ended)) === 0, "experimental.compaction.ended ran for a failed compaction")
      }),
  },
  {
    name: LAW.switchAgent,
    operations: ["agent.transform", "session.switchAgent", "session.create", "session.get", "session.prompt", "session.hook", "event.subscribe"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const agent = "law-switched"
        yield* ctx.agent.transform((editor) =>
          editor.update(agent, (entry) => {
            entry.description = "law: an agent a session switches to"
            entry.mode = "primary"
          }),
        )
        yield* settle
        const sol = { providerID: Provider.ID.make("sim"), id: Model.ID.make(LAW_SOL.id) }
        const session = yield* ctx.session.create({ title: "law", model: sol })
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        yield* ctx.session.hook("model.request", (event) =>
          Effect.when(
            Ref.update(asked, (all) => [...all, `${event.agent} ${event.model.id}`]),
            Effect.succeed(event.sessionID === session.id && event.kind === "primary"),
          ),
        )
        const selected = yield* Ref.make<ReadonlyArray<string>>([])
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["session.agent.selected"] }).pipe(
            Stream.runForEach((event) =>
              Effect.when(Ref.update(selected, (all) => [...all, String(event.data.agent)]), Effect.succeed(event.data.sessionID === session.id)),
            ),
          ),
          { startImmediately: true },
        )
        yield* ctx.session.switchAgent({ sessionID: session.id, agent: Agent.ID.make(agent) })
        yield* waitFor(Ref.get(selected).pipe(Effect.map((all) => all.length > 0)), "switchAgent published no session.agent.selected")
        const info = yield* ctx.session.get({ sessionID: session.id })
        yield* ensure(info.agent === agent, `get answers the agent ${String(info.agent)}`)
        yield* ensure(info.model?.id === LAW_SOL.id, `the switch changed the model to ${info.model?.providerID}/${info.model?.id}`)
        // The same agent again changes nothing.
        yield* ctx.session.switchAgent({ sessionID: session.id, agent: Agent.ID.make(agent) })
        yield* settle
        const events = (yield* Ref.get(selected)).join(",")
        yield* ensure(events === agent, `the selections published were ${events}`)
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: after the switch" }))
        const requests = (yield* Ref.get(asked)).join(",")
        yield* ensure(requests === `${agent} ${LAW_SOL.id}`, `the requests went as ${requests}`)
      }),
  },
  {
    name: LAW.wake,
    operations: ["session.hook", "session.prompt", "session.synthetic", "session.switchModel"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const seen = yield* Ref.make<ReadonlyArray<string>>([])
        const sol = { providerID: Provider.ID.make("sim"), id: Model.ID.make(LAW_SOL.id) }
        yield* ctx.session.hook("model.request", (event) =>
          Effect.when(Ref.update(seen, (all) => [...all, `${event.kind} ${event.model.id}`]), Effect.succeed(event.sessionID === session.id && event.kind === "primary")),
        )
        yield* ctx.session.hook("experimental.wake", (event) =>
          Effect.gen(function* () {
            if (event.sessionID !== session.id) return
            const woken = (yield* Ref.get(seen)).filter((entry) => entry === "wake").length
            yield* Ref.update(seen, (all) => [...all, "wake"])
            // The second wake switches: the request it starts is the new model's.
            if (woken === 1) yield* ctx.session.switchModel({ sessionID: session.id, model: sol })
          }).pipe(Effect.orDie),
        )
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: the first wake" }))
        yield* probe.turn(
          session.id,
          ctx.session.synthetic({ sessionID: session.id, text: "law: the second wake", description: "law", resume: true }),
        )
        const order = (yield* Ref.get(seen)).join(",")
        yield* ensure(order === `wake,primary sim-model,wake,primary ${LAW_SOL.id}`, `the wakes and requests came as ${order}`)
      }),
  },
  {
    name: LAW.step,
    operations: ["session.hook", "session.prompt", "session.synthetic", "session.context"],
    // Where the wakes tell a running turn what it has not read yet (cmd/wake/server.ts): in the request the step makes.
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const seen = yield* Ref.make<ReadonlyArray<string>>([])
        const note = (line: string) => Ref.update(seen, (all) => [...all, line])
        yield* ctx.session.hook("experimental.step", (event) =>
          Effect.gen(function* () {
            if (event.sessionID !== session.id) return
            yield* note(`step, first ${String(event.first)}`)
            if (!event.first) yield* ctx.session.synthetic({ sessionID: session.id, text: "law: told at the step", description: "law", delivery: "steer", resume: false })
          }).pipe(Effect.orDie),
        )
        yield* ctx.session.hook("model.request", (event) =>
          Effect.gen(function* () {
            if (event.sessionID !== session.id || event.kind !== "primary") return
            yield* note(`request ${count(yield* contextText(ctx, session.id), "law: told at the step")}`)
          }).pipe(Effect.orDie),
        )
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: callFor("shell", { command: "echo law" }) }))
        const order = (yield* Ref.get(seen)).join(", ")
        yield* ensure(order === "step, first true, request 0, step, first false, request 1", `the steps and requests came as ${order || "(none)"}`)
      }),
  },
  {
    name: LAW.move,
    operations: ["session.move", "session.get", "session.prompt", "session.context", "event.subscribe"],
    // The test host makes the folder beside the law folder (tests/host-laws/real.ts); the world keeps no folders.
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const home = ctx.location.directory
        const away = AbsolutePath.make(`${home}${LAW_MOVED}`)
        const moves = yield* Ref.make<ReadonlyArray<string>>([])
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["session.moved"] }).pipe(
            Stream.runForEach((event) =>
              Effect.when(Ref.update(moves, (all) => [...all, event.data.location.directory]), Effect.succeed(event.data.sessionID === session.id)),
            ),
          ),
          { startImmediately: true },
        )
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: before the move" }))
        const ownRequests = probe.requests.pipe(Effect.map((all) => all.filter((request) => request.sessionID === session.id).length))
        /** Moves the idle session to `directory`, and waits until it is there. */
        const moveTo = (directory: AbsolutePath) =>
          Effect.gen(function* () {
            yield* ctx.session.move({ sessionID: session.id, directory })
            for (let waited = 0; (yield* ctx.session.get({ sessionID: session.id })).location.directory !== directory; waited += 100) {
              if (waited > 10_000) return yield* Effect.fail(new LawBroken({ message: `the session is not in ${directory} 10 s after the move` }))
              yield* Effect.sleep("100 millis")
            }
          })
        /** Prompts the session, and waits until the model's answer is in its context: the prompt and the answer both name `heard`. */
        const answered = (text: string, heard: string) =>
          Effect.gen(function* () {
            yield* ctx.session.prompt({ sessionID: session.id, text })
            for (let waited = 0; count(yield* contextText(ctx, session.id), heard) < 2; waited += 100) {
              if (waited > 60_000) return yield* Effect.fail(new LawBroken({ message: `the moved session did not answer "${text}" within 60 s` }))
              yield* Effect.sleep("100 millis")
            }
            yield* settle
          })
        const before = yield* ownRequests
        yield* moveTo(away)
        yield* settle
        yield* ensure((yield* ownRequests) === before, "the move of an idle session asked the model")
        // Moved, its turn is the new location's: this copy's model.request hook does not see it.
        yield* answered("law: after the move", "after the move")
        yield* ensure((yield* ownRequests) === before, "this location's model.request hook ran for a session moved away")
        yield* moveTo(home)
        yield* answered("law: back home", "back home")
        yield* ensure((yield* ownRequests) > before, "this location's model.request hook did not run for a session moved back")
        const seen = (yield* Ref.get(moves)).join(",")
        yield* ensure(seen === `${away},${home}`, `the session.moved events were ${seen}`)
      }),
  },
  {
    name: LAW.window,
    operations: ["agent.transform", "session.create"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        yield* ctx.agent.transform((editor) =>
          editor.update(LAW_WINDOW, (agent) => {
            agent.request.settings.compactionWindow = WINDOW_TOKENS
          }),
        )
        const compacted = (sessionID: SessionID) =>
          ctx.session.context({ sessionID }).pipe(
            Effect.map((messages) => messages.filter((message) => Schema.is(Schema.Struct({ type: Schema.Literal("compaction"), reason: Schema.Literal("auto") }))(message)).length),
          )
        const windowed = yield* ctx.session.create({ title: "law", agent: Agent.ID.make(LAW_WINDOW) })
        const plain = yield* fresh(ctx)
        for (const session of [windowed, plain]) {
          yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: the first turn" }))
          yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: the second turn" }))
        }
        yield* ensure((yield* compacted(windowed.id)) >= 1, "the session on the windowed agent was not compacted automatically")
        yield* ensure((yield* compacted(plain.id)) === 0, "a session without the window was compacted")
      }),
  },
  {
    name: LAW.options,
    operations: ["options", "location"],
    check: (ctx) =>
      Effect.gen(function* () {
        yield* ensure(
          Schema.is(Schema.Struct({ law: Schema.Literal("probe"), depth: Schema.Literal(2) }))(ctx.options),
          "the options are not the configured ones",
        )
        yield* ensure(ctx.location.directory.endsWith(`/${LAW_FOLDER}`), `the location was ${ctx.location.directory}`)
      }),
  },
  {
    name: LAW.report,
    operations: ["session.create", "session.prompt", "session.context"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const parent = yield* fresh(ctx)
        const child = yield* ctx.session.create({ parentID: parent.id, title: "law child" })
        // The child's turn ends with an answer; its report wakes the parent into a turn of its own.
        yield* probe.turn(parent.id, probe.turn(child.id, ctx.session.prompt({ sessionID: child.id, text: "law: child report" })))
        const messages = yield* ctx.session.context({ sessionID: parent.id })
        const reports = messages.flatMap((message) => Arr.fromOption(Schema.decodeUnknownOption(Report)(message)))
        yield* ensure(reports.length === 1, `the parent holds ${reports.length} subagent reports`)
        const [report] = reports
        yield* ensure(report?.metadata.childID === child.id, `the report names ${report?.metadata.childID ?? "no child"}, not the child`)
        yield* ensure(report?.description === "law child", `the report's description is ${report?.description ?? "none"}`)
        yield* ensure(Option.exists(Option.fromNullishOr(report), (found) => found.text.includes("heard child report")), "the report does not carry the child's answer")
        const primary = (yield* probe.requests).filter((request) => request.sessionID === parent.id && request.kind === "primary")
        yield* ensure(primary.length === 1, `the report brought the parent ${primary.length} requests`)
        const text = yield* contextText(ctx, parent.id)
        yield* ensure(text.indexOf("heard child report") < text.lastIndexOf("heard"), "the parent's turn did not follow the report")
      }),
  },
  {
    name: LAW.located,
    operations: ["event.subscribe", "session.create", "session.prompt"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const seen = yield* Ref.make<ReadonlySet<string>>(new Set())
        yield* Effect.forkScoped(
          ctx.event
            .subscribe({ types: ["session.inbox.enqueued", "session.execution.started", "session.execution.succeeded"] })
            .pipe(Stream.runForEach((event) => Ref.update(seen, (all) => new Set([...all, String(event.data.sessionID)])))),
          { startImmediately: true },
        )
        const directory = `${ctx.location.directory.slice(0, -LAW_FOLDER.length)}${ELSEWHERE_FOLDER}`
        const elsewhere = yield* ctx.session.create({ location: { directory: AbsolutePath.make(directory) }, title: "law elsewhere" })
        yield* ctx.session.prompt({ sessionID: elsewhere.id, text: "law: elsewhere" })
        // Its events are not this copy's to hear: wait for its answer through the context instead.
        for (let waited = 0; count(yield* contextText(ctx, elsewhere.id), "heard elsewhere") === 0; waited += 100) {
          if (waited > 60_000) return yield* Effect.fail(new LawBroken({ message: "the session elsewhere was not answered within 60 s" }))
          yield* Effect.sleep("100 millis")
        }
        const here = yield* fresh(ctx)
        yield* probe.turn(here.id, ctx.session.prompt({ sessionID: here.id, text: "law: here" }))
        const heard = yield* Ref.get(seen)
        yield* ensure(heard.has(here.id), "the plugin did not hear its own location's session")
        yield* ensure(!heard.has(elsewhere.id), "the plugin heard a session in another location")
      }),
  },
  {
    // Memory's digest rides on it: the part the hooks add is in every request of the session that sends the conversation.
    name: LAW.system,
    operations: ["session.hook", "session.get", "session.compact"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        // No title given, so the host asks the model for one: the title request runs neither hook.
        const session = yield* ctx.session.create({})
        const seen = yield* Ref.make<ReadonlyArray<string>>([])
        /** The system prompt each primary request's context hook was given, before it added its part. */
        const prompts = yield* Ref.make<ReadonlyArray<string>>([])
        const hooked = (name: "context" | "compaction") => (event: { readonly sessionID: string; system: Array<{ type: "text"; text: string }> }) =>
          Effect.gen(function* () {
            if (event.sessionID !== session.id) return
            const instructed = event.system.some((part) => part.text.trim() !== "")
            yield* Ref.update(seen, (all) => [...all, `${name} ${String(instructed)}`])
            if (name === "context") yield* Ref.update(prompts, (all) => [...all, event.system.map((part) => part.text).join("\n")])
            event.system.push({ type: "text", text: `law: ${name} part` })
          })
        yield* ctx.session.hook("context", hooked("context"))
        yield* ctx.session.hook("compaction", hooked("compaction"))
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: system" }))
        const text = yield* contextText(ctx, session.id)
        yield* ensure(count(text, "heard context part|system") === 1, "the model did not read the part the context hook added before the prompt")
        // A second turn: the host gives the hook the same system prompt, so a part added last keeps the cached prefix.
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: system again" }))
        const given = yield* Ref.get(prompts)
        yield* ensure(given.length === 2 && given[0] === given[1], `the context hook was given ${given.length} system prompts, ${new Set(given).size} distinct`)
        yield* probe.turn(session.id, ctx.session.compact({ sessionID: session.id, reason: "auto" }))
        const kinds = (kind: string) => probe.requests.pipe(Effect.map((all) => all.filter((request) => request.sessionID === session.id && request.kind === kind).length))
        for (let waited = 0; (yield* kinds("title")) === 0; waited += 100) {
          if (waited > 60_000) return yield* Effect.fail(new LawBroken({ message: "the host asked for no title within 60 s" }))
          yield* Effect.sleep("100 millis")
        }
        yield* settle
        const lines = yield* Ref.get(seen)
        const ran = (name: string) => lines.filter((entry) => entry === `${name} true`).length
        yield* ensure(lines.every((entry) => entry.endsWith(" true")), `a hook saw a system prompt without the host's instructions: ${lines.join(", ")}`)
        const primary = yield* kinds("primary")
        yield* ensure(ran("context") === primary && primary === 2, `the context hook ran ${ran("context")} times for ${primary} primary requests`)
        const compactions = yield* kinds("compaction")
        yield* ensure(ran("compaction") === compactions && compactions === 1, `the compaction hook ran ${ran("compaction")} times for ${compactions} compaction requests`)
        const first = yield* ctx.session.get({ sessionID: session.id })
        const other = yield* ctx.session.get({ sessionID: (yield* fresh(ctx)).id })
        // Which project is the host's (a repository's id, or `global` outside one): the real run's law folder sits in a
        // repository, so only the sharing is a law.
        yield* ensure(first.projectID !== "" && first.projectID === other.projectID, `two sessions of one location are in projects ${first.projectID} and ${other.projectID}`)
      }),
  },
  {
    // What mail reads of a session and the inbox it writes to (mods/mail/opencode/sessions.ts).
    name: LAW.mail,
    operations: ["session.get", "session.synthetic", "session.hook", "session.prompt"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const nowhere = SessionID.make("ses_lawnowhere000001")
        const missing = yield* Effect.flip(ctx.session.get({ sessionID: nowhere }))
        yield* ensure(Schema.is(Schema.Struct({ _tag: Schema.Literal("Session.NotFoundError") }))(missing), "get of an unknown id did not fail as not found")
        const refused = yield* Effect.flip(ctx.session.synthetic({ sessionID: nowhere, text: "law: nowhere", description: "law", resume: true }))
        yield* ensure(Schema.is(Schema.Struct({ _tag: Schema.Literal("Session.NotFoundError") }))(refused), "a synthetic message to an unknown id did not fail as not found")

        const session = yield* fresh(ctx)
        const runs = (info: SessionInfo) =>
          Option.match(Option.map(Option.fromNullishOr(info.time.busy), DateTime.toEpochMillis), {
            onNone: () => false,
            onSome: (busy) =>
              Option.match(Option.map(Option.fromNullishOr(info.time.idle), DateTime.toEpochMillis), { onNone: () => true, onSome: (idle) => busy > idle }),
          })
        const seen = yield* Ref.make<ReadonlyArray<boolean>>([])
        const steered = yield* Ref.make(false)
        yield* ctx.session.hook("model.request", (input) =>
          Effect.gen(function* () {
            if (input.sessionID !== session.id || input.kind !== "primary") return
            const info = yield* ctx.session.get({ sessionID: session.id })
            yield* Ref.update(seen, (all) => [...all, runs(info)])
            if (yield* Ref.getAndSet(steered, true)) return
            yield* ctx.session.synthetic({ sessionID: session.id, text: "law: steered while running", description: "law", resume: true })
          }).pipe(Effect.orDie),
        )
        yield* Effect.sleep(STEP)
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: running" }))
        const during = yield* Ref.get(seen)
        yield* ensure(during.length >= 2 && during.every((running) => running), `while it ran, get answered running ${during.join(",")}`)
        const rested = yield* ctx.session.get({ sessionID: session.id })
        yield* ensure(!runs(rested), "get answered running once the session rested")
        const updated = DateTime.toEpochMillis(rested.time.updated)
        yield* ensure(updated > DateTime.toEpochMillis(session.time.updated), "the session's last update did not move with its turn")
        const text = yield* contextText(ctx, session.id)
        yield* ensure(count(text, "law: steered while running") === 1, `the session holds the steer ${count(text, "law: steered while running")} times`)
        yield* ensure(count(text, "heard running|steered while running") === 1, "no request after the steer carried it")

        // A parcel that arrives twice comes under one id (mods/mail/model.ts receive): the first admission wins.
        const once = { id: SessionMessage.ID.make(`msg_mail_law_${session.id}`), sessionID: session.id, text: "law: a parcel twice", description: "law", resume: true }
        yield* probe.turn(session.id, ctx.session.synthetic(once))
        yield* ctx.session.synthetic(once)
        yield* settle
        const held = count(yield* contextText(ctx, session.id), "law: a parcel twice")
        yield* ensure(held === 1, `a synthetic admitted twice under one id is held ${held} times`)
      }),
  },
  {
    name: LAW.automation,
    operations: ["experimental.automation", "tool.transform"],
    check: (ctx) =>
      Effect.gen(function* () {
        const called = yield* Deferred.make<{ readonly sessionID: string; readonly messageID: string; readonly automation: string; readonly codemode: boolean }>()
        yield* ctx.tool.transform((editor) => {
          editor.add({
            name: LAW_AUTOMATION_TOOL,
            description: "Notes that an automation's program called it.",
            input: Schema.Struct({ said: Schema.String }),
            execute: (input, call) =>
              Deferred.succeed(called, { sessionID: call.sessionID, messageID: call.messageID, automation: call.automation?.id ?? "", codemode: call.codemode === true }).pipe(
                Effect.as({ content: `noted ${input.said}` }),
              ),
          })
        })
        const session = yield* fresh(ctx)
        const mine = ctx.experimental.automation.list({ sessionID: session.id }).pipe(Effect.orDie)
        const refusal = (request: Parameters<Plugin.Context["experimental"]["automation"]["create"]>[0]) =>
          ctx.experimental.automation.create(request).pipe(
            Effect.match({ onFailure: (error) => String(error), onSuccess: (row) => `created ${row.id}` }),
          )
        const code = (body: string) => ({ type: "code" as const, code: body })
        const every = yield* refusal({ sessionID: session.id, name: "law every", trigger: { type: "every", every: "5 seconds" }, action: code(`await tools.${LAW_AUTOMATION_TOOL}({ said: "every" })`) })
        yield* ensure(every.includes("at least 15 seconds"), `an every of 5 s answered: ${every}`)
        const now = yield* Clock.currentTimeMillis
        const past = yield* refusal({ sessionID: session.id, name: "law past", trigger: { type: "at", at: DateTime.formatIso(DateTime.makeUnsafe(now - 60_000)) }, action: code(`await tools.${LAW_AUTOMATION_TOOL}({ said: "past" })`) })
        yield* ensure(past.includes("in the past"), `a time in the past answered: ${past}`)
        const unknown = yield* refusal({ sessionID: session.id, name: "law unknown", trigger: { type: "at", at: "in 1 hour" }, action: code("await tools.law_no_such_tool({})") })
        yield* ensure(unknown.includes("law_no_such_tool"), `a tool Code Mode lacks answered: ${unknown}`)
        yield* ensure((yield* mine).length === 0, "a refused create left a row")

        const row = yield* ctx.experimental.automation.create({
          sessionID: session.id,
          name: "law row",
          trigger: { type: "at", at: "in 2 seconds" },
          action: { type: "code", code: `const said = await tools.${LAW_AUTOMATION_TOOL}({ said: "ran" }); console.log(said); return { state: { runs } }`, args: { law: true } },
        })
        const listed = (yield* mine).filter((each) => each.id === row.id)
        yield* ensure(listed.length === 1 && listed[0]?.status === "active" && listed[0].runCount === 0 && listed[0].trigger.type === "at", `the new row lists as ${listed.map((each) => `${each.status} ${each.runCount}`).join()}`)
        yield* waitFor(Deferred.isDone(called), "the row's program never called the tool")
        const seen = yield* Deferred.await(called)
        yield* ensure(seen.automation === row.id && seen.codemode, `the call carried automation ${seen.automation || "none"}, codemode ${seen.codemode}`)
        yield* ensure(seen.sessionID === session.id && seen.messageID.includes(row.id), `the call ran in ${seen.sessionID} as ${seen.messageID}`)
        const ended = mine.pipe(Effect.map((rows) => rows.filter((each) => each.id === row.id && each.status === "done" && each.runCount === 1)))
        yield* waitFor(Effect.map(ended, (rows) => rows.length === 1), "the row is not done after one run")
        const done = (yield* ended)[0]
        const output = Option.getOrElse(Option.fromNullishOr(done?.lastOutput), () => "none")
        yield* ensure(output.includes("noted ran"), `the row keeps the output ${output}`)
        yield* ensure(Schema.is(Schema.Struct({ runs: Schema.Literal(0) }))(done?.state), `the row keeps the state ${Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(done?.state)}`)
        yield* ensure(Option.isNone(Option.fromNullishOr(done?.nextDueAt)), "a done at row is still due")
        yield* ctx.experimental.automation.delete({ automationID: row.id }).pipe(Effect.orDie)
        yield* ensure((yield* mine).every((each) => each.id !== row.id), "the row is listed after delete")
        const again = yield* ctx.experimental.automation.delete({ automationID: row.id }).pipe(Effect.match({ onFailure: () => "refused", onSuccess: () => "deleted" }))
        yield* ensure(again === "refused", "a second delete of the row was taken")

        // A program that only logs returns nothing: the run finishes, and the row keeps its logs.
        const quiet = yield* ctx.experimental.automation.create({ sessionID: session.id, name: "law quiet", trigger: { type: "at", at: "in 2 seconds" }, action: code(`console.log("law: quiet")`) })
        const settled = mine.pipe(Effect.map((rows) => rows.filter((each) => each.id === quiet.id && each.status === "done")))
        yield* waitFor(Effect.map(settled, (rows) => rows.length === 1), "the quiet row is not done after its time")
        const quieted = (yield* settled)[0]
        yield* ensure(quieted?.runCount === 1 && quieted.lastOutcome !== "failed", `a program that returns nothing ran as ${quieted?.lastOutcome}, ${quieted?.runCount} runs: ${quieted?.lastOutput}`)
        yield* ensure(Option.getOrElse(Option.fromNullishOr(quieted?.lastOutput), () => "").includes("law: quiet"), "the quiet row does not keep its logs")
        yield* ctx.experimental.automation.delete({ automationID: quiet.id }).pipe(Effect.orDie)
      }),
  },
  {
    // What tells a plugin a child answers again after a hold (mods/orchestrate/opencode/held-notices.ts).
    name: LAW.parts,
    operations: ["event.subscribe", "tool.transform", "session.prompt", "session.context"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const tool = "law_parts"
        yield* ctx.tool.transform((editor) =>
          editor.add({ name: tool, description: "Answers, for the parts law.", options: { codemode: false }, input: Schema.Struct({}), execute: () => Effect.succeed({ content: "law: parts answered" }) }),
        )
        const seen = yield* Ref.make<ReadonlyArray<string>>([])
        const see = (sessionID: string, line: string) => Effect.when(Ref.update(seen, (all) => [...all, line]), Effect.succeed(sessionID === session.id))
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["session.step.first-token", "session.reasoning.started", "session.text.started", "session.tool.called"] }).pipe(
            Stream.runForEach((event) => see(event.data.sessionID, `${event.type} ${event.data.assistantMessageID}`)),
          ),
          { startImmediately: true },
        )
        const assistants = ctx.session.context({ sessionID: session.id }).pipe(Effect.map((messages) => messages.filter((message) => message.type === "assistant").map((message) => message.id)))
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: REASONED }))
        const answered = (yield* assistants)[0]
        const thought = (yield* Ref.getAndSet(seen, [])).join(", ")
        yield* ensure(thought === `session.step.first-token ${answered}, session.reasoning.started ${answered}, session.text.started ${answered}`, `a reasoned answer published ${thought}`)
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: callFor(tool, {}) }))
        const [, asked, last] = yield* assistants
        const called = (yield* Ref.get(seen)).filter((line) => line.endsWith(` ${asked}`)).join(", ")
        yield* ensure(called === `session.step.first-token ${asked}, session.tool.called ${asked}`, `a step that calls a tool published ${called}`)
        const after = (yield* Ref.get(seen)).filter((line) => line.startsWith("session.step.first-token ")).join(", ")
        yield* ensure(after === `session.step.first-token ${asked}, session.step.first-token ${last}`, `the two steps' first tokens were ${after}`)
      }),
  },
  {
    // The wakes read a shell's end from these (mods/wake/opencode/ends.ts).
    name: LAW.shells,
    operations: ["event.subscribe", "session.prompt"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        const command = "echo law-shells"
        const seen = yield* Ref.make<ReadonlyArray<string>>([])
        const started = yield* Ref.make(Option.none<string>())
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["shell.created", "shell.exited", "shell.deleted"] }).pipe(
            Stream.runForEach((event) =>
              Effect.gen(function* () {
                if (event.type === "shell.created") {
                  if (event.data.info.command !== command) return
                  yield* Ref.set(started, Option.some(event.data.info.id))
                  return yield* Ref.update(seen, (all) => [...all, "created"])
                }
                if (!Option.contains(yield* Ref.get(started), event.data.id)) return
                if (event.type === "shell.exited") return yield* Ref.update(seen, (all) => [...all, `exited ${event.data.status} ${event.data.exit}`])
                return yield* Ref.update(seen, (all) => [...all, "deleted"])
              }),
            ),
          ),
          { startImmediately: true },
        )
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: callFor("shell", { command, background: true }) }))
        const lines = Effect.map(Ref.get(seen), (all) => all.join(", "))
        yield* waitFor(Effect.map(lines, (all) => all.includes("exited")), "the background shell published no end")
        yield* ensure((yield* lines) === "created, exited exited 0", `the background shell published ${yield* lines}`)
        yield* probe.client({ action: "forget", shellID: Option.getOrElse(yield* Ref.get(started), () => "") })
        yield* waitFor(Effect.map(lines, (all) => all.includes("deleted")), "the removed shell published no shell.deleted")
        yield* ensure((yield* lines) === "created, exited exited 0, deleted", `the removed shell published ${yield* lines}`)
      }),
  },
  {
    name: LAW.interrupt,
    operations: ["session.interrupt", "session.hook", "session.prompt", "event.subscribe"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const { id: sessionID } = yield* fresh(ctx)
        const interrupt = Effect.flatMap(Effect.suspend(() => ctx.session.interrupt({ sessionID })), (reply) => readStopReply(reply, { onExcessProperty: "error" }))
        const idle = yield* interrupt
        const entered = yield* Deferred.make<void>()
        const ended = yield* Deferred.make<string>()
        yield* Effect.scoped(Effect.gen(function* () {
          yield* ctx.session.hook("model.request", (input) => {
            if (input.sessionID !== sessionID || input.kind !== "primary") return Effect.void
            return Deferred.succeed(entered, void 0).pipe(Effect.andThen(Effect.never))
          })
          yield* Effect.forkScoped(ctx.event.subscribe({ types: ["session.execution.interrupted"] }).pipe(
            Stream.runForEach((event) => Effect.when(Deferred.succeed(ended, event.data.reason), Effect.succeed(event.data.sessionID === sessionID))),
          ), { startImmediately: true })
          yield* ctx.session.prompt({ sessionID, text: "law: interrupt running" })
          yield* Deferred.await(entered).pipe(Effect.timeout(STOP_WITNESS_DEADLINE))
          const live = yield* interrupt
          const reason = yield* Deferred.await(ended).pipe(Effect.timeout(STOP_WITNESS_DEADLINE))
          const again = yield* interrupt
          yield* ensure(!idle.interrupted && live.interrupted && !again.interrupted && reason === "user", `interrupt answered ${idle.interrupted}, ${live.interrupted}, ${again.interrupted}, the turn ended as ${reason}`)
        }))
        yield* probe.turn(sessionID, ctx.session.prompt({ sessionID, text: "law: interrupt fresh" }))
        yield* ensure((yield* contextText(ctx, sessionID)).includes("interrupt fresh"), "a fresh prompt was not answered after the interrupt")
      }),
  },
  {
    // The cache's keep-warm ping (mods/cache/plugin/keep-warm.ts).
    name: LAW.generate,
    operations: ["session.generate", "session.context", "session.prompt", "event.subscribe"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const session = yield* fresh(ctx)
        yield* probe.turn(session.id, ctx.session.prompt({ sessionID: session.id, text: "law: before generate" }))
        const before = yield* contextText(ctx, session.id)
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        const ran = yield* Ref.make(0)
        yield* ctx.session.hook("model.request", (event) => Effect.when(Ref.update(asked, (all) => [...all, event.kind]), Effect.succeed(event.sessionID === session.id)))
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["session.execution.started"] }).pipe(Stream.runForEach((event) => Effect.when(Ref.update(ran, (n) => n + 1), Effect.succeed(event.data.sessionID === session.id)))),
          { startImmediately: true },
        )
        const answer = yield* ctx.session.generate({ sessionID: session.id, prompt: "law: the ping" })
        yield* settle
        yield* ensure(answer.text.startsWith("heard ") && answer.text.includes("before generate") && answer.text.endsWith("the ping"), `the request was answered ${answer.text}`)
        yield* ensure(answer.tokens.input + answer.tokens.cache.read + answer.tokens.cache.write > 0, "the answer carries no usage")
        yield* ensure((yield* Ref.get(asked)).join() === "generate", `the requests were ${(yield* Ref.get(asked)).join()}`)
        yield* ensure((yield* Ref.get(ran)) === 0, "session.generate started an execution")
        yield* ensure((yield* contextText(ctx, session.id)) === before, "the session keeps something of the generated answer")
      }),
  },
  {
    name: LAW.plugins,
    operations: ["plugin.list"],
    check: (ctx) =>
      Effect.gen(function* () {
        const ids = (yield* ctx.plugin.list()).data.flatMap((plugin) => Option.toArray(Option.fromNullishOr(plugin.id)))
        yield* ensure(ids.filter((id) => id === LAW_RPC.id).length === 1, `the plugins were ${ids.join(", ")}`)
      }),
  },
  {
    // The pool reads the logins again on either (cmd/pool/server.ts).
    name: LAW.credentials,
    operations: ["event.subscribe", "integration.connection"],
    check: (ctx, probe) =>
      Effect.gen(function* () {
        const seen = yield* Ref.make<ReadonlyArray<string>>([])
        yield* Effect.forkScoped(
          ctx.event.subscribe({ types: ["credential.updated", "credential.switched"] }).pipe(
            Stream.runForEach((event) => Effect.when(Ref.update(seen, (all) => [...all, `${event.type} ${event.data.integrationID}`]), Effect.succeed(event.data.credentialID === LAW_KEY.id))),
          ),
          { startImmediately: true },
        )
        yield* probe.client({ action: "credential" })
        const lines = Effect.map(Ref.get(seen), (all) => all.join(", "))
        yield* waitFor(Effect.map(lines, (all) => all.includes("credential.switched")), "a new active login published no credential.switched")
        yield* ensure((yield* lines) === `credential.updated ${LAW_KEY.integrationID}, credential.switched ${LAW_KEY.integrationID}`, `the new login published ${yield* lines}`)
        const active = yield* ctx.integration.connection.active(LAW_KEY.integrationID)
        yield* ensure(active?.type === "credential" && active.id === LAW_KEY.id, "the new login is not the active one")
      }),
  },
]

/** The laws the kernel's cut rests on (HL1a, HL1b and HL1c of the kernel-wake spec): one world runs them apart from the rest (sim/law-world.ts). */
const KERNEL_NAMES: ReadonlySet<string> = new Set([LAW.idleStop, LAW.detached, LAW.detachedAsk])
export const KERNEL_LAWS = LAWS.filter((law) => KERNEL_NAMES.has(law.name))
/** Every other law. */
export const HOST_LAWS = LAWS.filter((law) => !KERNEL_NAMES.has(law.name))

/** A subagent's report in its parent, as `session.context` lists it, as much as the law reads. */
const Report = Schema.Struct({
  type: Schema.Literal("synthetic"),
  text: Schema.String,
  description: Schema.String,
  metadata: Schema.Struct({ source: Schema.Literal("subagent"), childID: Schema.String }),
})
