// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// What may hold a login for messages (workbox, 2026-11-29: eight logins held "for every model (rate-limit)" for
// exactly five minutes each, one per login within five seconds, from one plain-Opus request answered 429 with no
// account status and no end, failing over across them all). Three logins, the auth plugin and the pool, against the
// world's Anthropic. A 429 to the usage reads, a 429 to the token refreshes, or a messages 429 that names no end and
// marks no account window rejected leaves a plain-Opus session served by a login whose own window is open. A 429 on
// the account's own spent window still holds that login.
import { Effect, Schema } from "effect"
import * as MemorySlots from "@dotfiles/opencode-pool/memory/slots"
import { encodeRefresh } from "@dotfiles/opencode-pool/anthropic/store/store"
import { logAccount } from "@dotfiles/opencode-pool/log-account"
import { Pace } from "@dotfiles/opencode-pool/pace"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { line } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/pool/pool-hold-cause.sim.test.ts")

const HOUR = 3_600_000
const WORK = "/scratch/hold-cause"
const RUN_LIMIT_MS = 120_000
const POOL = "dotfiles-opencode.pool"
const OPUS = { providerID: "anthropic", id: "claude-opus-5-5" }
const SERVED = "Served on plain Opus."
const REFUSED = "this request is always refused"
const HELLO = "say hello"
const decodePace = Schema.decodeUnknownSync(Pace)
const encodeBody = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown))

const isTurn = (body: Provider.RequestInfo["body"]) => Array.isArray(body["tools"]) && body["tools"].length > 0

/** What the provider refuses in a case, and how the first turn and the logins are set up for it. */
interface Case {
  readonly name: string
  /** The first session's prompt: the request a messages refusal refuses. */
  readonly first: string
  /** Every messages request is answered by this, else served. */
  readonly answer: (body: Provider.RequestInfo["body"], turns: number) => Provider.Answer
  /** From the second turn on, every usage read is answered 429. */
  readonly usageRefused: boolean
}

const served = (): Provider.Answer => ({ kind: "ok", text: SERVED })
const LATER = World.START + 8 * HOUR

const USAGE: Case = { name: "a 429 to the usage reads", first: HELLO, answer: served, usageRefused: true }
const MESSAGES: Case = {
  name: "a 429 to the messages request, with no end and no account status,", first: REFUSED,
  // One session's request is refused on every login, every time; every other session's is served.
  answer: (body) => answerWhen(encodeBody(body).includes(REFUSED), { kind: "bare-429" }),
  usageRefused: false,
}
const ACCOUNT: Case = {
  name: "account", first: HELLO,
  answer: (_body, turns) => answerWhen(turns <= 3, { kind: "usage-429", claim: "five_hour", resetAt: World.START + 3 * HOUR }),
  usageRefused: false,
}

/** `refused` when `when`, else served. */
function answerWhen(when: boolean, refused: Provider.Answer): Provider.Answer {
  if (when) return refused
  return served()
}

const world = (seed: number, refused: Case) =>
  Effect.gen(function* () {
    const accounts = Provider.accounts(seed, ["first", "second", "third"])
    let turns = 0
    const usage = { refused: false }
    const script = ({ body }: Provider.RequestInfo): Provider.Answer => {
      if (!isTurn(body)) return { kind: "ok", text: "Greeting" }
      turns += 1
      return refused.answer(body, turns)
    }
    const made = World.make({
      seed,
      model: OPUS,
      script: () => World.say(""),
      anthropic: { accounts, script, usageRefused: () => usage.refused },
      integrations: {
        anthropic: Object.entries(accounts).map(([name, account], index) => ({
          id: `cred_${name}`, label: `Anthropic ${index + 1}`, ...account, expires: LATER,
        })),
      },
    })
    const provider = made.provider()
    yield* made.load(Plugins.anthropicAuth(provider), { directory: WORK })
    yield* made.load(Plugins.pool(new Map(), Plugins.network(provider)), {
      directory: WORK, options: { sweepMinutes: 0, limitsFile: "/nonexistent/sim/limits.json" },
    })
    return { made, usage }
  })

const turn = (made: World.World, text = HELLO) =>
  Effect.gen(function* () {
    const session = yield* made.session(WORK, { model: OPUS })
    yield* made.prompt(session, text)
    yield* made.until(() => made.sessions.get(session)?.running === false, RUN_LIMIT_MS)
    return made.messages(session).map(line).join("\n")
  })

