// The pool's sign-in command on a scratch login store with made-up slots, against a fake token endpoint that trades
// a pasted code for a grant naming an account and rotates refresh tokens (a spent one answers 400). The owner's
// answers are scripted: each pasted code carries the state of the URL the command printed. Every token is a fake.
// @reads all
// @reads-reason computed read at mods/pool/store/store.ts: the store reads its slot files in the test's scratch store
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import * as BunServices from "@effect/platform-bun/BunServices"
import { expect } from "bun:test"
import { Effect, FileSystem, Layer, Option, Path, Ref, Schema } from "effect"
import { SecureRandom } from "effect/crypto"
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { it } from "effect-bun-test"
import { decodeStoredOAuth, StoreCredentialError, StoreSource, storeProcess } from "@dotfiles/opencode-pool/store/store"
import { type Endpoint, type Prompter, run } from "./signin.ts"

const NOW = 1_800_000_000_000
const HOUR = 3_600_000
const test = it.scoped.layer(Layer.mergeAll(BunServices.layer, SecureRandom.layerWebCrypto, FetchHttpClient.layer))

/** The fake token endpoint: the refresh tokens it would trade, what it was sent, and the email its next grant names. */
interface Fake {
  readonly endpoint: Endpoint
  readonly live: Set<string>
  /** Every token the fake issued, and every code verifier it was sent. */
  readonly secrets: Array<string>
  readonly calls: () => number
  readonly grantEmail: { current: string }
}

/** The fake token endpoint on loopback: a form trades a refresh token (the store's refresh), JSON a pasted code. */
const fake = Effect.fn("fake")(function* () {
  const live = new Set<string>()
  const secrets: Array<string> = []
  const grantEmail = { current: "alpha@example.test" }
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
    return grant(Option.some(grantEmail.current))
  }
  const server = yield* BunHttpServer.make({ hostname: "127.0.0.1", port: 0 })
  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      return answer(yield* Effect.orElseSucceed(request.text, () => ""))
    }),
  )
  const endpoint: Endpoint = { tokenURL: `${HttpServer.formatAddress(server.address)}/v1/oauth/token` }
  return { endpoint, live, secrets, calls: () => counter.calls, grantEmail } satisfies Fake
})

/** The code exchange's JSON body, as the command sends it. */
const decodeExchange = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ code: Schema.String, code_verifier: Schema.String })))

/** The owner: pastes each code in `codes` with the state of the URL printed last; skips once they run out. */
const owner = Effect.fn("owner")(function* (codes: ReadonlyArray<string>) {
  const said = yield* Ref.make<ReadonlyArray<string>>([])
  const left = yield* Ref.make(codes)
  const prompter: Prompter = {
    say: (line) => Ref.update(said, (lines) => [...lines, line]),
    ask: (prompt) =>
      Effect.gen(function* () {
        yield* Ref.update(said, (lines) => [...lines, prompt])
        const url = Option.fromNullishOr((yield* Ref.get(said)).findLast((line) => line.startsWith("https://")))
        const state = Option.flatMap(url, (printed) => Option.fromNullishOr(new URL(printed).searchParams.get("state")))
        const next = Option.fromNullishOr((yield* Ref.get(left))[0])
        yield* Ref.update(left, (rest) => rest.slice(1))
        return Option.zipWith(next, state, (code, sent) => `${code}#${sent}`)
      }),
  }
  return { prompter, said: Ref.get(said) }
})

/** A scratch store with alpha (its email recorded, its refresh token refused) and beta (good for hours). */
const store = Effect.fn("store")(function* (endpoint: Fake) {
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
  return { open, file: (label: string) => fs.readFileString(path.join(slots, label)) }
})

const quiet = (lines: ReadonlyArray<string>, secrets: ReadonlyArray<string>) => {
  const all = lines.join("\n")
  for (const secret of secrets) expect(all).not.toContain(secret)
}

