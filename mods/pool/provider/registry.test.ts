// The registry lists every provider once, each integration under exactly one
// (the configuration's bindings first: `providersLaws`),
// and each provider's Layer keeps the PoolProvider laws over a fake of what it
// reads today: the pool's logins and quota RPC (Claude, ChatGPT, OpenCode Go),
// or the read authority of each signed-in account (Antigravity). No law reaches
// a real provider, a real store or a token.
import { expect, test } from "bun:test"
import { Cause, Clock, Effect, Exit, Layer, Match, Option, Queue, Result, Schema, Stream } from "effect"
import { describe, it } from "effect-bun-test"
import { PoolId } from "../account-pool.ts"
import { type HostReading, Span as GroupSpan, WireWhy } from "../antigravity/report.ts"
import * as Antigravity from "../antigravity/provider.ts"
import { GateDecision } from "../antigravity/gate.ts"
import { Answer as GroupAnswer } from "../antigravity/state.ts"
import * as Anthropic from "../anthropic/provider.ts"
import * as ChatGPT from "../chatgpt/provider.ts"
import * as Go from "../go/provider.ts"
import * as MemoryLogins from "../memory/logins.ts"
import * as MemoryQuota from "../memory/quota.ts"
import type { Connection } from "../opencode/logins.ts"
import { type QuotaReading, unread, type UsageRead } from "../quota.ts"
import type { Logins, PublishedReading, Quota } from "../service.ts"
import { AccountId, ADMITTED, Answer, bind, LaunchAnswer, NO_RESETS, type Provider, ProviderId, UsageUnread, windowOfKey } from "./domain.ts"
import { PROVIDERS as CATALOG } from "./catalog.ts"
import { type ProbeWindow, type ProviderProbe, providerLaws, providersLaws, T0 } from "./laws.ts"
import { layerOf, PROVIDERS, providerOf } from "./registry.ts"
import { type Folder, PoolProvider, Providers } from "./service.ts"

const SECRET = "registry-law-secret-0001"

describe("the registry", () => {
  test("lists each provider once, by its folder's name", () => {
    expect(PROVIDERS.map((provider) => provider.id)).toEqual(["anthropic", "chatgpt", "antigravity", "go"].map((id) => ProviderId.make(id)))
    expect(Result.isSuccess(bind(PROVIDERS, {}))).toBe(true)
  })

  test("is the catalog's providers, each once and in its order", () => {
    expect(PROVIDERS).toEqual(CATALOG)
  })

  test("each configured integration has exactly one provider", () => {
    for (const integration of ["anthropic", "openai", "opencode-go", "antigravity"])
      expect(PROVIDERS.filter((provider) => provider.integrations.includes(integration)).length).toBe(1)
    expect(Option.map(providerOf(PROVIDERS, "opencode-go"), (provider) => provider.id)).toEqual(Option.some(ProviderId.make("go")))
    expect(providerOf(PROVIDERS, "unconfigured")).toEqual(Option.none())
    expect(Option.map(providerOf(PROVIDERS, "unconfigured", { unconfigured: ProviderId.make("go") }), (provider) => provider.id)).toEqual(Option.some(ProviderId.make("go")))
  })

  const stub = (provider: Provider): Folder => ({
    provider,
    layerOf: () => Layer.succeed(PoolProvider, PoolProvider.of({
      provider,
      accounts: () => Effect.succeed([]),
      usage: (account) => Effect.fail(new UsageUnread({ provider: provider.id, account, cause: "unknown" })),
      observed: Stream.empty,
      limitOf: () => Option.none(),
      claim: () => Effect.succeed(NO_RESETS),
      gate: () => Effect.succeed(ADMITTED),
    })),
  })
  const memory = (id: string, integrations: readonly [string, ...Array<string>]): Folder =>
    stub({ id: ProviderId.make(id), name: id, integrations, login: "key", windows: [], resets: false, admission: { placement: "client", gated: false } })

  it.effect.layer(layerOf(PROVIDERS.map(stub), { "law-paced": ProviderId.make("go") }))("the registry's providers answer their defaults with no binding, and a bound integration is its provider's", () =>
    Effect.gen(function* () {
      const providers = yield* Providers
      const whose = (integration: string) => Option.map(providers.ofIntegration(integration), (each) => each.provider.id)
      expect(whose("openai")).toEqual(Option.some(ProviderId.make("chatgpt")))
      expect(whose("law-paced")).toEqual(Option.some(ProviderId.make("go")))
      expect(whose("opencode-go")).toEqual(Option.some(ProviderId.make("go")))
    }))

  it.effect.layer(layerOf([memory("one", ["first"]), memory("two", ["second", "third"])]))("Providers finds each by id and by integration", () =>
    Effect.gen(function* () {
      const providers = yield* Providers
      expect(providers.all.map((each) => each.provider.id)).toEqual([ProviderId.make("one"), ProviderId.make("two"), ProviderId.make("two")])
      expect(Option.map(providers.byId(ProviderId.make("two")), (each) => each.provider.id)).toEqual(Option.some(ProviderId.make("two")))
      expect(Option.map(providers.ofIntegration("third"), (each) => each.provider.id)).toEqual(Option.some(ProviderId.make("two")))
      expect(providers.ofIntegration("fourth")).toEqual(Option.none())
    }))

  it.effect("two providers that default to one integration clash, unless a binding says whose it is", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(Effect.scoped(Layer.build(layerOf([memory("one", ["first"]), memory("two", ["first"])]))))
      expect(Exit.isFailure(exit) && Cause.hasFails(exit.cause)).toBe(true)
      const settled = yield* Effect.exit(Effect.scoped(Layer.build(layerOf([memory("one", ["first"]), memory("two", ["first"])], { first: ProviderId.make("two") }))))
      expect(Exit.isSuccess(settled)).toBe(true)
    }))
})