const holds = (made: World.World) => made.logs().map((entry) => entry.message).filter((entry) => entry.includes("pool: held"))

for (const refused of [USAGE, MESSAGES])
  seeded(`${refused.name} holds no login: plain Opus is served`, ({ seed, expect }) =>
    Effect.gen(function* () {
      const { made, usage } = yield* world(seed, refused)
      yield* turn(made, refused.first)
      // From here every usage read is refused.
      usage.refused = refused.usageRefused
      yield* made.advance(40 * 60_000)
      const next = yield* turn(made)
      // A refused read was really refused.
      if (refused === USAGE)
        expect(made.provider().received().filter((request) => request.path === "/api/oauth/usage" && request.status === 429).length).toBeGreaterThan(0)
      // A refused request was really refused, on more than one try.
      if (refused === MESSAGES)
        expect(made.provider().received().filter((request) => request.path === "/v1/messages" && request.status === 429).length).toBeGreaterThan(1)
      expect(next).not.toContain("all pool accounts are held")
      expect(next).toContain(SERVED)
      expect(decodePace(yield* made.rpc(POOL, "pace", { providerID: OPUS.providerID, model: OPUS.id, dispatch: true }))).toMatchObject({ ok: true })
      expect(holds(made).filter((entry) => entry.includes("every model"))).toEqual([])
    }),
  )

const STORE = "/scratch/hold-cause-store"
const slot = (label: string) => `${STORE}/.slots/anthropic/${encodeURIComponent(label)}`

seeded("a 429 to the refresh reads holds no login whose token serves: plain Opus is served", ({ seed, expect }) =>
  Effect.gen(function* () {
    const accounts = Provider.accounts(seed, ["first", "second", "third"])
    const made = World.make({
      seed,
      model: OPUS,
      script: () => World.say(""),
      anthropic: {
        accounts,
        // Every refresh is refused, with no end.
        token: () => ({ kind: "rate-limited" }),
        script: ({ body }) => answerWhen(!isTurn(body), { kind: "ok", text: "Greeting" }),
      },
    })
    const slots = MemorySlots.make()
    // Two logins' tokens are spent and must refresh; the third's serves.
    for (const [name, expires] of [["first", World.START - 1000], ["second", World.START - 1000], ["third", LATER]] as const)
      slots.put(slot(name), encodeRefresh({ type: "oauth", ...accounts[name], expires, metadata: { owner: "store" } }, { ...accounts[name], expires }))
    const stores = Plugins.stores(slots, made.provider())
    yield* made.load(Plugins.anthropicAuth(made.provider(), stores.registry), { directory: WORK })
    yield* made.load(Plugins.pool(new Map(), stores), {
      directory: WORK,
      options: { sweepMinutes: 0, limitsFile: "/nonexistent/sim/limits.json", sources: [{ kind: "store", dir: STORE, tokenURL: `${Provider.ORIGIN}/v1/oauth/token` }] },
    })
    const first = yield* turn(made)
    const next = yield* turn(made)
    expect(made.provider().received().filter((request) => request.path === "/v1/oauth/token" && request.status === 429).length).toBeGreaterThan(0)
    for (const transcript of [first, next]) {
      expect(transcript).not.toContain("all pool accounts are held")
      expect(transcript).toContain(SERVED)
    }
    // The login whose token serves is never held, and no hold log names any label.
    expect(holds(made).filter((entry) => entry.includes(logAccount("store:third")))).toEqual([])
    expect(holds(made).join("\n")).not.toContain("third")
  }),
)

seeded("a 429 on the account's own spent window still holds that login, and the line says why", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { made } = yield* world(seed, ACCOUNT)
    yield* turn(made)
    const lines = holds(made)
    expect(lines.some((entry) => entry.includes("every model"))).toBe(true)
    const cause = lines.find((entry) => entry.includes("a messages request of claude-opus-5-5 answered 429 (")) ?? ""
    expect(cause).toContain("scope account")
    expect(cause).toContain("(rate_limit_error)")
    expect(cause).not.toContain("usage limit")
    expect(cause).toContain("anthropic-ratelimit-unified-status")
    // Header names only, never a value.
    expect(cause).not.toMatch(/rejected|five_hour|\d{10}|allowed/u)
  }),
)
