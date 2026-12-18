// The box side of the pool endpoint (endpoint.ts; model BoxEndpoint.tla), over the fake instabox, fake ssh seams
// (endpoint.fake.ts) and the endpoint over a fake pool path.
import { describe, expect } from "bun:test"
import { Effect, Layer, Match, Option, Schema } from "effect"
import { BoxEndpoint, layer as endpointLayer } from "../pool/box-endpoint.ts"
import { fakePool, startedSessions } from "../pool/box/endpoint.fake.ts"
import { BoxModels, type BoxModelAccess, type BoxModelsService, CONFIG_FILE, layer, TOKEN_FILE } from "./endpoint.ts"
import { fakeInstabox, type FakeInstabox } from "./fake.ts"
import { boxNameOf, CREATE_CREDENTIAL, secretName } from "./instabox.ts"
import { it } from "effect-bun-test"
import { fakeSeams } from "./endpoint.fake.ts"

/** A stand-in for a home account credential: it must never appear in anything a box can read. */
const ACCOUNT_KEY = "sk-home-account-0123456789abcdef"

const GO = "opencode-go"
const ANTHROPIC = "anthropic"
const OPENAI = "openai"
/** Each provider's box client package: its own wire format. */
const npmOf = (provider: string) => Match.value(provider).pipe(Match.when(ANTHROPIC, () => "@ai-sdk/anthropic"), Match.when(OPENAI, () => "@ai-sdk/openai"), Match.orElse(() => "@ai-sdk/openai-compatible"))
const readConfig = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))
/** Each provider's request as the box's stock client sends it, below the box's /v1. */
const ASKS = [
  { provider: GO, path: "/chat/completions" },
  { provider: ANTHROPIC, path: "/anthropic/messages" },
  { provider: OPENAI, path: "/openai/responses" },
] as const

/** BoxModelAccess has exactly these fields: a field that could carry a value fails to compile here. */
type Exactly<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const accessFields: Exactly<keyof BoxModelAccess, "baseURL" | "tokenFile" | "secrets"> = true

const withModels = (fake: FakeInstabox, body: (models: BoxModelsService) => Effect.Effect<void, unknown>) =>
  Effect.provide(
    Effect.gen(function* () {
      return yield* body(yield* BoxModels)
    }),
    Layer.provide(
      Layer.unwrap(Effect.gen(function* () {
        return layer(fake, { ...fakeSeams(yield* BoxEndpoint), models: (provider) => [`${provider}-law-model`], npm: npmOf })
      })),
      endpointLayer(fakePool(), startedSessions(["ses_a", "ses_b"]), { providers: [GO, ANTHROPIC, OPENAI], defaults: [GO] }),
    ),
  )

const boxed = (fake: FakeInstabox, session: string) =>
  fake.create({ name: boxNameOf(session), role: "worker", secrets: [secretName("GH_TOKEN")] })

describe("box endpoint seam laws", () => {
  it.effect("NoKeyInBox: a box holds a loopback URL, its token file and Secret names: no account credential is reachable", () =>
    Effect.gen(function* () {
      expect(accessFields).toBe(true)
      const fake = fakeInstabox()
      fake.home.set("auth.json", ACCOUNT_KEY)
      const box = yield* boxed(fake, "ses_a")
      yield* withModels(fake, (models) =>
        Effect.gen(function* () {
          const access = yield* models.open("ses_a", box, [GO, ANTHROPIC, OPENAI])
          expect(access.baseURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/)
          expect(access.secrets).not.toContain(secretName("OPENCODE_API_KEY"))
          expect(access.secrets).not.toContain(CREATE_CREDENTIAL)
          expect(yield* models.tokenIn(box)).toMatch(/^bxt_[0-9a-f]{48}$/)
          const reachable = [access.baseURL, access.tokenFile, ...access.secrets, ...(fake.boxes.get(box)?.files.values() ?? []), ...fake.calls.flatMap((call) => call.argv ?? [])]
          for (const text of reachable) expect(text.includes(ACCOUNT_KEY)).toBe(false)
          // One provider entry per granted provider, each in its own wire format, each keyed by the token file only.
          const config = readConfig(Option.getOrElse(Option.fromUndefinedOr(fake.boxes.get(box)?.files.get(CONFIG_FILE)), () => "{}"))
          expect(config).toEqual({ $schema: "https://opencode.ai/config.json", provider: {
            home: { npm: "@ai-sdk/openai-compatible", name: "Home pool (opencode-go)", options: { baseURL: access.baseURL, apiKey: `{file:${TOKEN_FILE}}` }, models: { "opencode-go-law-model": { name: "opencode-go-law-model" } } },
            "home-anthropic": { npm: "@ai-sdk/anthropic", name: "Home pool (anthropic)", options: { baseURL: `${access.baseURL}/anthropic`, apiKey: `{file:${TOKEN_FILE}}` }, models: { "anthropic-law-model": { name: "anthropic-law-model" } } },
            "home-openai": { npm: "@ai-sdk/openai", name: "Home pool (openai)", options: { baseURL: `${access.baseURL}/openai`, apiKey: `{file:${TOKEN_FILE}}` }, models: { "openai-law-model": { name: "openai-law-model" } } },
          } })
        }),
      )
    }),
  )

  for (const each of ASKS) {
    it.effect(`TokenBindsToBox (${each.provider}): a box's token works through its own forward only, and is refused once its box is closed`, () =>
      Effect.gen(function* () {
        const fake = fakeInstabox()
        const a = yield* boxed(fake, "ses_a")
        const b = yield* boxed(fake, "ses_b")
        yield* withModels(fake, (models) =>
          Effect.gen(function* () {
            yield* models.open("ses_a", a, [each.provider])
            yield* models.open("ses_b", b, [each.provider])
            const tokenA = yield* models.tokenIn(a)
            const ask = { path: each.path, body: "{}" }
            expect(yield* models.fromBox(a, { ...ask, token: Option.some(tokenA) })).toMatchObject({ kind: "http", status: 200 })
            expect(yield* models.fromBox(b, { ...ask, token: Option.some(tokenA) })).toMatchObject({ kind: "http", status: 401 })
            yield* models.close("ses_a")
            expect((yield* models.fromBox(a, { ...ask, token: Option.some(tokenA) })).kind).toBe("connection-refused")
          }),
        )
      }),
    )

    it.effect(`EndpointDiesWithHome (${each.provider}): a home restart drops the forward: the box sees connection refused, never another path`, () =>
      Effect.gen(function* () {
        const fake = fakeInstabox()
        const a = yield* boxed(fake, "ses_a")
        yield* withModels(fake, (models) =>
          Effect.gen(function* () {
            yield* models.open("ses_a", a, [each.provider])
            const token = yield* models.tokenIn(a)
            yield* models.restartHome()
            expect(yield* models.fromBox(a, { token: Option.some(token), path: each.path, body: "{}" })).toEqual({ kind: "connection-refused" })
            const again = yield* models.open("ses_a", a, [each.provider])
            expect(yield* models.tokenIn(a)).not.toBe(token)
            expect(again.baseURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/)
          }),
        )
      }),
    )
  }
})