providersLaws("the registry's Providers", (folders, bindings) => layerOf(folders, bindings))

// ── the pool's providers: logins and the quota RPC, faked ──

interface PoolWorld {
  readonly connections: Array<Connection>
  readonly windows: Map<string, ReadonlyArray<ProbeWindow>>
  readonly out: Set<string>
  failing: boolean
  queue: Option.Option<Queue.Queue<PublishedReading>>
}

const readingOf = (windows: ReadonlyArray<ProbeWindow>, at: number): QuotaReading => ({
  at,
  windows: windows.map((window) => ({ name: window.key, utilization: window.used, resetAt: window.resetsAt })),
})

const poolProbe = (folder: { readonly provider: Provider; readonly layer: Layer.Layer<PoolProvider, never, Logins | Quota> }, limited: (until: number) => Answer, ordinary: Answer) =>
  (): ProviderProbe => {
    const pool = PoolId.make(folder.provider.integrations[0])
    const world: PoolWorld = { connections: [], windows: new Map(), out: new Set(), failing: false, queue: Option.none() }
    const integration: MemoryLogins.Integration = { connections: new Map([[pool, world.connections]]), marks: [] }
    const usage = (_: PoolId, credentialID: string): Effect.Effect<UsageRead> =>
      Effect.map(Clock.currentTimeMillis, (now): UsageRead =>
        Match.value(world.failing).pipe(
          Match.when(true, () => unread("network")),
          Match.orElse(() =>
            Option.match(Option.filter(Option.fromUndefinedOr(world.windows.get(credentialID)), () => !world.out.has(credentialID)), {
              onNone: () => unread("signed-out"),
              onSome: (windows) => Result.succeed(readingOf(windows, now)),
            })),
        ))
    const queue = Effect.sync(() => Option.getOrThrow(world.queue))
    return {
      layer: Layer.unwrap(Effect.map(Queue.unbounded<PublishedReading>(), (made) => {
        world.queue = Option.some(made)
        return folder.layer.pipe(Layer.provide(Layer.mergeAll(
          MemoryLogins.layer(integration),
          MemoryQuota.layer(new Map(), new Map([[pool, made]]), () => ({ outcome: "no-credit" }), usage),
        )))
      })),
      secret: SECRET,
      signIn: (account, windows) => Effect.sync(() => {
        if (!world.windows.has(account)) world.connections.push({ type: "credential", method: "oauth", id: account, label: `${account}@example.test` })
        world.windows.set(account, windows)
        world.out.delete(account)
      }),
      signOut: (account) => Effect.sync(() => void world.out.add(account)),
      fail: Effect.sync(() => void (world.failing = true)),
      mend: Effect.sync(() => void (world.failing = false)),
      carry: (account, windows) => Effect.flatMap(queue, (made) => Queue.offer(made, { credentialID: account, reading: readingOf(windows, T0) })),
      limited,
      ordinary,
    }
  }

const http = (status: number, headers: Readonly<Record<string, string>>, model = "law-model") =>
  Answer.Http({
    status,
    header: (name) => Option.fromUndefinedOr(new Map(Object.entries(headers)).get(name.toLowerCase())),
    body: Option.some(`{"error":"limited","token":"${SECRET}"}`),
    model: Option.some(model),
  })
const OK = http(200, {})

providerLaws("the Claude provider over the pool's logins and quota", poolProbe(Anthropic, (until) => http(429, {
  "anthropic-ratelimit-unified-status": "rejected",
  "anthropic-ratelimit-unified-representative-claim": "five_hour",
  "anthropic-ratelimit-unified-5h-utilization": "1",
  "anthropic-ratelimit-unified-5h-reset": String(until / 1000),
}), OK))

providerLaws("the ChatGPT provider over the pool's logins and quota", poolProbe(ChatGPT, (until) => http(429, {
  "x-codex-primary-used-percent": "100",
  "x-codex-primary-window-minutes": "300",
  "retry-after": String((until - T0) / 1000),
}), OK))

providerLaws("the OpenCode Go provider over the pool's logins and quota", poolProbe(Go, (until) => http(429, { "retry-after": String((until - T0) / 1000) }), OK))

// ── Antigravity: each signed-in account's read authority, faked ──