test("a refused account is listed by its email, signed in with a pasted code, and served to another process", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    const endpoint = yield* fake()
    const { open, file } = yield* store(endpoint)
    const { prompter, said } = yield* owner(["good-code"])
    expect(yield* run(open(), Option.none(), prompter, endpoint.endpoint)).toBe(0)
    const lines = yield* said
    expect(lines).toContain("Accounts that need a sign-in (1):")
    expect(lines).toContain("  alpha@example.test")
    expect(lines).toContain("Sign in as alpha@example.test: open this URL in a browser signed in to that account, approve, and paste the code it shows.")
    expect(lines).toContain("Signed in alpha@example.test (alpha).")

    const written = Option.getOrThrow(Option.fromNullishOr(decodeStoredOAuth(yield* file("alpha"))))
    expect(written).toMatchObject({ signedInAt: NOW, expires: NOW + 8 * HOUR, metadata: { owner: "gent", email: "alpha@example.test" }, accountId: "uuid-1" })
    expect(endpoint.live.has(written.refresh)).toBe(true)

    // Another process (the running server): nothing held for a sign-in, and the new token served with no trade.
    const server = open()
    expect(yield* server.lost).toEqual([])
    const calls = endpoint.calls()
    expect((yield* server.resolveEffect("store:alpha")).access).toBe(written.access)
    expect(endpoint.calls()).toBe(calls)
    quiet(lines, endpoint.secrets)
  }))

test("a grant naming another email writes nothing and offers the sign-in again", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    const endpoint = yield* fake()
    endpoint.grantEmail.current = "someone-else@example.test"
    const { open, file } = yield* store(endpoint)
    const before = yield* file("alpha")
    const { prompter, said } = yield* owner(["good-code"])
    expect(yield* run(open(), Option.none(), prompter, endpoint.endpoint)).toBe(0)
    const lines = yield* said
    expect(lines).toContain(
      "Wrong account: alpha is alpha@example.test, but someone-else@example.test signed in. Nothing was written; sign in as alpha@example.test.",
    )
    // Offered again, then skipped once the owner pastes nothing.
    expect(lines.filter((line) => line.startsWith("Sign in as alpha@example.test"))).toHaveLength(2)
    expect(lines).toContain("Skipped alpha@example.test.")
    expect(yield* file("alpha")).toBe(before)
    quiet(lines, endpoint.secrets)
  }))

test("a label signs that account in though it needs no sign-in; a failed trade prints the endpoint's words", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    const endpoint = yield* fake()
    endpoint.grantEmail.current = "beta@example.test"
    const { open, file } = yield* store(endpoint)
    const { prompter, said } = yield* owner(["wrong-code", "good-code"])
    expect(yield* run(open(), Option.some("beta"), prompter, endpoint.endpoint)).toBe(0)
    const lines = yield* said
    expect(lines.some((line) => line.startsWith("The sign-in failed: the token endpoint answered 400") && line.includes("Invalid authorization code"))).toBe(true)
    expect(lines).toContain("Signed in beta@example.test (beta).")
    const written = Option.getOrThrow(Option.fromNullishOr(decodeStoredOAuth(yield* file("beta"))))
    expect(written.signedInAt).toBe(NOW)
    expect(endpoint.live.has(written.refresh)).toBe(true)
    quiet(lines, endpoint.secrets)
  }))

test("with nothing to sign in, it says so and lists every account's state", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    const endpoint = yield* fake()
    const { open } = yield* store(endpoint)
    const { prompter: first } = yield* owner(["good-code"])
    expect(yield* run(open(), Option.none(), first, endpoint.endpoint)).toBe(0)
    const { prompter, said } = yield* owner([])
    expect(yield* run(open(), Option.none(), prompter, endpoint.endpoint)).toBe(0)
    const lines = yield* said
    expect(lines[0]).toBe("No store account needs a sign-in.")
    expect(lines.slice(1)).toEqual([
      "  alpha@example.test  (alpha)  signed in 2027-01-15T08:00:00Z  expires 2027-01-15T16:00:00Z",
      "  beta@example.test  (beta)  signed in 1970-01-01T00:00:00Z  expires 2027-01-15T16:00:00Z",
    ])
    quiet(lines, endpoint.secrets)
  }))
