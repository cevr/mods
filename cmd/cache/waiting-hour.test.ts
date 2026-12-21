// The cache plugin's side of the hour from an implementor's or verifier's first request (daily riff 2026-12-21,
// rounds 3 and 4). The pool decides the lifetime (cmd/pool/server.ts `cacheTerms`, its laws in cmd/pool/server.test.ts)
// and names it on every request it places; here the plugin runs whole (`make`, cmd/cache/server.ts) on a stand-in host
// whose pool names what the real one names: the session's chosen lifetime, else the hour for an implementor or verifier
// subagent on a provider offering it (`subagentLifetime`), else its agent's five minutes, the hour once its prompt has
// grown to 80k. What is checked is the ledger: round 1's field replay reads the hour's cache after the wake (causes
// first, hit, hit); each line's lifetime is the one its request went out with, though a step's end reaches the plugin
// after the next request (the pair verifier's run: the event stream lags the hooks); and the request after a turn that
// ended with the session's own work pending says so (`pendingAtTurnEnd`), though another idle follows before the wake.
import { describe, expect } from "bun:test"
import type { Plugin } from "@opencode/plugin/effect"
import { DateTime, Effect, Option, PubSub, Schema, Stream } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import * as Memory from "@dotfiles/opencode-cache/memory/request-log"
import { chosenLifetime, subagentLifetime } from "@dotfiles/opencode-cache/pool/lifetimes"
import { CACHE_TTL_HEADER, make } from "./server.ts"

/** What the stand-in host hands a hook: the fields of each hook this test runs. */
interface HookEvent {
  readonly sessionID: string
  readonly first?: boolean
  readonly messages?: ReadonlyArray<string>
  readonly agent?: string
  readonly model?: { readonly providerID: string; readonly id: string }
  readonly kind?: string
  readonly headers?: { readonly [CACHE_TTL_HEADER]: string }
  readonly request?: Request
  readonly response?: Response
  readonly background?: ReadonlyArray<Schema.Json>
}
type Hook = (event: HookEvent) => Effect.Effect<void>
interface HostEvent {
  readonly type: string
  readonly data: Schema.Json
}

const MINUTE = 60_000
const ROOT = "ses_root_a"
const CHILD = "ses_impl_a"
const VERIFIER = "ses_verify_a"
const WORKER = "ses_worker_a"
const EXPLICIT = "ses_impl_five"
const OTHER_PROVIDER = "ses_impl_openai"
const GRANDCHILD = "ses_grand_a"
const PROMPT = 120_000
/** The pool's size rule: a session on its agent's lifetime earns the hour once its prompt has grown to this. */
const GROWN_AT = 80_000
const MODEL = { providerID: "anthropic", id: "claude-x" }

interface Rec {
  readonly parentID?: string
  readonly agent: string
  readonly model: { readonly providerID: string; readonly id: string }
  metadata: Record<string, Schema.Json>
}

const encodeBody = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

/** Lets the plugin's event fiber take what was published. */
const drain = Effect.repeat(Effect.yieldNow, { times: 20 })

