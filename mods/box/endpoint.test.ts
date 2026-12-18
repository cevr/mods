// The box side of the pool endpoint (endpoint.ts; model BoxEndpoint.tla), over the fake instabox, fake ssh seams
// (endpoint.fake.ts) and the endpoint over a fake pool path.
import { describe, expect } from "bun:test"
import { Effect, Layer, Option } from "effect"
import { BoxEndpoint, layer as endpointLayer } from "../pool/box-endpoint.ts"
import { fakePool, startedSessions } from "../pool/box/endpoint.fake.ts"
import { BoxModels, type BoxModelAccess, type BoxModelsService, layer } from "./endpoint.ts"
import { fakeInstabox, type FakeInstabox } from "./fake.ts"
import { boxNameOf, CREATE_CREDENTIAL, secretName } from "./instabox.ts"
import { it } from "effect-bun-test"
import { fakeSeams } from "./endpoint.fake.ts"

/** A stand-in for a home account credential: it must never appear in anything a box can read. */
const ACCOUNT_KEY = "sk-home-account-0123456789abcdef"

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
        return layer(fake, fakeSeams(yield* BoxEndpoint))
      })),
      endpointLayer(fakePool(), startedSessions(["ses_a", "ses_b"])),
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
          const access = yield* models.open("ses_a", box)
          expect(access.baseURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/)
          expect(access.secrets).not.toContain(secretName("OPENCODE_API_KEY"))
          expect(access.secrets).not.toContain(CREATE_CREDENTIAL)
          expect(yield* models.tokenIn(box)).toMatch(/^bxt_[0-9a-f]{48}$/)
          const reachable = [access.baseURL, access.tokenFile, ...access.secrets, ...(fake.boxes.get(box)?.files.values() ?? []), ...fake.calls.flatMap((call) => call.argv ?? [])]
          for (const text of reachable) expect(text.includes(ACCOUNT_KEY)).toBe(false)
        }),
      )
    }),
  )

  it.effect("TokenBindsToBox: a box's token works through its own forward only, and is refused once its box is closed", () =>
    Effect.gen(function* () {
      const fake = fakeInstabox()
      const a = yield* boxed(fake, "ses_a")
      const b = yield* boxed(fake, "ses_b")
      yield* withModels(fake, (models) =>
        Effect.gen(function* () {
          yield* models.open("ses_a", a)
          yield* models.open("ses_b", b)
          const tokenA = yield* models.tokenIn(a)
          const ask = { path: "/chat/completions", body: "{}" }
          expect(yield* models.fromBox(a, { ...ask, token: Option.some(tokenA) })).toMatchObject({ kind: "http", status: 200 })
          expect(yield* models.fromBox(b, { ...ask, token: Option.some(tokenA) })).toMatchObject({ kind: "http", status: 401 })
          yield* models.close("ses_a")
          expect((yield* models.fromBox(a, { ...ask, token: Option.some(tokenA) })).kind).toBe("connection-refused")
        }),
      )
    }),
  )

  it.effect("EndpointDiesWithHome: a home restart drops the forward: the box sees connection refused, never another path", () =>
    Effect.gen(function* () {
      const fake = fakeInstabox()
      const a = yield* boxed(fake, "ses_a")
      yield* withModels(fake, (models) =>
        Effect.gen(function* () {
          yield* models.open("ses_a", a)
          const token = yield* models.tokenIn(a)
          yield* models.restartHome()
          expect(yield* models.fromBox(a, { token: Option.some(token), path: "/chat/completions", body: "{}" })).toEqual({ kind: "connection-refused" })
          const again = yield* models.open("ses_a", a)
          expect(yield* models.tokenIn(a)).not.toBe(token)
          expect(again.baseURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/)
        }),
      )
    }),
  )
})
