// @reads all
// @reads-reason computed read at mods/cache/filestore/request-log.ts: try: () => readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => (error.code === "ENOE
// The plugin seam: the cache mod's server plugin on a stand-in host whose
// request hook and events the test drives, the ledger in memory, on the test
// clock. Each primary or compaction request a session sends becomes one ledger
// line once its step ends, judged against the request before: first, a hit,
// a changed prefix naming its first changed segment, an expiry, a pool login
// move, a compaction; a failed step writes nothing, and a broken ledger still
// answers the TUI's RPC. tests/cache.test.ts runs it in OpenCode.
import { describe, expect, test } from "bun:test"
import type { Tool } from "@opencode/plugin/effect"
import { DateTime, Effect, Option, PubSub, Schema, type Scope, Stream } from "effect"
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

/** The host's subagent tool, standing in: it names its child in a progress before it prompts it, as the host's does. */
const SUBAGENT_TOOL = {
  name: "subagent",
  input: Schema.Struct({ agent: Schema.String, prompt: Schema.String, model: Schema.optionalKey(Schema.String) }),
  execute: (_input: unknown, context: { readonly progress: (update: unknown) => Effect.Effect<void> }) =>
    context.progress({ sessionID: "ses_child_1", status: "running" }).pipe(Effect.as({ output: { sessionID: "ses_child_1", status: "running", output: "" } })),
} as unknown as Tool.Info

const settle = Effect.promise(() => new Promise<void>((done) => setTimeout(done, 5)))

/** The stand-in host's sessions: a root `ses_…` and its children `ses_child…`; a running one has `busy` after `idle`. */
const IDLE = { created: 0, updated: 0, idle: 1 }
const RUNNING = { created: 0, updated: 0, busy: 2, idle: 1 }