const start = (ledger: Memory.MemoryLedger) =>
  Effect.gen(function* () {
    const hooks = new Map<string, Array<Hook>>()
    const storage = new Map<string, Schema.Json>()
    const records = new Map<string, Rec>([
      [ROOT, { agent: "orchestrator", model: MODEL, metadata: {} }],
      [CHILD, { parentID: ROOT, agent: "implementor", model: MODEL, metadata: {} }],
      [VERIFIER, { parentID: ROOT, agent: "verifier", model: MODEL, metadata: {} }],
      [WORKER, { parentID: ROOT, agent: "worker", model: MODEL, metadata: {} }],
      // The subagent tool's lever chose five minutes for it before its first request.
      [EXPLICIT, { parentID: ROOT, agent: "implementor", model: MODEL, metadata: { cacheTTL: "5m" } }],
      [OTHER_PROVIDER, { parentID: ROOT, agent: "implementor", model: { providerID: "openai", id: "gpt-x" }, metadata: {} }],
      [GRANDCHILD, { parentID: CHILD, agent: "worker", model: MODEL, metadata: {} }],
    ])
    /** Each session's newest step's prompt, as the pool sizes it. */
    const prompts = new Map<string, number>()
    const recordOf = (sessionID: string) => Option.fromUndefinedOr(records.get(sessionID))
    const events = yield* PubSub.unbounded<HostEvent>()
    const ctx: Plugin.Context = Object.assign(Object.create(null), {
      options: { host: "test" },
      session: {
        hook: (name: string, callback: Hook) =>
          Effect.sync(() => {
            hooks.set(name, [...Option.getOrElse(Option.fromUndefinedOr(hooks.get(name)), () => []), callback])
            return { dispose: Effect.void }
          }),
        get: ({ sessionID }: { readonly sessionID: string }) =>
          Option.match(recordOf(sessionID), {
            onNone: () => Effect.fail("no session"),
            onSome: (rec) =>
              Effect.succeed({
                id: sessionID,
                ...rec,
                time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0), idle: DateTime.makeUnsafe(1) },
              }),
          }),
        list: () => Effect.succeed({ data: [] }),
        update: (input: { readonly sessionID: string; readonly metadata: Record<string, Schema.Json> }) =>
          Effect.sync(() => {
            Option.map(recordOf(input.sessionID), (rec) => {
              rec.metadata = input.metadata
            })
          }),
      },
      location: { directory: "/scratch/work" },
      storage: {
        get: (key: string) => Effect.sync(() => storage.get(key)),
        set: (key: string, value: Schema.Json) => Effect.sync(() => void storage.set(key, value)),
        remove: (key: string) => Effect.sync(() => void storage.delete(key)),
        scan: ({ prefix }: { readonly prefix: string }) =>
          Effect.sync(() => ({ entries: [...storage].flatMap(([key, value]) => Option.toArray(Option.liftPredicate({ key, value }, () => key.startsWith(prefix)))) })),
      },
      model: { list: () => Effect.succeed({ data: [{ ...MODEL, cost: [{ input: 5, output: 25, cache: { read: 0.5, write: 6.25 } }] }] }) },
      tool: { transform: () => Effect.succeed({ dispose: Effect.void }) },
      event: {
        subscribe: ({ types }: { readonly types: ReadonlyArray<string> }) =>
          Stream.fromPubSub(events).pipe(Stream.filter((event) => types.includes(event.type))),
      },
      rpc: {
        register: () => Effect.succeed({ events: { emit: () => Effect.void }, dispose: Effect.void }),
      },
    })
    // No ping goes out: the stand-in host offers no `session.generate`, and the law is about the requests.
    yield* make(() => Memory.layer(ledger), () => ({ ping: () => Effect.succeed(Option.none()), spent: () => Effect.void })).effect(ctx)
    yield* drain

    const run = (name: string, event: HookEvent) =>
      Effect.forEach(Option.getOrElse(Option.fromUndefinedOr(hooks.get(name)), () => []), (callback) => callback(event), { discard: true })
    const emit = (type: string, data: Schema.Json) => PubSub.publish(events, { type, data }).pipe(Effect.andThen(drain))
    let steps = 0
    /** Step ends held back: each reaches the plugin only after the next request went out (`lagged`). */
    const held: Array<HostEvent> = []
    /**
     * One step of the session, as the fork runs it: `experimental.step`, then the request on the lifetime the pool
     * reads from the session's metadata (five minutes when it chose none: the implementor's own), its breakpoints
     * marked with it, then the step's end billed as `read` from the cache and `write` to it.
     */
    const step = (sessionID: string, read: number, write: number, lagged = false) =>
      Effect.gen(function* () {
        steps += 1
        yield* run("experimental.step", { sessionID, first: false, messages: [] })
        const agent = Option.getOrElse(Option.map(recordOf(sessionID), (rec) => rec.agent), () => "build")
        const grown = Option.getOrElse(Option.fromUndefinedOr(prompts.get(sessionID)), () => 0) >= GROWN_AT
        const own = Option.getOrElse(Option.liftPredicate("1h", () => grown), () => "5m")
        const ttl = Option.getOrElse(
          Option.flatMap(recordOf(sessionID), (rec) =>
            Option.orElse(chosenLifetime(rec.metadata), () =>
              Option.flatMap(Option.fromUndefinedOr(rec.parentID), () => subagentLifetime(rec.model.providerID, rec.agent)),
            ),
          ),
          () => own,
        )
        const model = Option.getOrElse(Option.map(recordOf(sessionID), (rec) => rec.model), () => MODEL)
        const scope = { sessionID, agent, model, kind: "primary" }
        yield* run("model.request", { ...scope, headers: { [CACHE_TTL_HEADER]: ttl } })
        const body = encodeBody({
          system: [{ type: "text", text: "You are an implementor.", cache_control: { type: "ephemeral", ttl } }],
          messages: Array.from({ length: steps }, (_, index) => ({ role: "user", content: `turn ${index}` })),
        })
        const request = new Request("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body })
        yield* run("http.request", { ...scope, request })
        yield* run("http.response", { ...scope, request, response: new Response("", { status: 200 }) })
        yield* Effect.forEach(held.splice(0), (late) => emit(late.type, late.data), { discard: true })
        const end: HostEvent = { type: "session.step.ended", data: { sessionID, assistantMessageID: `msg_${steps}`, tokens: { input: 100, cache: { read, write } } } }
        if (lagged) held.push(end)
        else yield* emit(end.type, end.data)
        prompts.set(sessionID, 100 + read + write)
        return ttl
      })
    return { run, emit, step }
  })

