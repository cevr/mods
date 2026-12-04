// The Claude sign-in's test world: a fake token endpoint on loopback that trades a pasted code for a grant naming an
// account and rotates refresh tokens (a spent one answers 400), and a scratch login store with made-up slots. Every
// token is a fake. Shared by the sign-in's own tests (signin.test.ts) and the command's (../signin.test.ts).
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import * as BunServices from "@effect/platform-bun/BunServices"
import { expect } from "bun:test"
import { Effect, FileSystem, Layer, Option, Path, Schema } from "effect"
import { SecureRandom } from "effect/crypto"
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { StoreCredentialError, StoreSource, storeProcess } from "@dotfiles/opencode-pool/anthropic/store/store"
import type { Endpoint } from "./signin.ts"

export const NOW = 1_800_000_000_000
export const HOUR = 3_600_000
export const Platform = Layer.mergeAll(BunServices.layer, SecureRandom.layerWebCrypto, FetchHttpClient.layer)

/** The fake token endpoint: the refresh tokens it would trade, what it was sent, and the email its next grant names. */
export interface Fake {
  readonly endpoint: Endpoint
  readonly live: Set<string>
  /** Every token the fake issued, and every code verifier it was sent. */
  readonly secrets: Array<string>
  readonly calls: () => number
  readonly grantEmail: { current: string }
  /** Runs as a code is traded, before the grant answers: what changes on the host meanwhile. */
  readonly beforeGrant: { current: Effect.Effect<void> }
}

/** The fake token endpoint on loopback: a form trades a refresh token (the store's refresh), JSON a pasted code. */
export const fake = Effect.fn("fake")(function* () {
  const live = new Set<string>()
  const secrets: Array<string> = []
  const grantEmail = { current: "alpha@example.test" }
  const beforeGrant = { current: Effect.void }
  const counter = { calls: 0 }
  const issue = (kind: string) => {
    const made = `fake-${kind}-${counter.calls}-${secrets.length}`
    secrets.push(made)
    return made
  }
  const grant = (account: Option.Option<string>) => {
    const refresh = issue("refresh")
    live.add(refresh)
    return HttpServerResponse.jsonUnsafe({
      access_token: issue("access"),
      refresh_token: refresh,
      expires_in: 8 * 3600,
      account: Option.getOrNull(Option.map(account, (email) => ({ uuid: "uuid-1", email_address: email }))),
    })
  }
  const refused = (description: string) => HttpServerResponse.jsonUnsafe({ error: "invalid_grant", error_description: description }, { status: 400 })
  const answer = (body: string) => {
    counter.calls += 1
    const form = new URLSearchParams(body)
    if (form.get("grant_type") === "refresh_token") {
      if (!live.delete(String(form.get("refresh_token")))) return refused("Refresh token not found or invalid")
      return grant(Option.none())
    }
    const sent = decodeExchange(body)
    secrets.push(sent.code_verifier)
    if (sent.code !== "good-code") return refused("Invalid authorization code")
    // An empty grantEmail grants a login that names no account.
    return grant(Option.filter(Option.some(grantEmail.current), (email) => email !== ""))
  }
  const server = yield* BunHttpServer.make({ hostname: "127.0.0.1", port: 0 })
  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const body = yield* Effect.orElseSucceed(request.text, () => "")
      if (body.includes('"authorization_code"')) yield* beforeGrant.current
      return answer(body)
    }),
  )
  const endpoint: Endpoint = { tokenURL: `${HttpServer.formatAddress(server.address)}/v1/oauth/token` }
  return { endpoint, live, secrets, calls: () => counter.calls, grantEmail, beforeGrant } satisfies Fake
})

/** The code exchange's JSON body, as the command sends it. */
const decodeExchange = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ code: Schema.String, code_verifier: Schema.String })))

/** A scratch store with alpha (its email recorded, its refresh token refused) and beta (good for hours). */
export const store = Effect.fn("store")(function* (endpoint: Fake) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "pool-signin-" })
  const slots = path.join(dir, ".slots", "anthropic")
  yield* fs.makeDirectory(slots, { recursive: true })
  const slot = (label: string, email: string, expires: number) => {
    const refresh = `fake-signed-in-${label}`
    endpoint.secrets.push(refresh, `fake-access-${label}`)
    return fs.writeFileString(
      path.join(slots, label),
      `{"_tag":"Oauth","type":"oauth","access":"fake-access-${label}","refresh":"${refresh}","expires":${expires},"metadata":{"owner":"gent","email":"${email}"},"signedInAt":1}`,
    )
  }
  yield* slot("alpha", "alpha@example.test", NOW - 1000)
  yield* slot("beta", "beta@example.test", NOW + 8 * HOUR)
  endpoint.live.add("fake-signed-in-beta")
  const open = () => new StoreSource({ dir, tokenURL: endpoint.endpoint.tokenURL, now: () => NOW, process: storeProcess() })
  // The server tried alpha's refresh token: the endpoint refused it, so the store holds alpha for a sign-in.
  const refused = yield* Effect.flip(open().resolveEffect("store:alpha"))
  expect(refused instanceof StoreCredentialError && refused.kind).toBe("rejected")
  return { dir, open, file: (label: string) => fs.readFileString(path.join(slots, label)) }
})

export const quiet = (lines: ReadonlyArray<string>, secrets: ReadonlyArray<string>) => {
  const all = lines.join("\n")
  for (const secret of secrets) expect(all).not.toContain(secret)
}