const start = (ledger: Memory.MemoryLedger, pinging?: Pinging) =>
  Effect.gen(function* () {
    const storage = new Map<string, unknown>()
    /** Sessions the stand-in host says run now. */
    const running = new Set<string>()
    const metadata = new Map<string, Record<string, unknown>>()
    /** The subagent tool, as the lever leaves it. */
    let subagent: Tool.Info | undefined
    const time = (sessionID: string) => {
      const at = running.has(sessionID) ? RUNNING : IDLE
      return { created: DateTime.makeUnsafe(at.created), updated: DateTime.makeUnsafe(at.updated), idle: DateTime.makeUnsafe(at.idle), ...("busy" in at ? { busy: DateTime.makeUnsafe(at.busy) } : {}) }
    }
    const hooks: Record<string, Array<Hook>> = {}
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
        list: ({ parentID }: { readonly parentID: string }) =>
          Effect.succeed({ data: parentID === "ses_root" ? [...running].filter((id) => id.startsWith("ses_child")).map((id) => ({ id, time: time(id) })) : [] }),
        update: (input: { readonly sessionID: string; readonly metadata: Record<string, unknown> }) =>
          Effect.sync(() => void metadata.set(input.sessionID, input.metadata)),
      },
      location: { directory: "/work" },
      storage: {
        get: (key: string) => Effect.sync(() => storage.get(key)),
        set: (key: string, value: unknown) => Effect.sync(() => void storage.set(key, value)),
        remove: (key: string) => Effect.sync(() => void storage.delete(key)),
        scan: ({ prefix }: { readonly prefix: string }) =>
          Effect.sync(() => ({ entries: [...storage.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key, value: storage.get(key) })) })),
      },
      // Opus-like prices for the model every request names, USD per million tokens.
      model: {
        list: () => Effect.succeed({ data: [{ providerID: "anthropic", id: "claude-x", cost: [{ input: 5, output: 25, cache: { read: 0.5, write: 6.25 } }] }] }),
      },
      tool: {
        transform: (edit: (editor: { readonly update: (name: string, change: (tool: Tool.Info) => void) => void }) => void) =>
          Effect.sync(() => {
            edit({
              update: (name, change) => {
                if (name !== "subagent") return
                const tool = { ...SUBAGENT_TOOL }
                change(tool)
                subagent = tool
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
    yield* make(() => Memory.layer(ledger), pinging).effect(host)
    yield* settle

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
        readonly model?: string
      } = {},
    ) {
      const scope = { sessionID, agent: "build", model: { providerID: "anthropic", id: options.model ?? "claude-x" }, kind: options.kind ?? "primary" }
      const pool: Record<string, string> = {}
      if (options.login !== undefined) pool[CREDENTIAL_HEADER] = options.login
      if (options.ttl !== undefined) pool[CACHE_TTL_HEADER] = options.ttl
      const named = { ...scope, headers: { ...pool } }
      for (const callback of hooks["model.request"] ?? []) yield* callback(named)
      const headers = new Headers({ "content-type": "application/json", ...(options.kept === true ? pool : {}), ...options.headers })
      const outgoing: { request: Request; refuse?: unknown } = {
        ...scope,
        request: new Request("https://api.anthropic.com/v1/messages", { method: "POST", headers, body: JSON.stringify(json) }),
      }
      for (const callback of hooks["http.request"] ?? []) yield* callback(outgoing)
      yield* settle
      /** What `model.request` left in the headers, and whether `http.request` refused it. */
      sentLast = { headers: named.headers, refused: outgoing.refuse !== undefined }
      if (outgoing.refuse !== undefined) return
      const request = outgoing.request
      for (const callback of Option.getOrElse(Option.fromUndefinedOr(hooks["http.response"]), () => []))
        yield* callback({ ...scope, request, response: new Response("") })
    })
    let sentLast: { readonly headers: Record<string, string>; readonly refused: boolean } = { headers: {}, refused: false }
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
    const lever = () => {
      if (subagent === undefined) throw new Error("the plugin left the subagent tool as it was")
      return subagent
    }
    return { send, emit, ended, usage, steps, clock, told, running, metadata, lever, last: () => sentLast }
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
    /** A root that sent `primary` on an hour's cache, then waits on a running subagent; at 55 minutes its ping is `ping`. */
    const pinged = (ping: { readonly body: unknown; readonly ttl?: string; readonly model?: string }) =>
      onTestClock(
        Effect.gen(function* () {
          const pings: Array<{ readonly headers: Record<string, string>; readonly refused: boolean }> = []
          const spent: Array<number> = []
          let plugin: Effect.Success<ReturnType<typeof start>> | undefined
          plugin = yield* start(Memory.make(), () => ({
            ping: (sessionID) =>
              Effect.gen(function* () {
                yield* Option.getOrThrow(Option.fromUndefinedOr(plugin)).send(sessionID, ping.body, {
                  kind: "generate",
                  ...(ping.ttl === undefined ? {} : { ttl: ping.ttl }),
                  ...(ping.model === undefined ? {} : { model: ping.model }),
                })
                const last = Option.getOrThrow(Option.fromUndefinedOr(plugin)).last()
                pings.push(last)
                return last.refused ? Option.none() : Option.some({ read: 40_000, write: 20, cost: 0.02 })
              }),
            spent: (_sessionID, usage) => Effect.sync(() => void spent.push(usage.cost)),
          }))
          yield* plugin.send("ses_root", body("Friday", 3), { ttl: "1h" })
          yield* plugin.ended("ses_root", "msg_1", 0, 40_000)
          plugin.running.add("ses_child_1")
          yield* plugin.emit("session.execution.succeeded", { sessionID: "ses_root" })
          yield* TestClock.adjust(55 * MINUTE)
          yield* settle
          return { pings, spent }
        }),
      )

    test("a ping reading the session's cached prefix on its model and lifetime goes out marked for the smallest output, its cost to the pool", async () => {
      // The session's context and the ping's prompt after it.
      const { pings, spent } = await pinged({ body: { ...body("Friday", 3), messages: [...body("Friday", 3).messages, { role: "user", content: "ping" }] }, ttl: "1h" })
      expect(pings).toEqual([{ headers: { [CACHE_TTL_HEADER]: "1h", [KEEP_WARM_HEADER]: "1" }, refused: false }])
      expect(spent).toEqual([0.02])
    })

    test("a ping that would write a new cache is refused: another lifetime, another prefix, another model", async () => {
      const fiveMinutes = { ...body("Friday", 3), system: body("Friday", 3).system.map((block) => ("cache_control" in block ? { ...block, cache_control: { type: "ephemeral", ttl: "5m" } } : block)) }
      for (const ping of [
        { body: body("Friday", 3), ttl: "5m" },
        { body: fiveMinutes, ttl: "1h" },
        { body: body("Saturday", 3), ttl: "1h" },
        { body: body("Friday", 3), ttl: "1h", model: "claude-y" },
      ]) {
        const { pings, spent } = await pinged(ping)
        expect(pings.map((each) => each.refused)).toEqual([true])
        expect(spent).toEqual([])
      }
    })

    test("a root waiting on nothing is never pinged", async () => {
      const outcome = await onTestClock(
        Effect.gen(function* () {
          let pinged = 0
          const plugin = yield* start(Memory.make(), () => ({ ping: () => Effect.sync(() => (pinged++, Option.none())) }))
          yield* plugin.send("ses_root", body("Friday", 3), { ttl: "1h" })
          yield* plugin.ended("ses_root", "msg_1", 0, 40_000)
          yield* plugin.emit("session.execution.succeeded", { sessionID: "ses_root" })
          yield* TestClock.adjust(2 * 60 * MINUTE)
          return pinged
        }),
      )
      expect(outcome).toBe(0)
    })
  })

  describe("the subagent tool's cacheLifetime", () => {
    const call = (input: Record<string, unknown>) =>
      onTestClock(
        Effect.gen(function* () {
          const plugin = yield* start(Memory.make())
          const order: Array<string> = []
          const context = {
            sessionID: "ses_root",
            progress: (update: unknown) => Effect.sync(() => void order.push(`progress ${JSON.stringify(plugin.metadata.get("ses_child_1") ?? {})}`)),
          }
          const tool = plugin.lever()
          const exit = yield* Effect.exit((tool.execute as (input: unknown, context: unknown) => Effect.Effect<unknown, Tool.Error>)({ agent: "worker", prompt: "go", ...input }, context))
          return { exit, order, metadata: plugin.metadata.get("ses_child_1"), field: (tool.input as unknown as { readonly fields: Record<string, unknown> }).fields }
        }),
      )

    test("takes a lifetime the provider offers and keeps it on the child before the child is prompted", async () => {
      const { exit, order, metadata, field } = await call({ cacheLifetime: "1h" })
      expect(Object.keys(field)).toContain("cacheLifetime")
      expect(exit._tag).toBe("Success")
      expect(metadata).toEqual({ cacheTTL: "1h" })
      // The host's tool prompts its child after this progress: the lifetime was already kept.
      expect(order).toEqual(['progress {"cacheTTL":"1h"}'])
    })

    test("refuses one the provider does not offer, naming those it does; absent, the child keeps its role's default", async () => {
      const refused = await call({ cacheLifetime: "2h" })
      expect(refused.exit._tag).toBe("Failure")
      expect(String(refused.exit._tag === "Failure" ? refused.exit.cause : "")).toContain('it offers "5m" or "1h"')
      expect(refused.metadata).toBeUndefined()
      const other = await call({ cacheLifetime: "1h", model: "openai/gpt-5" })
      expect(String(other.exit._tag === "Failure" ? other.exit.cause : "")).toContain("openai offers no choice of cache lifetime")
      const absent = await call({})
      expect(absent.exit._tag).toBe("Success")
      expect(absent.metadata).toBeUndefined()
    })
  })
})