/** The background work `owner` starts from a tool call, as the job registry lists it and as its idle does. */
interface Work {
  readonly job: { readonly [key: string]: Schema.Json }
  readonly idle: Schema.Json
}

const shell = (owner: string): Work => ({
  job: { kind: "shell", id: "job_shell_a", sessionID: owner, shellID: "sh_a", command: "bun test" },
  idle: { kind: "shell", sessionID: owner, shellID: "sh_a", command: "bun test" },
})
const codemode = (owner: string): Work => ({
  job: { kind: "codemode", id: "job_code_a", sessionID: owner },
  idle: { kind: "codemode", sessionID: owner, jobID: "job_code_a" },
})
const child = (owner: string): Work => ({
  job: { kind: "subagent", id: "job_sub_a", sessionID: owner, childSessionID: GRANDCHILD, agent: "worker", description: "Check" },
  idle: { kind: "subagent", sessionID: owner, childSessionID: GRANDCHILD, agent: "worker", description: "Check" },
})

/** How the host orders the field's case: whether the first step's end lags the next request, and an idle after the work ends. */
interface Order {
  readonly lagged: boolean
  readonly idleAfterWork: boolean
}
const IN_ORDER: Order = { lagged: false, idleAfterWork: false }
/** The pair verifier's run: the first step's end after the second request, and the session idle again once its work ended. */
const AS_SEEN: Order = { lagged: true, idleAfterWork: true }

/** The field's case: a step, a tool call that starts the work, the step answering it (finish stop), the idle, the wake. */
const replayField = (sessionID: string, work: Work, order: Order = IN_ORDER) =>
  Effect.scoped(Effect.gen(function* () {
    const ledger = Memory.make()
    const host = yield* start(ledger)
    yield* host.emit("session.execution.started", { sessionID })
    // Each step reads the whole prompt before it (100 input tokens, what it read, what it wrote) when the cache holds it.
    const first = yield* host.step(sessionID, 0, PROMPT, order.lagged)
    yield* host.emit("session.tool.called", { sessionID, id: "call_a", executed: false })
    yield* host.emit("session.tool.success", { sessionID, id: "call_a" })
    const last = yield* host.step(sessionID, PROMPT + 100, 2_000)
    yield* host.run("experimental.idle", { sessionID, background: [work.idle] })
    yield* host.emit("session.execution.succeeded", { sessionID })
    yield* TestClock.adjust(26.6 * MINUTE)
    if (order.idleAfterWork) yield* host.run("experimental.idle", { sessionID, background: [] })
    yield* host.emit("session.execution.started", { sessionID })
    const woken = yield* host.step(sessionID, PROMPT + 2_200, 1_000)
    return { sent: [first, last, woken], lines: ledger.lines }
  }))

const HOUR_MS = 3_600_000
const msOf = (ttl: string) => Option.getOrElse(Option.liftPredicate(HOUR_MS, () => ttl === "1h"), () => 5 * MINUTE)

