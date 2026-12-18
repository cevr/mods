// @reads all
// @reads-reason computed read at mods/cache/filestore/request-log.ts: try: () => readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => (error.code === "ENOE
// The plugin seam: the cache mod's server plugin on a stand-in host whose
// request hook and events the test drives, the ledger in memory, on the test
// clock. Each primary or compaction request a session sends becomes one ledger
// line once its step ends, judged against the request before: first, a hit,
// a changed prefix naming its first changed segment, an expiry, a pool login
// move, a compaction; a failed step writes nothing, and a broken ledger still
// answers the TUI's RPC. tests/cache.test.ts runs it in OpenCode.
import { gzipSync } from "node:zlib"
import { describe, expect, test } from "bun:test"
import type { Tool } from "@opencode/plugin/effect"
import { DateTime, Effect, Exit, Option, PubSub, Schema, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import * as Memory from "@dotfiles/opencode-cache/memory/request-log"
import type { CacheClock, SentClock, SessionSteps } from "@dotfiles/opencode-cache/request-log"
import Cache, { CACHE_TTL_HEADER, CREDENTIAL_HEADER, KEEP_WARM_HEADER, make, type Pinging } from "./server.ts"

type Host = Parameters<(typeof Cache)["effect"]>[0]
type Hook = (event: Record<string, unknown>) => Effect.Effect<void>
interface HostEvent {
  readonly type: string
  readonly data: Record<string, unknown>
}
type Ask = { readonly sessionID: string }
type Handlers = { readonly steps: (input: unknown) => Effect.Effect<SessionSteps>; readonly clock: (input: Ask) => Effect.Effect<CacheClock | {}> }

const MINUTE = 60_000
const TOOLS = [{ name: "shell", description: "Run a command.", input_schema: { type: "object" } }]

/** An Anthropic body on an hour's cache: a stable block, then one naming `day`, then the conversation. */
const body = (day: string, turns: number) => ({
  tools: TOOLS,
  system: [
    { type: "text", text: "You are a coding agent." },
    { type: "text", text: `Follow the rules.\n\nToday is ${day}.`, cache_control: { type: "ephemeral", ttl: "1h" } },
  ],
  messages: Array.from({ length: turns }, (_, index) => ({ role: index % 2 === 0 ? "user" : "assistant", content: `turn ${index}` })),
})

/** The subagent tool as the stand-in host offers it: it names its child in a progress before it prompts it, as the host's does. */
interface LeverContext {
  readonly sessionID: string
  readonly progress: (update: Readonly<Record<string, string>>) => Effect.Effect<void>
}
interface LeverTool {
  readonly name: string
  input: Schema.Decoder<unknown>
  execute: (input: Readonly<Record<string, string>>, context: LeverContext) => Effect.Effect<{ readonly output: Readonly<Record<string, string>> }, Tool.Error>
}
const SUBAGENT_TOOL: LeverTool = {
  name: "subagent",
  input: Schema.Struct({ agent: Schema.String, prompt: Schema.String, model: Schema.optionalKey(Schema.String) }),
  execute: (_input, context) =>
    context.progress({ sessionID: "ses_child_1", status: "running" }).pipe(Effect.as({ output: { sessionID: "ses_child_1", status: "running" } })),
}

/** A keep-warm ping the stand-in host sends when keep-warm asks: its body and the pool's lifetime for it. */
interface PingAsked {
  readonly body: ReturnType<typeof body>
  readonly ttl: string
  /** The provider's answer to the ping's request; 200 when absent. */
  readonly status?: number
  /** How many times the host tries a ping that fails (refused, or answered other than 200): its ModelRetry. */
  readonly tries?: number
}

const settle = Effect.promise(() => new Promise<void>((done) => setTimeout(done, 5)))

const start = (ledger: Memory.MemoryLedger, asked: Option.Option<PingAsked> = Option.none()) =>
  Effect.gen(function* () {
    const hooks: Record<string, Array<Hook>> = {}
    const storage = new Map<string, Schema.Json>()
    /** Sessions whose turn runs now; a `ses_child…` one is the root's running subagent. */
    const running = new Set<string>()
    const metadata = new Map<string, Readonly<Record<string, string>>>()
    const levers = new Map<string, LeverTool>()
    const time = (sessionID: string) => ({
      created: DateTime.makeUnsafe(0),
      updated: DateTime.makeUnsafe(0),
      idle: DateTime.makeUnsafe(1),
      ...Option.match(Option.liftPredicate(sessionID, (id) => running.has(id)), { onNone: () => ({}), onSome: () => ({ busy: DateTime.makeUnsafe(2) }) }),
    })
    /** Each keep-warm ping as `model.request` left its headers, and whether `http.request` refused it; each cost told the pool. */
    const pings: Array<{ readonly headers: Readonly<Record<string, string>>; readonly refused: boolean }> = []
    const spent: Array<number> = []
    // The ping goes through this host's hooks as a generate request; it reads 40k and writes 20 unless refused.
    const pinging: Pinging = () => ({
      ping: (sessionID) =>
        Option.match(asked, {
          onNone: () => Effect.succeed(Option.none()),
          onSome: (ping) =>
            Effect.gen(function* () {
              // The host tries a failed request again, as ModelRetry does (its waits between aside), until the ping's tries run out.
              for (let attempt = 1; ; attempt++) {
                const before = pings.length
                yield* send(sessionID, ping.body, { kind: "generate", ttl: ping.ttl, ...Option.match(Option.fromUndefinedOr(ping.status), { onNone: () => ({}), onSome: (status) => ({ status }) }) })
                const failed = pings.slice(before).some((each) => each.refused) || (ping.status ?? 200) !== 200
                if (!failed) return Option.some({ read: 40_000, write: 20, cost: 0.02 })
                if (attempt >= (ping.tries ?? 1)) return Option.none()
              }
            }),
        }),
      spent: (_sessionID, usage) => Effect.sync(() => void spent.push(usage.cost)),
    })
    const events = yield* PubSub.unbounded<HostEvent>()
    /** What the plugin told over its RPC's events: each `sent`. */
    const told: Array<{ readonly name: string; readonly data: SentClock }> = []
    let handlers: Handlers | undefined
    const host = {
      options: { host: "mac" },
      session: {
        hook: (name: string, callback: Hook) =>
          Effect.sync(() => {
            ;(hooks[name] ??= []).push(callback)
            return { dispose: Effect.void }
          }),
        // A session named `ses_child…` is a subagent's; any other a root's.
        get: ({ sessionID }: { readonly sessionID: string }) =>
          Effect.succeed({
            id: sessionID,
            parentID: Option.getOrUndefined(Option.liftPredicate("ses_root", () => sessionID.startsWith("ses_child"))),
            time: time(sessionID),
            model: { providerID: "anthropic", id: "claude-x" },
            metadata: metadata.get(sessionID),
          }),
        // The root's children that run.
        list: ({ parentID }: { readonly parentID: string }) =>
          Effect.succeed({ data: [...running].flatMap((id) => Option.toArray(Option.liftPredicate({ id, time: time(id) }, () => parentID === "ses_root" && id.startsWith("ses_child")))) }),
        update: (input: { readonly sessionID: string; readonly metadata: Readonly<Record<string, string>> }) => Effect.sync(() => void metadata.set(input.sessionID, input.metadata)),
      },
      location: { directory: "/work" },
      storage: {
        get: (key: string) => Effect.sync(() => storage.get(key)),
        set: (key: string, value: Schema.Json) => Effect.sync(() => void storage.set(key, value)),
        remove: (key: string) => Effect.sync(() => void storage.delete(key)),
        scan: ({ prefix }: { readonly prefix: string }) =>
          Effect.sync(() => ({ entries: [...storage].flatMap(([key, value]) => Option.toArray(Option.liftPredicate({ key, value }, () => key.startsWith(prefix)))) })),
      },
      // Opus-like prices for the model every request names, USD per million tokens.
      model: { list: () => Effect.succeed({ data: [{ providerID: "anthropic", id: "claude-x", cost: [{ input: 5, output: 25, cache: { read: 0.5, write: 6.25 } }] }] }) },
      tool: {
        transform: (edit: (editor: { readonly update: (name: string, change: (tool: LeverTool) => void) => void }) => void) =>
          Effect.sync(() => {
            edit({
              update: (name, change) => {
                const tool = { ...SUBAGENT_TOOL }
                change(tool)
                levers.set(name, tool)
              },
            })
            return { dispose: Effect.void }
          }),
      },
      // As the host does, a subscription hears only the types it names.
      event: {
        subscribe: ({ types }: { readonly types: ReadonlyArray<string> }) =>
          Stream.fromPubSub(events).pipe(Stream.filter((event) => types.includes(event.type))),
      },
      rpc: {
        register: (_definition: unknown, registered: Handlers) =>
          Effect.sync(() => {
            handlers = registered
            return { events: { emit: (name: string, data: SentClock) => Effect.sync(() => void told.push({ name, data })) }, dispose: Effect.void }
          }),
      },
    } as unknown as Host
    /** The plugin's copy runs in a scope of its own: a restart closes it and starts another on the same storage. */
    const boot = Effect.gen(function* () {
      const scope = yield* Scope.fork(yield* Scope.Scope)
      yield* make(() => Memory.layer(ledger), pinging).effect(host).pipe(Scope.provide(scope))
      yield* settle
      return scope
    })
    let copy = yield* boot
    const restart = Effect.gen(function* () {
      yield* Scope.close(copy, Exit.void)
      for (const name of Object.keys(hooks)) delete hooks[name]
      copy = yield* boot
    })

    /**
     * A request goes out on the session, as OpenCode sends it: `model.request`, where the pool names its login and
     * lifetime in headers, then `http.response`; auth has stripped the headers unless
     * `kept` (this plugin's hook first, or no auth plugin).
     */
    const send = Effect.fn("CacheServerTest.send")(function* (
      sessionID: string,
      json: unknown,
      options: {
        readonly kind?: string
        readonly login?: string
        readonly ttl?: string
        readonly kept?: boolean
        /** Headers on the request as the hook sees it: the auth plugin's signing, when its hook ran first. */
        readonly headers?: Record<string, string>
        /** The model it names; Anthropic's by default. */
        readonly model?: { readonly providerID: string; readonly id: string }
        /** Its body gzip-encoded, as the host sends OpenCode Go's (`content-encoding: gzip`). */
        readonly gzip?: boolean
        /** The provider's answer's status; 200 when absent. */
        readonly status?: number
      } = {},
    ) {
      const scope = { sessionID, agent: "build", model: options.model ?? { providerID: "anthropic", id: "claude-x" }, kind: options.kind ?? "primary" }
      const pool: Record<string, string> = {}
      if (options.login !== undefined) pool[CREDENTIAL_HEADER] = options.login
      if (options.ttl !== undefined) pool[CACHE_TTL_HEADER] = options.ttl
      const named = { ...scope, headers: { ...pool } }
      for (const callback of hooks["model.request"] ?? []) yield* callback(named)
      const text = JSON.stringify(json)
      const gzip = Option.liftPredicate(text, () => options.gzip === true)
      const encoding = Option.match(gzip, { onNone: () => ({}), onSome: () => ({ "content-encoding": "gzip" }) })
      const headers = new Headers({ "content-type": "application/json", ...encoding, ...(options.kept === true ? pool : {}), ...options.headers })
      const payload = Option.match(gzip, { onNone: () => text, onSome: gzipSync })
      const request = new Request("https://api.anthropic.com/v1/messages", { method: "POST", headers, body: payload })
      // `http.request`: a hook may refuse the request (`refuse`), which then never leaves.
      const outgoing = { ...scope, request }
      // A ping is recorded as its hooks leave it, even when one of them ends the ping (and so this request) on the spot.
      const record = Effect.sync(() => {
        if (scope.kind === "generate") pings.push({ headers: named.headers, refused: "refuse" in outgoing })
      })
      yield* Effect.forEach(Option.getOrElse(Option.fromUndefinedOr(hooks["http.request"]), () => []), (callback) => callback(outgoing), { discard: true }).pipe(
        Effect.onExit(() => record),
      )
      yield* settle
      if ("refuse" in outgoing) return
      for (const callback of Option.getOrElse(Option.fromUndefinedOr(hooks["http.response"]), () => []))
        yield* callback({ ...scope, request, response: new Response("", { status: options.status ?? 200 }) })
    })
    const emit = (type: string, data: Record<string, unknown>) => PubSub.publish(events, { type, data }).pipe(Effect.andThen(settle))
    const usage = (read: number, write: number) => ({ input: 100, cache: { read, write } })
    /** The step that request wrote ends with this usage. */
    const ended = (sessionID: string, messageID: string, read: number, write: number) =>
      emit("session.step.ended", { sessionID, assistantMessageID: messageID, tokens: usage(read, write) })
    const rpc = () => {
      if (handlers === undefined) throw new Error("the plugin registered no RPC")
      return handlers
    }
    const steps = (input: unknown) => rpc().steps(input)
    const clock = (input: Ask) => rpc().clock(input)
    /** The subagent tool as the plugin left it. */
    const lever = () => Option.getOrThrowWith(Option.fromUndefinedOr(levers.get("subagent")), () => "the plugin left the subagent tool as it was")
    return { send, emit, ended, usage, steps, clock, told, running, metadata, lever, pings, spent, restart }
  })

const onTestClock = <A, E>(body: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(body.pipe(Effect.provide(TestClock.layer()))))

describe("the cache ledger plugin", () => {
  test("a session's requests: first, then a hit, then a changed system paragraph named with how far in it sits", () =>
    onTestClock(
      Effect.gen(function* () {
        const ledger = Memory.make()
        const plugin = yield* start(ledger)
        yield* plugin.send("ses_1", body("Friday", 1))
        yield* plugin.ended("ses_1", "msg_1", 0, 40_000)
        yield* TestClock.adjust(MINUTE)
        yield* plugin.send("ses_1", body("Friday", 3))
        yield* plugin.ended("ses_1", "msg_2", 40_000, 2_000)
        yield* TestClock.adjust(MINUTE)
        yield* plugin.send("ses_1", body("Saturday", 5))
        yield* plugin.ended("ses_1", "msg_3", 0, 44_000)

        expect(ledger.lines.map((line) => [line.messageID, line.cause, line.ttlMs, line.gapMs])).toEqual([
          ["msg_1", "first", 3_600_000, undefined],
          ["msg_2", "hit", 3_600_000, MINUTE],
          ["msg_3", "prefix", 3_600_000, MINUTE],
        ])
        expect(ledger.lines[2]).toMatchObject({ host: "mac", sessionID: "ses_1", agent: "build", model: "anthropic/claude-x", missed: 42_100, write: 44_000 })
        expect(ledger.lines[2]?.change).toMatchObject({ segment: "system[1] ¶2", head: "Today is Saturday." })
        // The TUI asks how each step was judged.
        const answer = yield* plugin.steps({ sessionID: "ses_1" })
        expect(answer.steps.map((step) => [step.messageID, step.cause, step.change?.segment])).toEqual([
          ["msg_1", "first", undefined],
          ["msg_2", "hit", undefined],
          ["msg_3", "prefix", "system[1] ¶2"],
        ])
        expect((yield* plugin.steps({ sessionID: "ses_other" })).steps).toEqual([])
        expect((yield* plugin.steps({ nothing: true })).steps).toEqual([])
      }),
    ))

  // The ledger had no line of either (measured 2026-12-13): OpenCode Go's bodies go out gzip-encoded, and an
  // Antigravity turn runs in agy's own loop, so the host sends no request of it; its step still ends with its usage.
  test("an OpenCode Go request, its body gzip-encoded, and an Antigravity step, with no request through the host, are lines", () =>
    onTestClock(
      Effect.gen(function* () {
        const ledger = Memory.make()
        const plugin = yield* start(ledger)
        const go = { providerID: "opencode-go", id: "glm-x" }
        yield* plugin.send("ses_go", { messages: [{ role: "user", content: "hi" }] }, { model: go, gzip: true })
        yield* plugin.ended("ses_go", "msg_go", 0, 0)
        yield* plugin.emit("session.step.started", {
          sessionID: "ses_agy",
          assistantMessageID: "msg_agy",
          agent: "agy",
          model: { providerID: "antigravity", id: "gemini-x" },
          started: 0,
        })
        yield* plugin.ended("ses_agy", "msg_agy", 1_000, 0)
        expect(ledger.lines.map((line) => [line.sessionID, line.model, line.agent, line.cause, line.read])).toEqual([
          ["ses_go", "opencode-go/glm-x", "build", "first", 0],
          ["ses_agy", "antigravity/gemini-x", "agy", "first", 1_000],
        ])
      }),
    ))

  test("tells when a session's primary request went out and its cache's lifetime, over the RPC and as each goes out; a compaction's request is not one", () =>
    onTestClock(
      Effect.gen(function* () {
        const plugin = yield* start(Memory.make())
        expect(yield* plugin.clock({ sessionID: "ses_1" })).toEqual({})
        yield* TestClock.adjust(MINUTE)
        yield* plugin.send("ses_1", body("Friday", 1), { ttl: "5m" })
        yield* TestClock.adjust(MINUTE)
        yield* plugin.send("ses_1", body("Friday", 2), { kind: "compaction" })
        expect(yield* plugin.clock({ sessionID: "ses_1" })).toEqual({ at: MINUTE, ttlMs: 300_000 })
        expect(plugin.told).toEqual([{ name: "sent", data: { sessionID: "ses_1", at: MINUTE, ttlMs: 300_000, kept: true } }])
      }),
    ))

  test("past the cache's lifetime the miss is an expiry; on an unchanged prompt inside it, the cache lost it", () =>
    onTestClock(
      Effect.gen(function* () {
        const ledger = Memory.make()
        const plugin = yield* start(ledger)
        // The pool's header writes a 5-minute cache over the body's hour.
        yield* plugin.send("ses_1", body("Friday", 1), { ttl: "5m" })
        yield* plugin.ended("ses_1", "msg_1", 0, 40_000)
        yield* TestClock.adjust(6 * MINUTE)
        yield* plugin.send("ses_1", body("Friday", 3), { ttl: "5m" })
        yield* plugin.ended("ses_1", "msg_2", 0, 41_000)
        yield* TestClock.adjust(MINUTE)
        yield* plugin.send("ses_1", body("Friday", 5), { ttl: "5m" })
        yield* plugin.ended("ses_1", "msg_3", 0, 42_000)
        expect(ledger.lines.map((line) => [line.cause, line.ttlMs, line.gapMs])).toEqual([
          ["first", 300_000, undefined],
          ["expired", 300_000, 6 * MINUTE],
          ["unchanged", 300_000, MINUTE],
        ])
      }),
    ))

  test("a request the pool moved to another login names both logins", () =>
    onTestClock(
      Effect.gen(function* () {
        const ledger = Memory.make()
        const plugin = yield* start(ledger)
        yield* plugin.send("ses_1", body("Friday", 1), { login: "cred-a" })
        yield* plugin.ended("ses_1", "msg_1", 0, 40_000)
        yield* plugin.send("ses_1", body("Friday", 3), { login: "cred-b" })
        yield* plugin.ended("ses_1", "msg_2", 0, 41_000)
        expect(ledger.lines[1]).toMatchObject({ cause: "login", login: "cred-b", from: "cred-a" })
        // The headers still on the request, as when this hook runs before the auth plugin's.
        yield* plugin.send("ses_1", body("Friday", 5), { login: "cred-a", kept: true })
        yield* plugin.ended("ses_1", "msg_3", 0, 42_000)
        expect(ledger.lines[2]).toMatchObject({ cause: "login", login: "cred-a", from: "cred-b" })
        // A title request's placement is not joined to the next conversation request.
        yield* plugin.send("ses_1", { messages: [{ role: "user", content: "name this" }] }, { kind: "title", login: "cred-z" })
        yield* plugin.send("ses_1", body("Friday", 7), { login: "cred-a" })
        yield* plugin.ended("ses_1", "msg_4", 0, 43_000)
        expect(ledger.lines[3]).toMatchObject({ cause: "unchanged", login: "cred-a" })
      }),
    ))

  test("a compaction's request and the request after it are compaction misses; a title request and a failed step write nothing", () =>
    onTestClock(
      Effect.gen(function* () {
        const ledger = Memory.make()
        const plugin = yield* start(ledger)
        yield* plugin.send("ses_1", body("Friday", 3))
        yield* plugin.ended("ses_1", "msg_1", 0, 40_000)
        yield* plugin.send("ses_1", { messages: [{ role: "user", content: "name this" }] }, { kind: "title" })
        // A step that fails leaves the request before as the reference.
        yield* plugin.send("ses_1", body("Saturday", 5))
        yield* plugin.emit("session.step.failed", { sessionID: "ses_1" })
        yield* plugin.send("ses_1", { ...body("Friday", 3), messages: [{ role: "user", content: "summarize" }] }, { kind: "compaction" })
        yield* plugin.emit("session.compaction.ended", { sessionID: "ses_1", tokens: plugin.usage(0, 30_000) })
        yield* plugin.send("ses_1", { ...body("Friday", 1), messages: [{ role: "user", content: "the summary" }] })
        yield* plugin.ended("ses_1", "msg_2", 0, 35_000)
        expect(ledger.lines.map((line) => [line.kind, line.messageID, line.cause])).toEqual([
          ["primary", "msg_1", "first"],
          ["compaction", undefined, "compaction"],
          ["primary", "msg_2", "compaction"],
        ])
      }),
    ))

  // The ledger, 2026-11-09 10:58:29: with background compaction on, a planner's background summary went out while
  // its next step was in flight, and the step's end was written as the summary's line, a `hit` on the step's usage,
  // while the step itself got no line.
  test("a background summary sent while a step is in flight: the step is judged on its usage, the summary on its own", () =>
    onTestClock(
      Effect.gen(function* () {
        const ledger = Memory.make()
        const plugin = yield* start(ledger)
        yield* plugin.send("ses_1", body("Friday", 3))
        yield* plugin.ended("ses_1", "msg_1", 0, 40_000)
        yield* TestClock.adjust(MINUTE)
        yield* plugin.send("ses_1", body("Friday", 5))
        // The host summarizes everything before the latest response in the background: the step's prefix, then its prompt.
        yield* plugin.send("ses_1", { ...body("Friday", 3), messages: [...body("Friday", 3).messages, { role: "user", content: "summarize" }] }, { kind: "compaction" })
        yield* plugin.ended("ses_1", "msg_2", 40_000, 2_000)
        yield* TestClock.adjust(MINUTE)
        yield* plugin.send("ses_1", body("Friday", 7))
        yield* plugin.ended("ses_1", "msg_3", 42_000, 2_000)
        // Later the automatic compaction swaps the held summary in, billed what its request cost.
        yield* TestClock.adjust(MINUTE)
        yield* plugin.emit("session.compaction.ended", { sessionID: "ses_1", tokens: plugin.usage(40_000, 1_000) })
        yield* plugin.send("ses_1", { ...body("Friday", 1), messages: [{ role: "user", content: "the summary" }] })
        yield* plugin.ended("ses_1", "msg_4", 0, 5_000)
        expect(ledger.lines.map((line) => [line.kind, line.messageID, line.cause, line.read])).toEqual([
          ["primary", "msg_1", "first", 0],
          ["primary", "msg_2", "hit", 40_000],
          ["primary", "msg_3", "hit", 42_000],
          ["compaction", undefined, "hit", 40_000],
          ["primary", "msg_4", "compaction", 0],
        ])
        // The summary is judged against the request before it went out, the way its cache was read.
        expect(ledger.lines[3]?.gapMs).toBe(MINUTE)
      }),
    ))

  // The ledger, 2026-11-08 00:38:55: a build session's first request after a restart read 12,952 of
  // 198,763 tokens, and the line said only `first`: the request before it was the old process's.
  test("after a restart, a session's first request is judged against the last request the old process sent", () =>
    onTestClock(
      Effect.gen(function* () {
        const ledger = Memory.make()
        const before = yield* start(ledger)
        yield* before.send("ses_1", body("Friday", 1), { login: "cred-a" })
        yield* before.ended("ses_1", "msg_1", 0, 40_000)
        yield* TestClock.adjust(MINUTE)
        // The server restarts: a new copy of the plugin, the same ledger.
        const after = yield* start(ledger)
        yield* after.send("ses_1", body("Saturday", 3), { login: "cred-a" })
        yield* after.ended("ses_1", "msg_2", 300, 42_000)
        yield* TestClock.adjust(MINUTE)
        yield* after.send("ses_1", body("Saturday", 5), { login: "cred-b" })
        yield* after.ended("ses_1", "msg_3", 0, 44_000)
        yield* TestClock.adjust(MINUTE)
        // A session it never saw is still first.
        yield* after.send("ses_2", body("Saturday", 1))
        yield* after.ended("ses_2", "msg_4", 0, 40_000)
        expect(ledger.lines.map((line) => [line.messageID, line.cause, line.gapMs, line.restored])).toEqual([
          ["msg_1", "first", undefined, undefined],
          ["msg_2", "prefix", MINUTE, true],
          ["msg_3", "login", MINUTE, undefined],
          ["msg_4", "first", undefined, undefined],
        ])
        expect(ledger.lines[1]?.change).toMatchObject({ segment: "system[1] ¶2", head: "Today is Saturday." })
      }),
    ))

  test("a ledger that cannot be written still answers the TUI", () =>
    onTestClock(
      Effect.gen(function* () {
        const ledger = Memory.make()
        ledger.broken = true
        const plugin = yield* start(ledger)
        yield* plugin.send("ses_1", body("Friday", 1))
        yield* plugin.ended("ses_1", "msg_1", 0, 40_000)
        expect(ledger.lines).toEqual([])
        expect((yield* plugin.steps({ sessionID: "ses_1" })).steps).toEqual([{ messageID: "msg_1", cause: "first" }])
      }),
    ))

  describe("keep-warm at the provider seam", () => {
    /** A root that sent a primary request on an hour's cache and waits on a running subagent; at 55 minutes keep-warm asks its ping. */
    const waited = (asked: Option.Option<PingAsked>, child: boolean) =>
      Effect.gen(function* () {
        const plugin = yield* start(Memory.make(), asked)
        yield* plugin.send("ses_root", body("Friday", 3), { ttl: "1h" })
        yield* plugin.ended("ses_root", "msg_1", 0, 40_000)
        if (child) plugin.running.add("ses_child_1")
        yield* plugin.emit("session.execution.succeeded", { sessionID: "ses_root" })
        yield* TestClock.adjust(55 * MINUTE)
        // The ping's request reads its body and settles in real time.
        yield* settle
        yield* settle
        yield* settle
        return plugin
      })
    const withPrompt = { ...body("Friday", 3), messages: [...body("Friday", 3).messages, { role: "user", content: "ping" }] }

    test("a ping reading the session's cached prefix on its model and lifetime goes out marked for the smallest output, its cost to the pool", () =>
      onTestClock(
        Effect.gen(function* () {
          // The session's context and the ping's prompt after it.
          const plugin = yield* waited(Option.some({ body: withPrompt, ttl: "1h" }), true)
          expect(plugin.pings).toEqual([{ headers: { [CACHE_TTL_HEADER]: "1h", [KEEP_WARM_HEADER]: "1" }, refused: false }])
          expect(plugin.spent).toEqual([0.02])
        }),
      ))

    test("a session the pool wrote for the hour over its agent's five minutes is pinged on the hour's schedule: none before 54 minutes", () =>
      onTestClock(
        Effect.gen(function* () {
          const short = { ...body("Friday", 3), system: [{ type: "text", text: "You are a coding agent.", cache_control: { type: "ephemeral", ttl: "5m" } }] }
          const plugin = yield* start(Memory.make(), Option.some({ body: { ...short, messages: [...short.messages, { role: "user", content: "ping" }] }, ttl: "1h" }))
          yield* plugin.send("ses_root", short, { ttl: "1h" })
          yield* plugin.ended("ses_root", "msg_1", 0, 90_000)
          plugin.running.add("ses_child_1")
          yield* plugin.emit("session.execution.succeeded", { sessionID: "ses_root" })
          for (let minute = 1; minute <= 54; minute++) {
            yield* TestClock.adjust(MINUTE)
            yield* settle
          }
          expect(plugin.pings).toEqual([])
          yield* TestClock.adjust(MINUTE)
          yield* settle
          yield* settle
          yield* settle
          expect(plugin.pings).toEqual([{ headers: { [CACHE_TTL_HEADER]: "1h", [KEEP_WARM_HEADER]: "1" }, refused: false }])
        }),
      ))

    // The daily riff, 2026-12-18: a move off a cache a ping held is the move's cost; the ledger filed it as an expiry.
    for (const [name, pinged, cause] of [
      ["after a ping that read its cache is a login move", true, "login"],
      ["with no ping, past its lifetime, is an expiry naming the login it left", false, "expired"],
    ] as const) {
      test(`a request the pool moved 30 minutes ${name}`, () =>
        onTestClock(
          Effect.gen(function* () {
            const ledger = Memory.make()
            const plugin = yield* start(ledger, Option.some({ body: withPrompt, ttl: "1h" }))
            yield* plugin.send("ses_root", body("Friday", 3), { ttl: "1h", login: "cred-a" })
            yield* plugin.ended("ses_root", "msg_1", 0, 40_000)
            if (pinged) plugin.running.add("ses_child_1")
            yield* plugin.emit("session.execution.succeeded", { sessionID: "ses_root" })
            yield* TestClock.adjust(55 * MINUTE)
            yield* settle
            yield* settle
            yield* settle
            expect(plugin.pings.length).toBe(Number(pinged))
            yield* TestClock.adjust(30 * MINUTE)
            yield* plugin.send("ses_root", body("Friday", 3), { ttl: "1h", login: "cred-b" })
            yield* plugin.ended("ses_root", "msg_2", 0, 40_000)
            expect(ledger.lines[1]).toMatchObject({ cause, login: "cred-b", from: "cred-a" })
          }),
        ))
    }

    test("a ping the pool would send for another lifetime is refused: it would write a new cache (mods/cache/ping-guard.test.ts has every case)", () =>
      onTestClock(
        Effect.gen(function* () {
          const plugin = yield* waited(Option.some({ body: withPrompt, ttl: "5m" }), true)
          expect(plugin.pings.map((each) => each.refused)).toEqual([true])
          expect(plugin.spent).toEqual([])
        }),
      ))

    // The daily riff of 2026-12-15: a refused or rate-limited ping the host tried again (ModelRetry's ten retries) made
    // up to eleven requests a window. A ping is one request: its failure ends it, and the host's retries of it are cut.
    for (const [name, asked] of [
      ["answered 429 by the provider", { body: withPrompt, ttl: "1h", status: 429, tries: 11 }],
      ["refused by the guard", { body: withPrompt, ttl: "5m", tries: 11 }],
    ] as const) {
      test(`a ping ${name} is tried once in its lifetime, however often the host would try it again`, () =>
        onTestClock(
          Effect.gen(function* () {
            const plugin = yield* waited(Option.some(asked), true)
            for (let second = 0; second < 60; second++) {
              yield* TestClock.adjust(1_000)
              yield* settle
            }
            expect(plugin.pings.length).toBe(1)
            expect(plugin.spent).toEqual([])
          }),
        ))
    }

    test("a restart inside the cache's lifetime keeps what the session's request read: the ping after it still goes out", () =>
      onTestClock(
        Effect.gen(function* () {
          const plugin = yield* start(Memory.make(), Option.some({ body: withPrompt, ttl: "1h" }))
          yield* plugin.send("ses_root", body("Friday", 3), { ttl: "1h" })
          yield* plugin.ended("ses_root", "msg_1", 0, 40_000)
          plugin.running.add("ses_child_1")
          yield* plugin.emit("session.execution.succeeded", { sessionID: "ses_root" })
          yield* TestClock.adjust(30 * MINUTE)
          yield* plugin.restart
          yield* TestClock.adjust(25 * MINUTE)
          yield* settle
          yield* settle
          yield* settle
          expect(plugin.pings).toEqual([{ headers: { [CACHE_TTL_HEADER]: "1h", [KEEP_WARM_HEADER]: "1" }, refused: false }])
          expect(plugin.spent).toEqual([0.02])
        }),
      ))

    test("a root waiting on nothing is never pinged", () =>
      onTestClock(
        Effect.gen(function* () {
          const plugin = yield* waited(Option.some({ body: withPrompt, ttl: "1h" }), false)
          yield* TestClock.adjust(2 * 60 * MINUTE)
          expect(plugin.pings).toEqual([])
        }),
      ))
  })

  describe("the subagent tool's cacheLifetime", () => {
    /** The plugin's subagent tool called from the root with `input`, and each progress it passed on with the child's metadata then. */
    const called = (input: Readonly<Record<string, string>>) =>
      Effect.gen(function* () {
        const plugin = yield* start(Memory.make())
        const seen: Array<Option.Option<Readonly<Record<string, string>>>> = []
        const progress = () => Effect.sync(() => void seen.push(Option.fromUndefinedOr(plugin.metadata.get("ses_child_1"))))
        const exit = yield* Effect.exit(plugin.lever().execute({ agent: "worker", prompt: "go", ...input }, { sessionID: "ses_root", progress }))
        // The tool's input takes the field: a call naming it decodes with it.
        const decoded = Schema.decodeUnknownOption(plugin.lever().input)({ agent: "worker", prompt: "go", ...input })
        return { exit, seen, metadata: Option.fromUndefinedOr(plugin.metadata.get("ses_child_1")), decoded }
      })

    test("takes a lifetime the provider offers and keeps it on the child before the child is prompted", () =>
      onTestClock(
        Effect.gen(function* () {
          const { exit, seen, metadata, decoded } = yield* called({ cacheLifetime: "1h" })
          expect(decoded).toEqual(Option.some({ agent: "worker", prompt: "go", cacheLifetime: "1h" }))
          expect(exit._tag).toBe("Success")
          expect(metadata).toEqual(Option.some({ cacheTTL: "1h" }))
          // The host's tool prompts its child after this progress: the lifetime was already kept.
          expect(seen).toEqual([Option.some({ cacheTTL: "1h" })])
        }),
      ))

    test("refuses one the provider does not offer, naming those it does; absent, the child keeps its role's default", () =>
      onTestClock(
        Effect.gen(function* () {
          const plugin = yield* start(Memory.make())
          const refusal = (input: Readonly<Record<string, string>>) =>
            Effect.flip(plugin.lever().execute({ agent: "worker", prompt: "go", ...input }, { sessionID: "ses_root", progress: () => Effect.void }))
          expect((yield* refusal({ cacheLifetime: "2h" })).message).toBe('cacheLifetime "2h" is not offered by anthropic; it offers "5m" or "1h".')
          expect((yield* refusal({ cacheLifetime: "1h", model: "openai/gpt-5" })).message).toBe('cacheLifetime "1h": openai offers no choice of cache lifetime; leave it out.')
          expect(plugin.metadata.get("ses_child_1")).toBeUndefined()
          const absent = yield* called({})
          expect(absent.exit._tag).toBe("Success")
          expect(absent.metadata).toEqual(Option.none())
        }),
      ))
  })
})
