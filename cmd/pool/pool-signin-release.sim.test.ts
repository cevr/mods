// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A fresh sign-in is used at once, on the simulated host with the host's Step hold: both store logins' refresh
// tokens are refused, so the turn's request is held on its Step for a new sign-in. The pool's own sign-in command
// (cmd/pool/signin.ts `run`) then signs alpha in again, through a token endpoint that trades the pasted code for
// tokens the world's provider accepts. Nothing else tells the pool: the held request goes out on alpha within one
// recheck of the Step (a minute), not at the 30-minute retry of a refused login.
import { Effect, Layer, Option, Schema } from "effect"
import { SecureRandom } from "effect/crypto"
import { HttpClient, HttpClientResponse } from "effect/http"
import * as MemorySlots from "@dotfiles/opencode-pool/memory/slots"
import { HeldSendAnswer } from "@dotfiles/opencode-pool/refuse"
import { encodeRefresh, StoreSource } from "@dotfiles/opencode-pool/anthropic/store/store"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { line } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { type Prompter, run } from "./anthropic/signin.ts"

const { seeded } = simulationRunner("cmd/pool/pool-signin-release.sim.test.ts")

const POOL = "dotfiles-opencode.pool"
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const WORK = "/scratch/work"
const STORE = "/scratch/store-auth"
const TOKEN_URL = `${Provider.ORIGIN}/v1/oauth/token`

const slot = (label: string) => `${STORE}/.slots/anthropic/${encodeURIComponent(label)}`

/** A login as the store's own sign-in writes it, its account's email recorded, expired: its next use refreshes it. */
const expired = (slots: MemorySlots.MemorySlots, label: string, tokens: { readonly access: string; readonly refresh: string }) =>
  slots.put(slot(label), encodeRefresh({ type: "oauth", ...tokens, expires: World.START - 1000, metadata: { owner: "store", email: `${label}@example.test` } }, { ...tokens, expires: World.START - 1000 }))

/** The owner at the command: pastes one code, with the state of the URL it printed. */
const owner = (): Prompter => {
  const said: Array<string> = []
  return {
    say: (text) => Effect.sync(() => void said.push(text)),
    ask: (prompt) =>
      Effect.sync(() => {
        said.push(prompt)
        const url = Option.fromNullishOr(said.findLast((text) => text.startsWith("https://")))
        return Option.flatMap(url, (printed) => Option.fromNullishOr(new URL(printed).searchParams.get("state"))).pipe(
          Option.map((state) => `good-code#${state}`),
        )
      }),
  }
}

/** The token endpoint the command trades the code at: the provider's new sign-in of `account`, its grant naming the account's email. */
const codeEndpoint = (provider: () => Provider.Provider, account: string) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      const tokens = provider().signIn(account)
      return HttpClientResponse.fromWeb(request, Response.json({ access_token: tokens.access, refresh_token: tokens.refresh, expires_in: 8 * 3600, account: { uuid: `uuid-${account}`, email_address: `${account}@example.test` } }))
    }),
  )

seeded("a store login signed in again with the pool's command takes the request held for a sign-in within a minute, with no other word to the pool", ({ seed, expect }) => {
  const accounts = Provider.accounts(seed, ["alpha", "beta"])
  const world = World.make({
    seed,
    sendRefusal: true,
    script: () => World.say(""),
    anthropic: {
      accounts,
      // Every refresh token the store holds now is refused: each login needs a new sign-in.
      token: () => ({ kind: "rejected" }),
      script: ({ body }) => {
        const tools = body["tools"]
        if (Array.isArray(tools) && tools.length > 0) return { kind: "ok", text: "Hello after the sign-in." }
        return { kind: "ok", text: "Greeting" }
      },
    },
  })
  // The token endpoint and randomness the pool's sign-in command runs on, for the whole test.
  const command = Layer.mergeAll(SecureRandom.layerWebCrypto, Layer.succeed(HttpClient.HttpClient, codeEndpoint(world.provider, "alpha")))
  return Effect.gen(function* () {
    const slots = MemorySlots.make()
    expired(slots, "alpha", accounts.alpha)
    expired(slots, "beta", accounts.beta)
    const stores = Plugins.stores(slots, world.provider())
    yield* world.load(Plugins.anthropicAuth(world.provider(), stores.registry), { directory: WORK })
    yield* world.load(Plugins.pool(new Map(), stores), {
      directory: WORK,
      options: { sweepMinutes: 0, limitsFile: "/nonexistent/sim/limits.json", sources: [{ kind: "store", dir: STORE, tokenURL: TOKEN_URL }] },
    })
    const session = yield* world.session(WORK)
    yield* world.prompt(session, "say hello")
    // Five minutes on, the turn is held, not ended: nothing went out on either login, and no error.
    yield* world.advance(5 * MINUTE)
    const sent = () => world.provider().received().filter((request) => request.path === "/v1/messages" && request.tools > 0)
    expect(world.sessions.get(session)?.running).toBe(true)
    expect(world.messages(session).filter((message) => message.type === "error")).toEqual([])
    expect(sent()).toEqual([])
    // The pool's own held answer says it is held, for a sign-in, on the turn's Step.
    const held = Schema.decodeUnknownSync(HeldSendAnswer)(yield* world.rpc(POOL, "heldSend", { sessionID: session }))
    expect(held).toMatchObject({ state: "held", hold: { sessionID: session, signIn: true, stepID: expect.any(String) } })

    // The owner signs alpha in again with the pool's command.
    const store = new StoreSource({ dir: STORE, tokenURL: TOKEN_URL, ...stores.source })
    const code = yield* run(store, Option.some("alpha"), owner(), { tokenURL: TOKEN_URL })
    expect(code).toBe(0)
    const signedInAt = world.now()

    yield* world.until(() => world.sessions.get(session)?.running === false, HOUR)
    const transcript = world.messages(session).map(line).join("\n")
    expect(transcript).toContain("Hello after the sign-in.")
    expect(world.messages(session).filter((message) => message.type === "error")).toEqual([])
    expect(sent().map((request) => [request.account, request.status])).toEqual([["alpha", 200]])
    // Within one recheck of the held Step.
    expect(sent()[0]!.at - signedInAt).toBeLessThanOrEqual(MINUTE)
  }).pipe(Effect.provide(command))
})
