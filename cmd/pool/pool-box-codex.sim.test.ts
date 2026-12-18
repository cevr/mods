// ServesCodex: a box reaches the home pool's Codex models through its box endpoint as it reaches OpenCode Go and Claude.
// A stock client's Responses request (the box's own @ai-sdk/openai: its bearer is the box token, no ChatGPT login in
// the box) is prepared at home as a local one leaves (chatgpt/box.ts), placed by the pool on one of its ChatGPT logins
// and signed there by the code a local request's `http.request` hook runs (`directPlace`, the ChatGPT side's `sign`),
// and streamed back. The pool's meter reads the simulated ChatGPT usage (sim/chatgpt.ts); nothing reaches chatgpt.com.
// The box side runs over the fake instabox and fake forward; the endpoint over its in-memory listener.
import { Effect, Layer, Option, Schema, Stream } from "effect"
import { CONFIG_FILE, TOKEN_FILE } from "@dotfiles/opencode-box/endpoint"
import { fakeSeams } from "@dotfiles/opencode-box/endpoint.fake"
import { fakeInstabox } from "@dotfiles/opencode-box/fake"
import { boxNameOf } from "@dotfiles/opencode-box/instabox"
import { type BoxEndpointService, type EndpointRequest, memoryListener, UpstreamFailed } from "@dotfiles/opencode-pool/box-endpoint"
import * as Lease from "@dotfiles/opencode-pool/lease"
import * as MemoryPeers from "@dotfiles/opencode-pool/memory/peers"
import * as LedgerLive from "@dotfiles/opencode-pool/opencode/ledger"
import { POOL_HAND } from "@dotfiles/opencode-pool/status"
import * as ChatGPT from "../../sim/chatgpt.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import type { BoxComposition } from "./box-endpoint/compose.ts"
import { BETA_FEATURES, BODY_LIMIT, ORIGINATOR, OUTPUT_LIMIT, SESSION_HEADER } from "./chatgpt/box-facts.ts"
import { NO_ROOT } from "./hosts.ts"
import { liveWith, make as makePool } from "./server.ts"

const { seeded } = simulationRunner("cmd/pool/pool-box-codex.sim.test.ts")

const HOUR = 3_600_000
const DAY = 24 * HOUR
const WORK = "/scratch/pool-box-codex"
const POOL = "dotfiles-opencode.pool"
const SOL = { providerID: "openai", id: "gpt-6.1-sol" }
const NAMES = ["first", "second"]
const labelOf = (name: string) => `owner-chatgpt-box-label-${name}-4c5d`
const accountOf = (name: string) => `box-chatgpt-account-${name}`
const readJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown))

/** The Responses stream the simulated backend answers with. */
const SERVED = [
  `event: response.created\ndata: {"type":"response.created","response":{"id":"resp_box","status":"in_progress"}}\n\n`,
  `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg_box","delta":"ok"}\n\n`,
  `event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_box","status":"completed","usage":{"input_tokens":120,"input_tokens_details":{"cached_tokens":20},"output_tokens":10}}}\n\n`,
].join("")

/** The Responses request a stock OpenCode sends from the box (@ai-sdk/openai): its bearer is the box token. */
const stockRequest = (homePort: number, token: string, signal: AbortSignal, text = "say ok"): EndpointRequest => ({
  homePort,
  authorization: Option.some(`Bearer ${token}`),
  path: "/openai/responses",
  headers: { accept: "text/event-stream" },
  body: new TextEncoder().encode(encodeJson({
    model: SOL.id,
    stream: true,
    store: false,
    [OUTPUT_LIMIT]: 32_000,
    input: [{ role: "developer", content: "You are opencode." }, { role: "user", content: [{ type: "input_text", text }] }],
    tools: [{ type: "function", name: "bash", description: "Run a command.", parameters: { type: "object", properties: { command: { type: "string" } } } }],
  })),
  signal,
})

const decode = (chunks: ReadonlyArray<Uint8Array>) => chunks.map((chunk) => new TextDecoder().decode(chunk)).join("")

interface Upstream { readonly url: string; readonly headers: Headers; readonly body: string; readonly signal: AbortSignal }