interface AgyWorld {
  readonly signed: Array<AccountId>
  readonly windows: Map<AccountId, ReadonlyArray<ProbeWindow>>
  failing: boolean
  queue: Option.Option<Queue.Queue<{ readonly account: AccountId; readonly reading: HostReading }>>
}

const decodeSpan = Schema.decodeUnknownOption(GroupSpan)

/** A scripted window `<span>:<group>` as the group's window. */
const groupWindows = (windows: ReadonlyArray<ProbeWindow>): HostReading["windows"] =>
  windows.flatMap((window) =>
    Option.toArray(Option.map(
      Option.all({ group: Option.flatMap(windowOfKey(window.key), (found) => found.model), span: decodeSpan(window.key.split(":")[0]) }),
      ({ group, span }) => ({ group, label: group, span, used: window.used, resetAt: window.resetsAt }),
    )))

const admitted = GateDecision.cases.Admitted.make({ group: "gemini", measured: true, answer: GroupAnswer.cases.Open.make({}), geminiFleetCount: 0, geminiAgentCount: 0 })

const sourceOf = (world: AgyWorld, account: AccountId): Antigravity.Signed["source"] => ({
  read: () => Effect.succeed({ note: "read", lines: [] }),
  report: Effect.map(Clock.currentTimeMillis, (now) => ({
    host: "law-host",
    at: now,
    readableSignIn: true,
    limits: [],
    reading: { at: now, host: "law-host", windows: groupWindows(Option.getOrElse(Option.fromUndefinedOr(world.windows.get(account)), () => [])) },
    ...Option.match(Option.liftPredicate(now, () => world.failing), {
      onNone: () => ({}),
      onSome: (at) => ({ failure: { at, why: WireWhy.cases.RequestFailed.make({ why: "unreachable" }) } }),
    }),
  })),
  gate: () => Effect.succeed(admitted),
})

const agyProbe = (): ProviderProbe => {
  const world: AgyWorld = { signed: [], windows: new Map(), failing: false, queue: Option.none() }
  const queue = Effect.sync(() => Option.getOrThrow(world.queue))
  return {
    layer: Layer.unwrap(Effect.map(Queue.unbounded<{ readonly account: AccountId; readonly reading: HostReading }>(), (made) => {
      world.queue = Option.some(made)
      return Antigravity.layer.pipe(Layer.provide(Layer.succeed(Antigravity.Sources, Antigravity.Sources.of({
        signedIn: Effect.sync(() => world.signed.map((account) => ({ account, label: `${account}@example.test`, source: sourceOf(world, account) }))),
        carried: Stream.fromQueue(made),
      }))))
    })),
    secret: SECRET,
    signIn: (account, windows) => Effect.sync(() => {
      if (!world.signed.includes(account)) world.signed.push(account)
      world.windows.set(account, windows)
    }),
    signOut: (account) => Effect.sync(() => void world.signed.splice(0, world.signed.length, ...world.signed.filter((each) => each !== account))),
    fail: Effect.sync(() => void (world.failing = true)),
    mend: Effect.sync(() => void (world.failing = false)),
    carry: (account, windows) => Effect.flatMap(queue, (made) => Queue.offer(made, { account, reading: { at: T0, host: "peer-host", windows: groupWindows(windows) } })),
    limited: (until) => Answer.Line({ text: `Individual quota reached for ${SECRET}. Resets in ${(until - T0) / 1000}s.`, model: Option.some("gemini-3-pro") }),
    ordinary: Answer.Line({ text: "Working on it", model: Option.some("gemini-3-pro") }),
  }
}

providerLaws("the Antigravity provider over each account's read authority", agyProbe)

describe("the Antigravity provider's gate", () => {
  const account = AccountId.make("law-account-a")
  const over = (source: Antigravity.Signed["source"]) => Antigravity.layer.pipe(Layer.provide(Layer.succeed(Antigravity.Sources, Antigravity.hostSources(account, source))))
  const held = GateDecision.cases.Held.make({ group: "gemini", why: "gemini-cap-fleet", retryAt: T0 - 5, reason: "8 Gemini agents run", answer: GroupAnswer.cases.Open.make({}), geminiFleetCount: 8, geminiAgentCount: 1 })
  const source = sourceOf({ signed: [account], windows: new Map(), failing: false, queue: Option.none() }, account)

  it.effect.layer(over({ ...source, gate: () => Effect.succeed(held) }))("is the read authority's start gate: a hold is until a time after the ask, with its reason", () =>
    Effect.gen(function* () {
      const answer = yield* PoolProvider.use((provider) => provider.gate({ model: "gemini-3-pro", running: 9, now: T0 }))
      expect(answer).toEqual(LaunchAnswer.cases.Held.make({ retryAt: T0 + 1, cause: "8 Gemini agents run" }))
    }))

  it.effect.layer(over({ ...source, report: Effect.map(source.report, (report) => ({ ...report, readableSignIn: false })) }))("of a host with no readable sign-in lists nobody", () =>
    Effect.gen(function* () {
      expect(yield* PoolProvider.use((provider) => provider.accounts(true))).toEqual([])
    }))
})
