// ServesAnthropic: a box reaches the home pool's Claude models through its box endpoint as it reaches OpenCode Go.
// A stock client's Messages request (the box's own @ai-sdk/anthropic: its x-api-key is the box token, no Claude
// login in the box) is placed by the home pool on one of its logins (its own handoff decision: pacing, holds,
// counting) and shaped by the Anthropic auth plugin's own request and response hooks, on the world's Anthropic (no
// network). The box side runs over the fake instabox and fake forward; the endpoint over its in-memory listener.
import { Effect, Layer, Option, Schema, Stream } from "effect"
import * as SourcesLive from "@dotfiles/opencode-anthropic-auth/registry/credential-sources"
import { CLAUDE_CODE_IDENTITY } from "@dotfiles/opencode-anthropic-auth/system-prompt"
import { make as makeAuth, makeShared } from "../anthropic-auth/server.ts"
import { CONFIG_FILE, TOKEN_FILE } from "@dotfiles/opencode-box/endpoint"
import { fakeSeams } from "@dotfiles/opencode-box/endpoint.fake"
import { fakeInstabox } from "@dotfiles/opencode-box/fake"
import { boxNameOf } from "@dotfiles/opencode-box/instabox"
import { type BoxEndpointService, type EndpointRequest, memoryListener, UpstreamFailed } from "@dotfiles/opencode-pool/box-endpoint"
import * as Lease from "@dotfiles/opencode-pool/lease"
import * as MemoryPeers from "@dotfiles/opencode-pool/memory/peers"
import * as LedgerLive from "@dotfiles/opencode-pool/opencode/ledger"
import { POOL_HAND } from "@dotfiles/opencode-pool/status"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import type { BoxComposition } from "./box-endpoint/compose.ts"
import { boxSigner } from "./anthropic/box.ts"
import { NO_ROOT } from "./hosts.ts"
import { liveWith, make as makePool } from "./server.ts"

const { seeded } = simulationRunner("cmd/pool/pool-box-anthropic.sim.test.ts")

const HOUR = 3_600_000
const WORK = "/scratch/pool-box-anthropic"
const POOL = "dotfiles-opencode.pool"
const OPUS = { providerID: "anthropic", id: "claude-opus-5-5" }
const SERVED = "box-anthropic-served-7d3e"
const NAMES = ["first", "second"]
const labelOf = (name: string) => `owner-claude-box-label-${name}-1a2b`
const readJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown))

/** The Messages request a stock OpenCode sends from the box (@ai-sdk/anthropic): its key header is the box token. */
const stockRequest = (homePort: number, token: string, signal: AbortSignal, prefix = "/anthropic"): EndpointRequest => ({
  homePort,
  authorization: Option.some(`Bearer ${token}`),
  path: `${prefix}/messages`,
  headers: { accept: "text/event-stream", "anthropic-version": "2023-06-01" },
  body: new TextEncoder().encode(encodeJson({
    model: OPUS.id,
    max_tokens: 1024,
    stream: true,
    system: [{ type: "text", text: "You are opencode, an interactive CLI tool." }],
    messages: [{ role: "user", content: [{ type: "text", text: "say ok" }] }],
    tools: [{ name: "bash", description: "Run a command.", input_schema: { type: "object", properties: { command: { type: "string" } } } }],
  })),
  signal,
})

const decode = (chunks: ReadonlyArray<Uint8Array>) => chunks.map((chunk) => new TextDecoder().decode(chunk)).join("")