const world = (seed: number, fiveHour: number) =>
  Effect.gen(function* () {
    const accounts = Provider.accounts(seed, NAMES)
    const quota = ChatGPT.make()
    for (const name of NAMES)
      quota.accounts.set(accountOf(name), { access: Option.getOrThrow(Option.fromUndefinedOr(accounts[name])).access, fiveHour, weekly: 5, fiveHourResetAt: World.START + 3 * HOUR, weeklyResetAt: World.START + 3 * DAY, credits: [] })
    const made = World.make({
      seed,
      model: SOL,
      script: () => World.say("ok"),
      provider: { id: SOL.providerID, baseURL: "http://127.0.0.1:11", handle: () => Effect.succeed(new Response(SERVED)) },
      integrations: {
        openai: Object.entries(accounts).map(([name, account]) => ({
          id: `cred_${name}`, label: labelOf(name), ...account, expires: World.START + DAY, methodID: "chatgpt-browser", metadata: { accountID: accountOf(name) },
        })),
      },
    })
    const network = Provider.make({ seed, accounts: {}, chatgpt: quota }, made.runtime)
    const fake = fakeInstabox()
    const endpoint = { current: Option.none<BoxEndpointService>() }
    const upstream: Array<Upstream> = []
    const box: BoxComposition = {
      listener: memoryListener(),
      seams: (served) => Effect.sync(() => {
        endpoint.current = Option.some(served)
        return { instabox: fake, ...fakeSeams(served) }
      }),
      send: (request, body, signal) => Effect.sync(() => {
        upstream.push({ url: request.url, headers: new Headers(request.headers), body: new TextDecoder().decode(body), signal })
        return new Response(SERVED, { headers: { "content-type": "text/event-stream" } })
      }).pipe(Effect.mapError((error) => new UpstreamFailed({ reason: String(error) }))),
      signer: () => Option.none(),
    }
    const leases = Layer.succeed(Lease.Leases, Lease.make())
    const externals = liveWith(() => MemoryPeers.layer(new Map()))
    const pool = makePool((...args: Parameters<typeof externals>) => Layer.merge(externals(...args), leases), Plugins.network(network), LedgerLive.holdAuthority().lock, NO_ROOT, box)
    yield* made.load(pool, { directory: WORK, options: { providers: {}, paced: { openai: "openai" }, sweepMinutes: 0, resets: false, usageURL: ChatGPT.USAGE_URL, limitsFile: "/nonexistent/sim/limits.json" } })
    const session = yield* made.session(WORK, { model: SOL })
    const name = boxNameOf(session)
    yield* fake.create({ name, role: "worker", secrets: [] })
    const secrets = [...Object.values(accounts).flatMap((account) => [account.access, account.refresh]), ...NAMES.flatMap((each) => [labelOf(each), accountOf(each), `cred_${each}`])]
    const fileIn = (path: string) => Option.getOrElse(Option.fromUndefinedOr(fake.boxes.get(name)?.files.get(path)), () => "")
    const grantOf = Effect.suspend(() => Option.match(endpoint.current, { onNone: () => Effect.succeed(Option.none()), onSome: (served) => Effect.map(served.grants(), (grants) => Option.fromUndefinedOr(grants.find((each) => each.session === session))) })).pipe(
      Effect.map(Option.getOrThrow),
    )
    return { made, accounts, fake, endpoint, upstream, session, box: name, secrets, fileIn, grantOf }
  })

