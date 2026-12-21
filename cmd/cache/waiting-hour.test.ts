// The waiting implementor's hour as it fires in the field (daily riff 2026-12-21): an implementor subagent starts
// background work from a tool call (a shell a kernel cell started, a Code Mode job, a child subagent), answers the
// call's result in one more step and ends its turn (finish stop) while the work runs; the work's end wakes it 26.6
// minutes later. The cache that wait has to keep is the one the turn's LAST request wrote, so the requests sent while
// the work is pending ask for the hour, not only the request after the wake (the hour chosen at the turn's end
// reaches only the request after the wait, when the five-minute cache is gone).
//
// The plugin runs whole (`make`, cmd/cache/server.ts) on a stand-in host that orders things as the fork does: each
// step runs `experimental.step` (packages/core/src/session/runner/llm.ts `recordStep`), then the pool names the
// lifetime from the session's metadata at `model.request` (cmd/pool/server.ts `cacheTerms`, a fresh
// `session.get`, the pool's own `chosenLifetime`), and the request's breakpoints carry it; a job's start and end are
// `experimental.job.updated` (packages/schema/src/job.ts, `sessionID` its owner); the idle lists the work still running.
import { describe, expect } from "bun:test"
import type { Plugin } from "@opencode/plugin/effect"
import { DateTime, Effect, Option, PubSub, Schema, Stream } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import * as Memory from "@dotfiles/opencode-cache/memory/request-log"
import { chosenLifetime } from "@dotfiles/opencode-cache/pool/lifetimes"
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
const GRANDCHILD = "ses_grand_a"
const PROMPT = 120_000
const MODEL = { providerID: "anthropic", id: "claude-x" }

interface Rec {
  readonly parentID?: string
  readonly agent: string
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
      [ROOT, { agent: "orchestrator", metadata: {} }],
      [CHILD, { parentID: ROOT, agent: "implementor", metadata: {} }],
      [GRANDCHILD, { parentID: CHILD, agent: "worker", metadata: {} }],
    ])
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
                model: MODEL,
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
    /**
     * One step of the session, as the fork runs it: `experimental.step`, then the request on the lifetime the pool
     * reads from the session's metadata (five minutes when it chose none: the implementor's own), its breakpoints
     * marked with it, then the step's end billed as `read` from the cache and `write` to it.
     */
    const step = (sessionID: string, read: number, write: number) =>
      Effect.gen(function* () {
        steps += 1
        yield* run("experimental.step", { sessionID, first: false, messages: [] })
        const agent = Option.getOrElse(Option.map(recordOf(sessionID), (rec) => rec.agent), () => "build")
        const ttl = Option.getOrElse(Option.flatMap(recordOf(sessionID), (rec) => chosenLifetime(rec.metadata)), () => "5m")
        const scope = { sessionID, agent, model: MODEL, kind: "primary" }
        yield* run("model.request", { ...scope, headers: { [CACHE_TTL_HEADER]: ttl } })
        const body = encodeBody({
          system: [{ type: "text", text: "You are an implementor.", cache_control: { type: "ephemeral", ttl } }],
          messages: Array.from({ length: steps }, (_, index) => ({ role: "user", content: `turn ${index}` })),
        })
        const request = new Request("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body })
        yield* run("http.request", { ...scope, request })
        yield* run("http.response", { ...scope, request, response: new Response("", { status: 200 }) })
        yield* emit("session.step.ended", { sessionID, assistantMessageID: `msg_${steps}`, tokens: { input: 100, cache: { read, write } } })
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

/** The field's case: a step, a tool call that starts the work, the step answering it (finish stop), the idle, the wake. */
const replayField = (sessionID: string, work: Work) =>
  Effect.scoped(Effect.gen(function* () {
    const ledger = Memory.make()
    const host = yield* start(ledger)
    yield* host.emit("session.execution.started", { sessionID })
    // Each step reads the whole prompt before it (100 input tokens, what it read, what it wrote) when the cache holds it.
    const first = yield* host.step(sessionID, 0, PROMPT)
    yield* host.emit("session.tool.called", { sessionID, id: "call_a", executed: false })
    yield* host.emit("experimental.job.updated", { info: { ...work.job, status: "running", time: { started: 0 } } })
    yield* host.emit("session.tool.success", { sessionID, id: "call_a" })
    const last = yield* host.step(sessionID, PROMPT + 100, 2_000)
    yield* host.run("experimental.idle", { sessionID, background: [work.idle] })
    yield* host.emit("session.execution.succeeded", { sessionID })
    yield* TestClock.adjust(26.6 * MINUTE)
    yield* host.emit("experimental.job.updated", { info: { ...work.job, status: "completed", time: { started: 0, completed: 1 } } })
    yield* host.emit("session.execution.started", { sessionID })
    const woken = yield* host.step(sessionID, PROMPT + 2_200, 1_000)
    return { first, last, woken, lines: ledger.lines }
  }))

const theHour = (work: Work) =>
  Effect.gen(function* () {
    const { first, last, woken, lines } = yield* replayField(CHILD, work)
    // Nothing ran yet at its first step: its own five minutes.
    expect(first).toBe("5m")
    // The step that answered the call and ended the turn: the work runs, so this request asks for the hour.
    expect(last).toBe("1h")
    expect(woken).toBe("1h")
    // The ledger: after the 26.6-minute wait the request read the hour's cache; no rewrite.
    expect(lines.map((line) => line.cause)).toEqual(["first", "hit", "hit"])
    expect(lines.at(2)).toMatchObject({ previousBreakpoints: [{ scope: "system", ttlMs: 3_600_000 }] })
  })

describe("the waiting implementor's hour in the field", () => {
  it.effect("an implementor whose turn ends while a shell a kernel cell started runs writes its last request at the hour and reads it after the wake", () =>
    theHour(shell(CHILD)))
  it.effect("an implementor whose turn ends while a Code Mode job runs writes its last request at the hour and reads it after the wake", () =>
    theHour(codemode(CHILD)))
  it.effect("an implementor whose turn ends while a child subagent runs writes its last request at the hour and reads it after the wake", () =>
    theHour(child(CHILD)))

  it.effect("a root whose work runs is left to its own lifetime", () =>
    Effect.gen(function* () {
      const { last } = yield* replayField(ROOT, shell(ROOT))
      expect(last).toBe("5m")
    }))

  it.effect("the ledger records whether work was pending at the turn's end, on the request after it", () =>
    Effect.gen(function* () {
      const { lines } = yield* replayField(CHILD, shell(CHILD))
      expect(lines.map((line) => Option.fromUndefinedOr(line.pendingAtTurnEnd))).toEqual([Option.none(), Option.none(), Option.some(true)])
    }))
})
