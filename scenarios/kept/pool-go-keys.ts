// Dynamic OpenCode Go API keys on the compiled scratch server, against a loopback fake Go server (both its usage
// endpoint and its chat completions endpoint, distinguishing keys by their Authorization header): nothing reaches
// opencode.ai.
// - Starting with one key over its weekly even-line holds pace; adding a second key (active: false) with NO restart
//   makes it visible immediately (via credential.updated, no 30 s wait), opens pace, and routes requests onto key B.
// - Adding a third equal key (active: false) with NO restart spreads fresh sessions across both eligible keys (B and C)
//   by the pool's existing placement rule while keeping key A unused.
// - Removing key B (DELETE /api/credential/:id) with NO restart drops it immediately and routes subsequent requests
//   only onto the remaining eligible key C (zero requests on removed key B).
// - When a key answers 429 and when another answers 401, the pool holds each key, logs the hold by hashed account id,
//   fails over to an open key, and never writes any key, label, or email into server logs, pool_push, or pool_available.
import { Array as Arr, Clock, Context, Effect, FileSystem, Match, Option, Ref, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { make as makeFakeGo, meter, USAGE_PATH } from "../../tests/fake-go.ts"
import { cell, plain, printed, prompt, session, settled, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, GO_FLASH, listener, portOf } from "../runner/server.ts"

const HOUR = 3_600_000
const DAY = 24 * HOUR
const PACE = "/api/rpc/dotfiles-opencode.pool/pace"
const STATUS = "/api/rpc/dotfiles-opencode.pool/status"
const KEY_A = "synthetic-go-key-alpha-7a11"
const KEY_B = "synthetic-go-key-beta-8b22"
const KEY_C = "synthetic-go-key-gamma-9c33"
const KEY_D = "synthetic-go-key-delta-1d44"
const KEY_E = "synthetic-go-key-echo-2e55"
const LABEL_A = "owner-go-label-alpha-4e1a"
const LABEL_B = "owner-go-label-beta-5f2b"
const LABEL_C = "owner-go-label-gamma-6a3c"
const LABEL_D = "owner-go-label-delta-7b4d"
const LABEL_E = "owner-go-echo@example.invalid"

const PaceAnswer = Schema.fromJsonString(Schema.Struct({
  output: Schema.Struct({
    ok: Schema.Boolean,
    eligible: Schema.optional(Schema.Array(Schema.String)),
    reason: Schema.optional(Schema.String),
  }),
}))
const StatusAnswer = Schema.fromJsonString(Schema.Struct({
  output: Schema.Record(
    Schema.String,
    Schema.Struct({
      accounts: Schema.Array(Schema.Struct({ credentialID: Schema.String })),
    }),
  ),
}))
const JsonObject = Schema.Record(Schema.String, Schema.Json)
const decodeJsonObject = Schema.decodeUnknownOption(JsonObject)
const ProjectConfig = Schema.fromJsonString(JsonObject)
const encodeProjectConfig = Schema.encodeSync(ProjectConfig)

const keyTag = (auth: string): string =>
  Match.value(auth.replace(/^Bearer\s+/iu, "")).pipe(
    Match.when(KEY_A, () => "A"),
    Match.when(KEY_B, () => "B"),
    Match.when(KEY_C, () => "C"),
    Match.when(KEY_D, () => "D"),
    Match.when(KEY_E, () => "E"),
    Match.when("", () => "NONE"),
    Match.orElse(() => "OTHER"),
  )

const sseReply = (text: string): string =>
  [
    `data: {"id":"cmpl_go","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"${text}"},"finish_reason":null}]}`,
    'data: {"id":"cmpl_go","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":10,"total_tokens":110}}',
    "data: [DONE]",
    "",
  ].join("\n\n")

interface Hit {
  readonly phase: string
  readonly key: string
  readonly status: number
  readonly leakedHeader: boolean
}

export const poolGoKeys: Scenario = {
  name: "pool-go-keys",
  covers: ["mods/pool/", "cmd/pool/", "tests/fake-go.ts"],
  always: false,
  server: true,
  limitMinutes: 6,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const fs = yield* FileSystem.FileSystem
    const client = yield* HttpClient.HttpClient
    const fakeGo = makeFakeGo()
    const hitsRef = yield* Ref.make<ReadonlyArray<Hit>>([])
    const usageByKeyRef = yield* Ref.make<ReadonlyArray<string>>([])
    const phaseRef = yield* Ref.make("init")
    const refused429Ref = yield* Ref.make(Option.none<string>())
    const refused401Ref = yield* Ref.make(Option.none<string>())

    const services = yield* listener.pipe(
      Effect.mapError((cause) => new ScenarioFailed({ step: "fake Go listener", reason: cause.message })),
    )
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const auth = Option.getOrElse(Option.fromUndefinedOr(request.headers["authorization"]), () => "")
        const tag = keyTag(auth)
        if (request.url.startsWith(USAGE_PATH) && request.method === "GET") {
          yield* Ref.update(usageByKeyRef, (all) => [...all, tag])
          return HttpServerResponse.fromWeb(
            yield* fakeGo.serve({ path: USAGE_PATH, method: request.method, authorization: auth }, yield* Clock.currentTimeMillis),
          )
        }
        if (request.url.endsWith("/chat/completions") && request.method === "POST") {
          const phase = yield* Ref.get(phaseRef)
          const leakedHeader = Option.isSome(Option.fromUndefinedOr(request.headers["x-opencode-credential-id"]))
          if (phase === "refuse_429") {
            const target = yield* Ref.modify(refused429Ref, (seen) =>
              Option.match(seen, {
                onNone: () => [tag, Option.some(tag)] as const,
                onSome: (chosen) => [chosen, seen] as const,
              }),
            )
            if (tag === target) {
              yield* Ref.update(hitsRef, (all) => [...all, { phase, key: tag, status: 429, leakedHeader }])
              return HttpServerResponse.jsonUnsafe(
                { type: "error", error: { type: "rate_limit_error", message: "Go rate limit" } },
                { status: 429, headers: { "retry-after": "300" } },
              )
            }
          }
          if (phase === "refuse_401") {
            const target = yield* Ref.modify(refused401Ref, (seen) =>
              Option.match(seen, {
                onNone: () => [tag, Option.some(tag)] as const,
                onSome: (chosen) => [chosen, seen] as const,
              }),
            )
            if (tag === target) {
              yield* Ref.update(hitsRef, (all) => [...all, { phase, key: tag, status: 401, leakedHeader }])
              return HttpServerResponse.jsonUnsafe(
                { type: "error", error: { type: "authentication_error", message: "Invalid key" } },
                { status: 401 },
              )
            }
          }
          yield* Ref.update(hitsRef, (all) => [...all, { phase, key: tag, status: 200, leakedHeader }])
          return HttpServerResponse.text(sseReply("ok"), { status: 200, contentType: "text/event-stream" })
        }
        return HttpServerResponse.text("not found", { status: 404 })
      }).pipe(Effect.orDie),
    ).pipe(Effect.provideContext(services))

    const port = portOf(Context.get(services, HttpServer.HttpServer))
    const goOrigin = `http://127.0.0.1:${port}`
    const goUsageURL = `${goOrigin}${USAGE_PATH}`
    const cfgPath = `${server.project}/opencode.json`
    const originalConfig = yield* fs.readFileString(cfgPath).pipe(
      Effect.mapError((cause) => new ScenarioFailed({ step: "read project config", reason: String(cause) })),
    )

    const wireGo = Effect.gen(function* () {
      const parsed = yield* Schema.decodeUnknownEffect(ProjectConfig)(originalConfig)
      const providers = Option.getOrElse(decodeJsonObject(parsed["providers"]), () => ({}))
      yield* fs.writeFileString(cfgPath, `${encodeProjectConfig({
        ...parsed,
        providers: {
          ...providers,
          "opencode-go": {
            name: "Fake Go Keys",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: `${goOrigin}/v1` },
            models: {
              [GO_FLASH]: {
                name: "Flash",
                capabilities: { tools: true, input: ["text"], output: ["text"] },
                limit: { context: 1000000, output: 16000 },
              },
            },
          },
        },
      })}\n`)
    }).pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "wire fake Go config", reason: String(cause) })))

    const restoreConfig = fs.writeFileString(cfgPath, originalConfig).pipe(Effect.ignore)

    yield* server.restart({ ...DEFAULT_KNOBS, goUsage: goUsageURL }, wireGo)

    const began = yield* Clock.currentTimeMillis
    fakeGo.accounts.set(KEY_A, {
      rolling: meter(20, began + 3 * HOUR),
      weekly: meter(65, began + 4 * DAY),
      monthly: meter(20, began + 20 * DAY),
    })
    fakeGo.accounts.set(KEY_B, {
      rolling: meter(0, began + 5 * HOUR),
      weekly: meter(0, began + 4 * DAY),
      monthly: meter(0, began + 20 * DAY),
    })
    fakeGo.accounts.set(KEY_C, {
      rolling: meter(0, began + 5 * HOUR),
      weekly: meter(0, began + 4 * DAY),
      monthly: meter(0, began + 20 * DAY),
    })
    fakeGo.accounts.set(KEY_D, {
      rolling: meter(0, began + 5 * HOUR),
      weekly: meter(0, began + 4 * DAY),
      monthly: meter(0, began + 20 * DAY),
    })
    fakeGo.accounts.set(KEY_E, {
      rolling: meter(0, began + 5 * HOUR),
      weekly: meter(0, began + 4 * DAY),
      monthly: meter(0, began + 20 * DAY),
    })

    const addKey = (key: string, label: string, activate: boolean) =>
      server.post("/api/credential", { integrationID: "opencode-go", label, activate, value: { type: "key", key } }).pipe(
        Effect.map((text) => Option.getOrElse(Option.fromNullishOr(/cred_[A-Za-z0-9]+/u.exec(text)?.[0]), () => "")),
        Effect.orElseSucceed(() => ""),
      )

    const removeKey = (id: string) =>
      client
        .execute(
          HttpClientRequest.delete(`http://127.0.0.1:${server.ports.server}/api/credential/${id}`).pipe(
            HttpClientRequest.setHeaders({
              authorization: server.authorization,
              "x-opencode-directory": encodeURIComponent(server.project),
            }),
          ),
        )
        .pipe(
          Effect.flatMap((response) => Effect.as(response.text, response.status < 300)),
          Effect.timeout("20 seconds"),
          Effect.orElseSucceed(() => false),
        )

    const poolAccounts = server.postAt(server.project, STATUS, { input: {} }).pipe(
      Effect.flatMap((text) => Schema.decodeUnknownEffect(StatusAnswer)(text)),
      Effect.map((decoded) => Option.getOrElse(Option.fromUndefinedOr(decoded.output["opencode-go"]?.accounts), () => []).map((a) => a.credentialID)),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    )

    const askPace = server.postAt(server.project, PACE, { input: { providerID: "opencode-go", model: GO_FLASH } }).pipe(
      Effect.flatMap((text) => Schema.decodeUnknownEffect(PaceAnswer)(text)),
      Effect.map((decoded) => decoded.output),
      Effect.orElseSucceed((): typeof PaceAnswer.Type["output"] => ({ ok: false, eligible: [], reason: "decode failed" })),
    )

    const goModel = { providerID: "opencode-go", id: GO_FLASH }
    const runTurn = (note: string) =>
      Effect.gen(function* () {
        const s = yield* session(server, goModel, "worker")
        yield* prompt(server, s, `turn ${note}`)
        yield* settled(server, 30_000)
      })

    // Phase 1: Single key (KEY_A, active: true) over weekly even-line
    yield* Ref.set(phaseRef, "single")
    const idA = yield* addKey(KEY_A, LABEL_A, true)
    const accounts1 = yield* poolAccounts
    const pace1 = yield* askPace

    // Phase 2: Add KEY_B (active: false) with NO restart -> visible via credential.updated within 5s (vs 30s cache TTL)
    yield* Ref.set(phaseRef, "added_B")
    const idB = yield* addKey(KEY_B, LABEL_B, false)
    const accounts2 = (yield* until(poolAccounts, (ids) => ids.includes(idB), 5_000)).value
    const pace2 = yield* askPace
    yield* runTurn("b-1")
    yield* runTurn("b-2")

    // Phase 3: Add KEY_C (active: false, equal room to KEY_B) with NO restart -> spread across B and C
    yield* Ref.set(phaseRef, "added_C")
    const idC = yield* addKey(KEY_C, LABEL_C, false)
    const accounts3 = (yield* until(poolAccounts, (ids) => ids.includes(idC), 5_000)).value
    const pace3 = yield* askPace
    for (const n of Arr.range(1, 4)) yield* runTurn(`spread-${n}`)

    // Phase 4: Remove KEY_B with NO restart -> dropped via credential.updated within 5s, zero subsequent hits on B, all on C
    yield* Ref.set(phaseRef, "removed_B")
    const deletedB = yield* removeKey(idB)
    const accounts4 = (yield* until(poolAccounts, (ids) => !ids.includes(idB), 5_000)).value
    yield* runTurn("after-remove-1")
    yield* runTurn("after-remove-2")

    // Phase 5: Add KEY_D and make the first chosen key answer 429 -> held in WARN log (no label), fails over to open key
    const idD = yield* addKey(KEY_D, LABEL_D, false)
    yield* until(poolAccounts, (ids) => ids.includes(idD), 5_000)
    yield* Ref.set(phaseRef, "refuse_429")
    yield* runTurn("failover-429")

    // Phase 6: Add KEY_E (email-shaped label) and make the first chosen key answer 401 -> held in WARN log (no label/email), fails over
    const idE = yield* addKey(KEY_E, LABEL_E, false)
    yield* until(poolAccounts, (ids) => ids.includes(idE), 5_000)
    yield* Ref.set(phaseRef, "refuse_401")
    yield* runTurn("failover-401")

    // Check pool_push and pool_available text for secret/label leaks
    const lead = yield* session(server)
    const pushText = plain(Option.getOrElse(yield* cell(server, lead, printed("GK_PUSH", 'tools.pool_push({ action: "status" })'), "GK_PUSH"), () => ""))
    const availText = plain(Option.getOrElse(yield* cell(server, lead, printed("GK_AVAIL", `tools.pool_available({ models: ["opencode-go/${GO_FLASH}"] })`), "GK_AVAIL"), () => ""))

    const hits = yield* Ref.get(hitsRef)
    const usageByKey = yield* Ref.get(usageByKeyRef)
    const logs = yield* server.logs
    const proxied = yield* server.proxied

    // Clean up credentials and restore server config
    yield* removeKey(idE)
    yield* removeKey(idD)
    yield* removeKey(idC)
    yield* removeKey(idA)
    yield* server.restart(DEFAULT_KNOBS, restoreConfig)

    const hitsOf = (p: string) => hits.filter((h) => h.phase === p)
    const countKey = (p: string, k: string) => hitsOf(p).filter((h) => h.key === k).length
    const logLines = logs.split("\n")
    const held429Log = logLines.some((entry) => entry.includes("pool: held") && entry.includes("429") && /acct:[0-9a-f]{12}/u.test(entry))
    const held401Log = logLines.some((entry) => entry.includes("pool: held") && entry.includes("401") && /acct:[0-9a-f]{12}/u.test(entry))
    const refused429Hits = hitsOf("refuse_429")
    const refused401Hits = hitsOf("refuse_401")
    const secrets = [KEY_A, KEY_B, KEY_C, KEY_D, KEY_E, LABEL_A, LABEL_B, LABEL_C, LABEL_D, LABEL_E]
    const allTexts = [logs, pushText, availText].join("\n")
    const leakedSecret = Arr.findFirst(secrets, (secret) => allTexts.includes(secret))

    return outcomeOf([
      [idA !== "" && idB !== "" && idC !== "" && idD !== "" && idE !== "", `five synthetic keys signed in (${idA}, ${idB}, ${idC}, ${idD}, ${idE})`],
      [accounts1.length === 1 && !pace1.ok, `single key over weekly even-line holds pace (accounts: ${accounts1.length}, ok: ${pace1.ok})`],
      [accounts2.includes(idA) && accounts2.includes(idB) && pace2.ok, `adding key B (active:false) is visible immediately with no restart and opens pace (accounts: ${accounts2.length}, ok: ${pace2.ok})`],
      [countKey("added_B", "B") > 0 && countKey("added_B", "A") === 0, `with key A over pace and key B added, requests go on key B with no restart (A=${countKey("added_B", "A")}, B=${countKey("added_B", "B")})`],
      [accounts3.includes(idC) && pace3.ok, `adding key C is visible immediately with no restart (accounts: ${accounts3.length})`],
      [countKey("added_C", "B") > 0 && countKey("added_C", "C") > 0 && countKey("added_C", "A") === 0, `equal eligible keys B and C share fresh sessions (A=${countKey("added_C", "A")}, B=${countKey("added_C", "B")}, C=${countKey("added_C", "C")})`],
      [deletedB && !accounts4.includes(idB) && accounts4.includes(idC), `removing key B drops it immediately with no restart (deleted: ${deletedB}, accounts: ${accounts4.join(",")})`],
      [countKey("removed_B", "B") === 0 && countKey("removed_B", "C") > 0, `after removing key B, zero requests use B and requests go on C (A=${countKey("removed_B", "A")}, B=${countKey("removed_B", "B")}, C=${countKey("removed_B", "C")})`],
      [refused429Hits.some((h) => h.status === 429) && refused429Hits.some((h) => h.status === 200), `429 refusal holds one key and fails over to another (${refused429Hits.map((h) => `${h.key}:${h.status}`).join(",")})`],
      [refused401Hits.some((h) => h.status === 401) && refused401Hits.some((h) => h.status === 200), `401 refusal holds one key and fails over to another (${refused401Hits.map((h) => `${h.key}:${h.status}`).join(",")})`],
      [held429Log && held401Log, `both 429 and 401 holds logged with hashed account id (429: ${held429Log}, 401: ${held401Log})`],
      [usageByKey.includes("A") && usageByKey.includes("B") && usageByKey.includes("C"), `each key's usage meter was read independently (${[...new Set(usageByKey)].join(",")})`],
      [hits.every((h) => !h.leakedHeader), "internal credential header never leaks to the upstream Go endpoint"],
      [Option.isNone(leakedSecret), `no key, label, or email in logs, pool_push, or pool_available (leaked: ${Option.getOrElse(leakedSecret, () => "none")})`],
      [proxied.length === 0, `no request reached the refusing proxy (${proxied.length})`],
    ], [
      `note: hits added_B: A=${countKey("added_B", "A")} B=${countKey("added_B", "B")} C=${countKey("added_B", "C")}`,
      `note: hits added_C: A=${countKey("added_C", "A")} B=${countKey("added_C", "B")} C=${countKey("added_C", "C")}`,
      `note: hits removed_B: A=${countKey("removed_B", "A")} B=${countKey("removed_B", "B")} C=${countKey("removed_B", "C")}`,
      `note: hits refuse_429: ${refused429Hits.map((h) => `${h.key}:${h.status}`).join(",")}`,
      `note: hits refuse_401: ${refused401Hits.map((h) => `${h.key}:${h.status}`).join(",")}`,
    ])
  }),
}
