// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A dead Codex sign-in (workbox, 2026-11-29: every Sol start died "Your authentication token has expired", and the
// usage read of OpenAI came back "unread: cause unknown" for two days on both hosts). OpenCode's core refreshes the
// OpenAI token only by its stored expiry; a token the backend refuses before then stays in use. The pool cannot
// refresh it: it names the cause, holds the login for a sign-in, latches starts on one renew line instead of letting
// each die, and lets them go once the owner signs in again. Two copies of the plugin over one store (the resident
// and a project's, verify-1129d): the dead token goes out once in all, and its renew line is logged once.
import { Effect, Option, Schema } from "effect"
import { HeldSendAnswer } from "@dotfiles/opencode-pool/refuse"
import * as ChatGPT from "../../sim/chatgpt.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { line } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { spentAccount } from "../../tests/fake-chatgpt.ts"

const { seeded } = simulationRunner("cmd/pool/pool-codex-signin.sim.test.ts")
const DIRECTORY = "/scratch/codex-signin"
const PROJECT = "/scratch/codex-signin-project"
const POOL = "dotfiles-opencode.pool"
const MODEL = { providerID: "openai", id: "gpt-6.2-sol-fast" }
const heldSendOf = Schema.decodeUnknownOption(HeldSendAnswer)
const HOST = "workbox"
/** The sign-in hold's appointment: a minute (mods/pool/chatgpt/usage.ts SIGNIN_HOLD_MS). */
const SIGNIN_HOLD_MS = 60_000
const RENEW = `the Codex sign-in on ${HOST} must be renewed: opencode auth login`
const EXPIRED = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))({ error: { message: "Your authentication token has expired. Please try refreshing it.", type: "invalid_request_error", code: "token_expired" } })

const world = (seed: number) =>
  Effect.gen(function* () {
    const account = Provider.accounts(seed, ["sol"]).sol
    const login = { id: "cred_sol", label: "Sol", ...account, expires: World.START + 86_400_000, methodID: "chatgpt-browser", metadata: { accountID: "fixture" } }
    // The backend refuses the stored token though its stored expiry is a day off.
    const live = { access: "made-up-renewed-access" }
    const quota = ChatGPT.make()
    const usage = spentAccount(live.access, "never-claim", World.START)
    usage.fiveHour = 0
    usage.credits.length = 0
    quota.accounts.set("fixture", usage)
    // The model requests that went out (the world's host does not sign them: the core's token is not modelled).
    const sent: Array<number> = []
    const made = World.make({
      seed, model: MODEL, latency: [1, 10], script: () => World.say("unused"),
      provider: { id: "openai", baseURL: "http://127.0.0.1:11",
        handle: () => Effect.sync(() => {
          sent.push(made.now())
          return new Response("data: {\"type\":\"message_stop\"}\n\n")
        }),
      },
      integrations: { openai: [login] },
    })
    // When each request carrying the dead token reached the backend, and when the first was refused.
    const dead: Array<number> = []
    const chatgpt = { ...quota, handle: (request: Request) => Effect.suspend(() => {
      if (request.headers.get("authorization") !== `Bearer ${live.access}`) {
        dead.push(made.now())
        return Effect.succeed(new Response(EXPIRED, { status: 401, headers: { "content-type": "application/json" } }))
      }
      return quota.handle(request)
    }) }
    const plugin = Plugins.pool(new Map(), Plugins.network(Provider.make({ seed, accounts: {}, chatgpt }, made.runtime)))
    // The resident copy and a project's: one host, one store.
    for (const directory of [DIRECTORY, PROJECT])
      yield* made.load(plugin, {
        directory, options: { providers: {}, paced: { openai: "openai" }, sweepMinutes: 0.05, resets: false, fleet: { host: HOST },
          usageURL: ChatGPT.USAGE_URL, limitsFile: "/nonexistent/sim/limits.json" },
      })
    return { made, login, live, sent, dead }
  })

const start = (made: World.World, text: string, directory = DIRECTORY) =>
  Effect.gen(function* () {
    const session = yield* made.session(directory, { title: "No auxiliary title request", model: MODEL })
    yield* made.prompt(session, text)
    yield* made.advance(5_000)
    return session
  })

const warnings = (made: World.World) => made.logs().map((entry) => entry.message)
/** What a session's rows say, as one text. */
const said = (made: World.World, session: string) => made.messages(session).map(line).join("\n")

seeded("a dead Codex sign-in is named, holds the login, latches starts on one renew line, and clears on a new sign-in", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { made, login, live, sent, dead } = yield* world(seed)
    // A start in each copy at once.
    const project = yield* made.session(PROJECT, { title: "No auxiliary title request", model: MODEL })
    yield* made.prompt(project, "the project's start on the dead token")
    const first = yield* start(made, "the first start on the dead token")
    // (iii) The usage read names its cause: status and error type, never "cause unknown".
    expect(warnings(made).some((line) => line.includes("cause unknown"))).toBe(false)
    expect(warnings(made).some((line) => line.includes(`${RENEW} (the usage read of cred_sol came back 401 (token_expired))`))).toBe(true)
    // (ii) The login is held for a sign-in; the start latches on the renew line and nothing went out on the dead token.
    expect(Option.getOrUndefined(heldSendOf(yield* made.rpc(POOL, "heldSend", { sessionID: first })))).toMatchObject({ state: "held" })
    expect(said(made, first)).toContain(`the request is held: ${RENEW}`)
    const deadSends = sent.length
    expect(deadSends).toBe(0)
    // A later start latches too, and sends nothing.
    const second = yield* start(made, "a second start while the sign-in is dead")
    expect(yield* made.rpc(POOL, "heldSend", { sessionID: second })).toMatchObject({ state: "held" })
    expect(sent).toHaveLength(deadSends)
    expect(said(made, project)).toContain(`the request is held: ${RENEW}`)
    // The sweeps of both copies, a minute and more: the dead token goes out once in all, and its line is logged once.
    yield* made.advance(3 * SIGNIN_HOLD_MS)
    const refusedAt = Option.getOrThrow(Option.fromUndefinedOr(dead[0]))
    expect(dead.filter((at) => at > refusedAt)).toEqual([])
    expect(warnings(made).filter((line) => line.includes("must be renewed")).length).toBe(1)
    expect(dead).toHaveLength(1)
    // A latched start's note says the same one line, with no credential id.
    const pace = yield* made.rpc(POOL, "pace", { providerID: MODEL.providerID, model: MODEL.id, dispatch: true })
    expect(pace).toMatchObject({ ok: false, reason: expect.stringContaining(RENEW) })
    expect(pace).not.toMatchObject({ reason: expect.stringContaining("cred_sol") })
    // (iv) The owner signs in again: the hold clears by itself at its next appointment, with no restart, and the
    // next start is served on the new token.
    made.signIn("openai", { ...login, access: live.access })
    yield* made.advance(SIGNIN_HOLD_MS)
    const third = yield* start(made, "after the new sign-in")
    expect(yield* made.rpc(POOL, "heldSend", { sessionID: third })).not.toMatchObject({ state: "held" })
    expect(sent.length).toBeGreaterThan(deadSends)
    expect(said(made, third)).not.toContain("held")
  }))