seeded("ServesCodex: a stock Responses request from the box is prepared and signed at home on a pool ChatGPT login, and streams back", ({ seed, expect }) =>
  Effect.gen(function* () {
    const bench = yield* world(seed, 10)
    const opened = yield* bench.made.rpc(POOL_HAND, "boxOpen", { box: bench.box, session: bench.session, providers: ["opencode-go", "openai"] })
    expect(opened).toMatchObject({ ok: true, providers: ["opencode-go", "openai"] })
    const token = bench.fileIn(TOKEN_FILE)
    expect(token).toMatch(/^bxt_[0-9a-f]{48}$/)
    // NoKeyInBox: the box's config names the endpoint and the token file; no login, refresh token, label or account id.
    expect(readJson(bench.fileIn(CONFIG_FILE))).toMatchObject({ provider: { "home-openai": { npm: "@ai-sdk/openai", options: { apiKey: `{file:${TOKEN_FILE}}` }, models: { [SOL.id]: { name: SOL.id } } } } })
    const inBox = [bench.fileIn(TOKEN_FILE), bench.fileIn(CONFIG_FILE), ...bench.fake.calls.flatMap((call) => Option.getOrElse(Option.fromUndefinedOr(call.argv), () => []))].join("\n")
    for (const secret of bench.secrets) expect(inBox.includes(secret)).toBe(false)

    const endpoint = Option.getOrThrow(bench.endpoint.current)
    const grant = yield* bench.grantOf
    // RefusedWithoutToken: nothing reaches ChatGPT.
    expect(yield* bench.made.runtime.run(endpoint.serve({ ...stockRequest(grant.homePort, token, new AbortController().signal), authorization: Option.none() }))).toMatchObject({ kind: "refused", status: 401 })
    expect(bench.upstream).toEqual([])

    const client = new AbortController()
    const answer = yield* bench.made.runtime.run(endpoint.serve(stockRequest(grant.homePort, token, client.signal)))
    if (answer.kind !== "stream") return yield* Effect.die(new Error(`expected a stream, got ${encodeJson(answer)}`))
    expect(answer.status).toBe(200)
    expect(answer.headers?.["content-type"]).toContain("text/event-stream")
    expect(decode(yield* bench.made.runtime.run(Stream.runCollect(answer.chunks)))).toBe(SERVED)

    // Placed by the pool on one of its logins and signed there as a local request is: the login's bearer and account,
    // the client name, the beta features, the home session as the cache's session; the box's token never goes upstream.
    expect(bench.upstream).toHaveLength(1)
    const sent = Option.getOrThrow(Option.fromUndefinedOr(bench.upstream[0]))
    expect(sent.url).toBe("https://chatgpt.com/backend-api/codex/responses")
    const placedOn = NAMES.find((name) => sent.headers.get("authorization") === `Bearer ${bench.accounts[name]?.access}`)
    expect(placedOn).toBeDefined()
    expect(sent.headers.get("chatgpt-account-id")).toBe(accountOf(placedOn ?? ""))
    expect(sent.headers.get("originator")).toBe(ORIGINATOR)
    expect(sent.headers.get(BETA_FEATURES.header)).toBe(BETA_FEATURES.value)
    expect(sent.headers.get(SESSION_HEADER)).toBe(bench.session)
    expect([...sent.headers.keys()].filter((key) => key.startsWith("x-opencode-credential") || key.startsWith("x-opencode-handoff"))).toEqual([])
    expect(sent.headers.get("authorization")).not.toContain(token)
    expect(sent.body).not.toContain(token)
    expect(readJson(sent.body)).not.toHaveProperty(OUTPUT_LIMIT)
    expect(readJson(sent.body)).toMatchObject({ model: SOL.id, stream: true, store: false })
    // StreamsPassThrough: the upstream request shares the box's abort.
    client.abort()
    expect(sent.signal.aborted).toBe(true)
    // The box's turn holds nothing on its home session.
    expect(yield* bench.made.rpc(POOL, "heldSend", { sessionID: bench.session })).toEqual({})

    // A body past ChatGPT's uncompressed limit is refused by name at home: nothing sent.
    const large = yield* bench.made.runtime.run(endpoint.serve(stockRequest(grant.homePort, token, new AbortController().signal, "x".repeat(BODY_LIMIT))))
    if (large.kind !== "stream") return yield* Effect.die(new Error(`expected an answer, got ${encodeJson(large)}`))
    expect(large.status).toBe(413)
    expect(decode(yield* bench.made.runtime.run(Stream.runCollect(large.chunks)))).toContain(`at most ${BODY_LIMIT} uncompressed`)
    expect(bench.upstream).toHaveLength(1)
  }),
)

seeded("ServesCodex: a pool whose every ChatGPT login is spent answers the box 429 with Retry-After and sends nothing", ({ seed, expect }) =>
  Effect.gen(function* () {
    const bench = yield* world(seed, 100)
    yield* bench.made.rpc(POOL_HAND, "boxOpen", { box: bench.box, session: bench.session, providers: ["openai"] })
    const token = bench.fileIn(TOKEN_FILE)
    const endpoint = Option.getOrThrow(bench.endpoint.current)
    const grant = yield* bench.grantOf
    const held = yield* bench.made.runtime.run(endpoint.serve({ ...stockRequest(grant.homePort, token, new AbortController().signal), path: "/responses" }))
    expect(held).toMatchObject({ kind: "held", status: 429 })
    if (held.kind === "held") {
      expect(held.until).toBeGreaterThan(bench.made.now())
      expect(held.retryAfterMs).toBeGreaterThan(0)
    }
    expect(bench.upstream).toEqual([])
  }),
)

seeded("A box granted OpenCode Go alone is refused Codex by name, and nothing reaches ChatGPT", ({ seed, expect }) =>
  Effect.gen(function* () {
    const bench = yield* world(seed, 10)
    yield* bench.made.rpc(POOL_HAND, "boxOpen", { box: bench.box, session: bench.session })
    const token = bench.fileIn(TOKEN_FILE)
    const endpoint = Option.getOrThrow(bench.endpoint.current)
    const grant = yield* bench.grantOf
    expect(grant.providers).toEqual(["opencode-go"])
    const answer = yield* bench.made.runtime.run(endpoint.serve(stockRequest(grant.homePort, token, new AbortController().signal)))
    expect(answer).toMatchObject({ kind: "not-granted", status: 403, provider: "openai" })
    expect(bench.upstream).toEqual([])
  }),
)
