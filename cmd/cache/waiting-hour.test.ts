// The hour from the first request (daily riff 2026-12-21, round 3): an implementor or verifier subagent asks for the
// 1 h lifetime from its first request, at any prompt size, where its provider offers it, and keeps it. A lifetime
// switch on a live cache rewrites the whole prompt (13 of 13 ledger rows), so neither a grant at a turn's end or at a
// step nor the pool's 80k size rule may switch such a session. Roots, other subagents, an explicit lifetime (the
// subagent tool's cacheLifetime lever) and providers without the hour keep today's rules.
//
// The plugin runs whole (`make`, cmd/cache/server.ts) on a stand-in host that orders things as the fork does: each
// step runs `experimental.step` (packages/core/src/session/runner/llm.ts `recordStep`, the first step's too), then
// the pool names the lifetime at `model.request` (cmd/pool/server.ts `cacheTerms`: a fresh `session.get`, the
// session's chosen lifetime from its metadata first, else its agent's five minutes, earning the hour once its prompt
// has grown to 80k and losing it below: `requestCache`'s `grown`), and the request's breakpoints carry it; a job's
// start and end are `experimental.job.updated`; the idle lists the work still running. The field replay of round 1
// (an implementor whose turn ends while its work runs, woken 26.6 minutes later) still reads the hour's cache.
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
        const grown = Option.getOrElse(Option.fromUndefinedOr(prompts.get(sessionID)), () => 0) >= GROWN_AT
        const own = Option.getOrElse(Option.liftPredicate("1h", () => grown), () => "5m")
        const ttl = Option.getOrElse(Option.flatMap(recordOf(sessionID), (rec) => chosenLifetime(rec.metadata)), () => own)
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
        yield* emit("session.step.ended", { sessionID, assistantMessageID: `msg_${steps}`, tokens: { input: 100, cache: { read, write } } })
        prompts.set(sessionID, 100 + read + write)
        return ttl
      })
    const metadataOf = (sessionID: string) => Option.map(recordOf(sessionID), (rec) => rec.metadata)
    return { run, emit, step, metadataOf }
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
    // The hour from its first request: no switch at the step that starts the work, none after the wake.
    expect(first).toBe("1h")
    expect(last).toBe("1h")
    expect(woken).toBe("1h")
    // The ledger: after the 26.6-minute wait the request read the hour's cache; no rewrite.
    expect(lines.map((line) => line.cause)).toEqual(["first", "hit", "hit"])
    expect(lines.at(2)).toMatchObject({ previousBreakpoints: [{ scope: "system", ttlMs: 3_600_000 }] })
  })

describe("the waiting implementor's hour in the field (round 1's replay)", () => {
  it.effect("an implementor whose turn ends while a shell a kernel cell started runs writes its last request at the hour and reads it after the wake", () =>
    theHour(shell(CHILD)))
  it.effect("an implementor whose turn ends while a Code Mode job runs writes its last request at the hour and reads it after the wake", () =>
    theHour(codemode(CHILD)))
  it.effect("an implementor whose turn ends while a child subagent runs writes its last request at the hour and reads it after the wake", () =>
    theHour(child(CHILD)))

  it.effect("a root whose work runs is left to its own lifetime", () =>
    Effect.gen(function* () {
      const { first, last } = yield* replayField(ROOT, shell(ROOT))
      expect(first).toBe("5m")
      // Its prompt has grown past 80k: the pool's size rule, as today.
      expect(last).toBe("1h")
    }))

  it.effect("the ledger records whether work was pending at the turn's end, on the request after it", () =>
    Effect.gen(function* () {
      const { lines } = yield* replayField(CHILD, shell(CHILD))
      expect(lines.map((line) => Option.fromUndefinedOr(line.pendingAtTurnEnd))).toEqual([Option.none(), Option.none(), Option.some(true)])
    }))
})

/** A run of steps on one session: each prompt `size` (read from the cache up to the one before, the rest written). */
const stepsOf = (sessionID: string, sizes: ReadonlyArray<number>) =>
  Effect.scoped(Effect.gen(function* () {
    const ledger = Memory.make()
    const host = yield* start(ledger)
    yield* host.emit("session.execution.started", { sessionID })
    const ttls: Array<string> = []
    let before = 0
    for (const size of sizes) {
      const read = Math.min(before, size - 100)
      ttls.push(yield* host.step(sessionID, read, size - 100 - read))
      before = size
    }
    return { ttls, metadata: host.metadataOf(sessionID), lines: ledger.lines }
  }))