const world = (seed: number, answer: () => Provider.Answer) =>
  Effect.gen(function* () {
    const accounts = Provider.accounts(seed, NAMES)
    const bodies: Array<Provider.RequestInfo["body"]> = []
    const made = World.make({
      seed,
      model: OPUS,
      script: () => World.say(""),
      anthropic: { accounts, script: ({ body }) => { bodies.push(body); return answer() } },
      integrations: {
        anthropic: Object.entries(accounts).map(([name, account]) => ({
          id: `cred_${name}`, label: labelOf(name), ...account, expires: World.START + 8 * HOUR,
        })),
      },
    })
    const provider = made.provider()
    const shared = makeShared()
    const fake = fakeInstabox()
    const endpoint = { current: Option.none<BoxEndpointService>() }
    const upstream: Array<{ readonly url: string; readonly signal: AbortSignal; readonly apiKey: boolean }> = []
    const box: BoxComposition = {
      listener: memoryListener(),
      seams: (served) => Effect.sync(() => {
        endpoint.current = Option.some(served)
        return { instabox: fake, ...fakeSeams(served) }
      }),
      send: (request, body, signal) => Effect.suspend(() => {
        upstream.push({ url: request.url, signal, apiKey: request.headers.has("x-api-key") })
        return provider.handle(new Request(request.url, { method: "POST", headers: request.headers, body: body.slice(), signal }))
      }).pipe(Effect.mapError((error) => new UpstreamFailed({ reason: String(error) }))),
      signer: (providerID) => Option.filter(Option.some(boxSigner((location) => Option.fromUndefinedOr(shared.preparations.get(location)))), () => providerID === "anthropic"),
    }
    yield* made.load(makeAuth({ fetch: provider.fetch, env: () => ({ baseUrl: Provider.ORIGIN, insecure: void 0, versionOverride: void 0 }), shared, registry: SourcesLive.processRegistry }), { directory: WORK })
    const leases = Layer.succeed(Lease.Leases, Lease.make())
    const externals = liveWith(() => MemoryPeers.layer(new Map()))
    const pool = makePool((...args: Parameters<typeof externals>) => Layer.merge(externals(...args), leases), Plugins.network(provider), LedgerLive.holdAuthority().lock, NO_ROOT, box)
    yield* made.load(pool, { directory: WORK, options: { sweepMinutes: 0, limitsFile: "/nonexistent/sim/limits.json" } })
    const session = yield* made.session(WORK, { model: OPUS })
    const name = boxNameOf(session)
    yield* fake.create({ name, role: "worker", secrets: [] })
    const secrets = [...Object.values(accounts).flatMap((account) => [account.access, account.refresh]), ...NAMES.flatMap((each) => [labelOf(each), `cred_${each}`])]
    const fileIn = (path: string) => Option.getOrElse(Option.fromUndefinedOr(fake.boxes.get(name)?.files.get(path)), () => "")
    const grantOf = Effect.suspend(() => Option.match(endpoint.current, { onNone: () => Effect.succeed(Option.none()), onSome: (served) => Effect.map(served.grants(), (grants) => Option.fromUndefinedOr(grants.find((each) => each.session === session))) })).pipe(
      Effect.map(Option.getOrThrow),
    )
    return { made, provider, fake, endpoint, upstream, bodies, session, box: name, secrets, fileIn, grantOf }
  })

const served = (): Provider.Answer => ({ kind: "ok", text: SERVED })