const theHour = (work: Work, order: Order) =>
  Effect.gen(function* () {
    const { sent, lines } = yield* replayField(CHILD, work, order)
    // The hour from its first request: no switch at the step that starts the work, none after the wake.
    expect(sent).toEqual(["1h", "1h", "1h"])
    // The ledger: one line per request, on the lifetime it went out with; after the 26.6-minute wait it read the hour's cache.
    expect(lines.map((line) => [line.messageID, line.ttlMs, line.cause])).toEqual([["msg_1", HOUR_MS, "first"], ["msg_2", HOUR_MS, "hit"], ["msg_3", HOUR_MS, "hit"]])
    expect(lines.map((line) => Option.fromUndefinedOr(line.pendingAtTurnEnd))).toEqual([Option.none(), Option.none(), Option.some(true)])
  })

describe("the waiting implementor's hour in the field (round 1's replay)", () => {
  const orders = [
    ["in order", IN_ORDER],
    ["the session idle again once its work ended", { lagged: false, idleAfterWork: true }],
    ["as the pair verifier's run ordered it", AS_SEEN],
  ] as const
  for (const [name, order] of orders) {
    it.effect(`an implementor whose turn ends while a shell a kernel cell started runs reads the hour's cache after the wake (${name})`, () =>
      theHour(shell(CHILD), order))
    it.effect(`an implementor whose turn ends while a Code Mode job runs reads the hour's cache after the wake (${name})`, () =>
      theHour(codemode(CHILD), order))
    it.effect(`an implementor whose turn ends while a child subagent runs reads the hour's cache after the wake (${name})`, () =>
      theHour(child(CHILD), order))
  }

  it.effect("a root whose work runs is left to its own lifetime", () =>
    Effect.gen(function* () {
      const { sent } = yield* replayField(ROOT, shell(ROOT))
      expect(sent[0]).toBe("5m")
      // Its prompt has grown past 80k: the pool's size rule, as today.
      expect(sent[1]).toBe("1h")
    }))

  it.effect("a verifier's ledger agrees too", () =>
    Effect.gen(function* () {
      const { sent, lines } = yield* replayField(VERIFIER, shell(VERIFIER), AS_SEEN)
      expect(lines.map((line) => line.ttlMs)).toEqual(sent.map(msOf))
      expect(lines.at(2)?.pendingAtTurnEnd).toBe(true)
    }))
})

// Over any run of steps (some of whose ends reach the plugin after the next request), idles with and without work,
// and waits, each drawn from its seed: the ledger keeps one line per request, in order, each on the lifetime its
// request went out with; the explicit lever's five minutes and the hour alike.
describe("the ledger and the wire", () => {
  it.effect("over any run, each line is its own request's: its step, its lifetime", () =>
    Effect.gen(function* () {
      for (let seed = 1; seed <= 24; seed++) {
        const sessionID = [CHILD, VERIFIER, EXPLICIT, WORKER][seed % 4]!
        const ledger = Memory.make()
        const sent = yield* Effect.scoped(Effect.gen(function* () {
          const host = yield* start(ledger)
          let state = seed * 2_654_435_761
          const draw = (n: number) => {
            state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
            return state % n
          }
          const asked: Array<string> = []
          let before = 0
          yield* host.emit("session.execution.started", { sessionID })
          for (let action = 0; action < 30; action++) {
            const pick = draw(5)
            if (pick <= 1) {
              const size = 20_000 + draw(180) * 1_000
              const read = Math.min(before, size - 100)
              asked.push(yield* host.step(sessionID, read, size - 100 - read, draw(2) === 0))
              before = size
            } else if (pick === 2) {
              yield* host.run("experimental.idle", { sessionID, background: Option.toArray(Option.liftPredicate(shell(sessionID).idle, () => draw(2) === 0)) })
              yield* host.emit("session.execution.succeeded", { sessionID })
              yield* host.emit("session.execution.started", { sessionID })
            } else {
              yield* TestClock.adjust((1 + draw(4)) * MINUTE)
            }
          }
          // The last step's end, if held back, reaches the plugin.
          asked.push(yield* host.step(sessionID, before, 100))
          return asked
        }))
        expect({ seed, lines: ledger.lines.map((line) => [line.messageID, line.ttlMs]) }).toEqual({ seed, lines: sent.map((ttl, i) => [`msg_${i + 1}`, msOf(ttl)]) })
      }
    }))
})