/** Sizes that cross 80k up and back down (a compaction). */
const CROSSING = [40_000, 60_000, 85_000, 120_000, 50_000, 70_000, 90_000]

describe("the hour from an implementor's or verifier's first request", () => {
  it.effect("an implementor's first request and every later one carry the hour, across 80k either way", () =>
    Effect.gen(function* () {
      const { ttls, metadata } = yield* stepsOf(CHILD, CROSSING)
      expect(ttls).toEqual(CROSSING.map(() => "1h"))
      expect(metadata).toEqual(Option.some({ cacheTTL: "1h" }))
    }))

  it.effect("a verifier's too", () =>
    Effect.gen(function* () {
      const { ttls } = yield* stepsOf(VERIFIER, CROSSING)
      expect(ttls).toEqual(CROSSING.map(() => "1h"))
    }))

  it.effect("a root and another subagent keep today's rules: five minutes, the hour from 80k, five again below", () =>
    Effect.gen(function* () {
      const today = ["5m", "5m", "5m", "1h", "1h", "5m", "5m"]
      const root = yield* stepsOf(ROOT, CROSSING)
      expect(root.ttls).toEqual(today)
      expect(root.metadata).toEqual(Option.some({}))
      const worker = yield* stepsOf(WORKER, CROSSING)
      expect(worker.ttls).toEqual(today)
      expect(worker.metadata).toEqual(Option.some({}))
    }))

  it.effect("an explicit lifetime from the lever still wins", () =>
    Effect.gen(function* () {
      const { ttls, metadata } = yield* stepsOf(EXPLICIT, CROSSING)
      expect(ttls).toEqual(CROSSING.map(() => "5m"))
      expect(metadata).toEqual(Option.some({ cacheTTL: "5m" }))
    }))

  it.effect("a provider without the hour is left alone", () =>
    Effect.gen(function* () {
      const { metadata } = yield* stepsOf(OTHER_PROVIDER, CROSSING)
      expect(metadata).toEqual(Option.some({}))
    }))

  // Over any run of steps, job starts and ends, idles with and without work, waits under the hour and prompts
  // crossing 80k either way (each run drawn from its seed), the session's lifetime never changes: every request asks
  // for the hour and carries the breakpoints the one before it carried, so no request switches a live cache.
  it.effect("over any run of steps, jobs, idles, waits and sizes an implementor's or verifier's lifetime never changes", () =>
    Effect.gen(function* () {
      for (let seed = 1; seed <= 24; seed++) {
        const sessionID = Option.getOrElse(Option.liftPredicate(CHILD, () => seed % 2 === 0), () => VERIFIER)
        const ledger = Memory.make()
        const ttls = yield* Effect.scoped(Effect.gen(function* () {
          const host = yield* start(ledger)
          let state = seed * 2_654_435_761
          const draw = (n: number) => {
            state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
            return state % n
          }
          const asked: Array<string> = []
          let before = 0
          let job = 0
          yield* host.emit("session.execution.started", { sessionID })
          for (let action = 0; action < 30; action++) {
            const pick = draw(6)
            if (pick <= 1) {
              const size = 20_000 + draw(180) * 1_000
              const read = Math.min(before, size - 100)
              asked.push(yield* host.step(sessionID, read, size - 100 - read))
              before = size
            } else if (pick === 2) {
              job += 1
              yield* host.emit("experimental.job.updated", { info: { ...shell(sessionID).job, id: `job_${job}`, status: "running", time: { started: 0 } } })
            } else if (pick === 3) {
              yield* host.emit("experimental.job.updated", { info: { ...shell(sessionID).job, id: `job_${job}`, status: "completed", time: { started: 0, completed: 1 } } })
            } else if (pick === 4) {
              yield* host.run("experimental.idle", { sessionID, background: Option.toArray(Option.liftPredicate(shell(sessionID).idle, () => draw(2) === 0)) })
              yield* host.emit("session.execution.succeeded", { sessionID })
              yield* host.emit("session.execution.started", { sessionID })
            } else {
              yield* TestClock.adjust((1 + draw(55)) * MINUTE)
            }
          }
          return asked
        }))
        expect(ttls.every((ttl) => ttl === "1h")).toBe(true)
        for (const line of ledger.lines)
          expect(Option.getOrElse(Option.fromUndefinedOr(line.previousBreakpoints), () => line.breakpoints)).toEqual(line.breakpoints)
      }
    }))
})