seeded("ServesAnthropic: a stock Messages request from the box is placed by the pool on a pool login, shaped as a local one is, and streams back", ({ seed, expect }) =>
  Effect.gen(function* () {
    const bench = yield* world(seed, served)
    const opened = yield* bench.made.rpc(POOL_HAND, "boxOpen", { box: bench.box, session: bench.session, providers: ["opencode-go", "anthropic"] })
    expect(opened).toMatchObject({ ok: true, providers: ["opencode-go", "anthropic"] })
    const token = bench.fileIn(TOKEN_FILE)
    expect(token).toMatch(/^bxt_[0-9a-f]{48}$/)
    // NoKeyInBox: the box's config names the endpoint and the token file; no login, refresh token, label or account id.
    expect(readJson(bench.fileIn(CONFIG_FILE))).toMatchObject({ provider: { "home-anthropic": { npm: "@ai-sdk/anthropic", options: { apiKey: `{file:${TOKEN_FILE}}` }, models: { [OPUS.id]: { name: OPUS.id } } } } })
    const inBox = [bench.fileIn(TOKEN_FILE), bench.fileIn(CONFIG_FILE), ...bench.fake.calls.flatMap((call) => Option.getOrElse(Option.fromUndefinedOr(call.argv), () => []))].join("\n")
    for (const secret of bench.secrets) expect(inBox.includes(secret)).toBe(false)

    const endpoint = Option.getOrThrow(bench.endpoint.current)
    const grant = yield* bench.grantOf
    // RefusedWithoutToken: nothing reaches Anthropic.
    expect(yield* bench.made.runtime.run(endpoint.serve({ ...stockRequest(grant.homePort, token, new AbortController().signal), authorization: Option.none() }))).toMatchObject({ kind: "refused", status: 401 })
    expect(bench.upstream).toEqual([])

    const client = new AbortController()
    const answer = yield* bench.made.runtime.run(endpoint.serve(stockRequest(grant.homePort, token, client.signal)))
    if (answer.kind !== "stream") return yield* Effect.die(new Error(`expected a stream, got ${encodeJson(answer)}`))
    expect(answer.status).toBe(200)
    expect(answer.headers?.["content-type"]).toContain("text/event-stream")
    const text = decode(yield* bench.made.runtime.run(Stream.runCollect(answer.chunks)))
    expect(text).toContain("event: message_start")
    expect(text).toContain(SERVED)

    // Placed by the pool on one of its logins and signed there as a local request is: Claude Code's betas, session
    // header and identity, the tools under their aliases; the box's key never goes upstream, nor any internal header.
    const messages = bench.provider.received().filter((each) => each.path === "/v1/messages")
    expect(messages).toHaveLength(1)
    const sent = messages[0]
    expect(["first", "second"]).toContain(sent?.account)
    expect(sent?.betas).toEqual(expect.arrayContaining(["oauth-2025-04-20", "claude-code-20250219"]))
    expect(sent?.sessionHeader).not.toBe("")
    expect(sent?.opencodeHeaders).toEqual([])
    expect(bench.upstream.map((each) => each.apiKey)).toEqual([false])
    const body = encodeJson(bench.bodies[0])
    expect(body).toContain(CLAUDE_CODE_IDENTITY)
    expect(body).not.toContain('"name":"bash"')
    // StreamsPassThrough: the upstream request shares the box's abort.
    client.abort()
    expect(bench.upstream[0]?.signal.aborted).toBe(true)
    // The box's turn holds nothing on its home session.
    expect(yield* bench.made.rpc(POOL, "heldSend", { sessionID: bench.session })).toEqual({})
  }),
)

seeded("ServesAnthropic: a pool that holds every Claude login answers the box 429 with Retry-After and sends nothing", ({ seed, expect }) =>
  Effect.gen(function* () {
    const resetAt = World.START + 3 * HOUR
    const bench = yield* world(seed, () => ({ kind: "usage-429", claim: "five_hour", resetAt }))
    yield* bench.made.rpc(POOL_HAND, "boxOpen", { box: bench.box, session: bench.session, providers: ["anthropic"] })
    const token = bench.fileIn(TOKEN_FILE)
    const endpoint = Option.getOrThrow(bench.endpoint.current)
    const grant = yield* bench.grantOf
    // Each login refuses on its own spent window: the pool learns it from the answers, as from a local session's.
    for (const _ of [1, 2]) {
      const refused = yield* bench.made.runtime.run(endpoint.serve(stockRequest(grant.homePort, token, new AbortController().signal, "")))
      expect(refused).toMatchObject({ status: 429 })
    }
    const before = bench.provider.received().filter((each) => each.path === "/v1/messages").length
    const held = yield* bench.made.runtime.run(endpoint.serve(stockRequest(grant.homePort, token, new AbortController().signal, "")))
    expect(held).toMatchObject({ kind: "held", status: 429 })
    if (held.kind === "held") {
      expect(held.until).toBeGreaterThan(bench.made.now())
      expect(held.retryAfterMs).toBeGreaterThan(0)
    }
    expect(bench.provider.received().filter((each) => each.path === "/v1/messages").length).toBe(before)
  }),
)

seeded("A box granted OpenCode Go alone is refused Anthropic by name, and nothing reaches Anthropic", ({ seed, expect }) =>
  Effect.gen(function* () {
    const bench = yield* world(seed, served)
    yield* bench.made.rpc(POOL_HAND, "boxOpen", { box: bench.box, session: bench.session })
    const token = bench.fileIn(TOKEN_FILE)
    const endpoint = Option.getOrThrow(bench.endpoint.current)
    const grant = yield* bench.grantOf
    expect(grant.providers).toEqual(["opencode-go"])
    const answer = yield* bench.made.runtime.run(endpoint.serve(stockRequest(grant.homePort, token, new AbortController().signal)))
    expect(answer).toMatchObject({ kind: "not-granted", status: 403, provider: "anthropic" })
    expect(bench.upstream).toEqual([])
    expect(bench.provider.received().filter((each) => each.path === "/v1/messages")).toEqual([])
  }),
)
