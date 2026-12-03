// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A session the pool is about to move to another login compacts first when
// that is worth it, on the simulated host: two made-up Anthropic logins
// OpenCode holds, the Anthropic auth plugin, the pool and idle compaction as
// the real run configures them, against a scripted Anthropic. The script is
// the provider: it bills a request the conversation's size (211k tokens, or
// 20k) unless the request carries the compaction's summary, and reads the
// prefix from cache only on the login that last served it.
//
// After a first turn on the first login, a second turn's answer reports that
// login's five-hour window: at 95% the pace leaves it out of a subagent's new
// work (a move for the pace: the login still serves one request), spent (100%)
// it holds it for every session (a move for a limit). The third turn is the
// one the pool moves to the second login.
import { Effect, Schema } from "effect"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/pool/pool-move-compact.sim.test.ts")

const HOUR = 3_600_000
const WORK = "/scratch/move-compact"
const RUN_LIMIT_MS = 120_000
const POOL = "dotfiles-opencode.pool"
const SUMMARY = "SUMMARY-OF-THE-CONVERSATION"
/** In every prompt of the session under test, and in its summary: what tells its requests from another session's. */
const MARK = "MOVING-SESSION"
const MODEL = { providerID: "anthropic", id: "claude-opus-5-5" }
const OPUS = { input: 4, output: 20, cache: { read: 0.2, write: 5 } }
/** Opus 5.5's prices as the catalog lists them, flat or with a doubled tier above 200k. */
const FLAT: World.CatalogModel["cost"] = [OPUS]
const TIERED: World.CatalogModel["cost"] = [OPUS, { tier: { size: 200_000 }, input: 8, output: 30, cache: { read: 0.4, write: 10 } }]
/** The model's catalog entry: `cost`, a million-token window, an hour's cache. */
const catalog = (cost: World.CatalogModel["cost"]): World.CatalogModel => ({
  ...MODEL,
  modelID: MODEL.id,
  limit: { context: 1_000_000 },
  cost,
  settings: { cache: { ttl: "1h" } },
})

const text = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const isCompaction = (body: Provider.RequestInfo["body"]) => text(body).includes("summarize the conversation above")
const isTurn = (body: Provider.RequestInfo["body"]) => Array.isArray(body["tools"]) && body["tools"].length > 0

interface Billed {
  readonly account: string
  readonly kind: "turn" | "compaction"
  /** Every prompt token the provider billed: uncached input, cache reads and writes. */
  readonly prompt: number
  readonly read: number
  readonly summarized: boolean
}

interface Scenario {
  /** The conversation's size in tokens. */
  readonly size: number
  /** The first login's five-hour window after the second turn: 0.1 keeps it, 0.95 is the pace's hold line, 1 is spent. */
  readonly window: number
  /** A subagent's session (its work the pace holds at the line), else a root's (an orchestrator's priority). */
  readonly subagent: boolean
  readonly prices: World.CatalogModel["cost"]
  readonly failCompaction?: boolean
}

/** One scenario's world, to the third turn's rest: what the provider billed, the third turn's part, and the transcript. */
const run = (seed: number, scenario: Scenario) =>
  Effect.gen(function* () {
    const accounts = Provider.accounts(seed, ["first", "second"])
    const billed: Array<Billed> = []
    let window = 0.1
    /** The login whose cache holds the conversation's prefix. */
    let warmOn = ""
    /** The conversation's prompt: the summary's once it carries one. */
    const sizeOf = (summarized: boolean) => {
      if (summarized) return 12_000
      return scenario.size
    }
    /** The prefix reads back only on the login that cached it, and a summary is a new prefix. */
    const readOf = (account: string, summarized: boolean, size: number) => {
      if (account !== warmOn || summarized) return 0
      return size - 1_000
    }
    const script = ({ account, body }: Provider.RequestInfo): Provider.Answer => {
      // A title, or a request of another session (the root a subagent reports to), is no part of the conversation.
      if ((!isTurn(body) && !isCompaction(body)) || !text(body).includes(MARK)) return { kind: "ok", text: "Title" }
      const summarized = text(body).includes(SUMMARY)
      const size = sizeOf(summarized)
      const read = readOf(account, summarized, size)
      // The summary request writes none of the prompt it reads.
      if (isCompaction(body)) {
        billed.push({ account, kind: "compaction", prompt: size, read, summarized })
        return { kind: "ok", text: `${SUMMARY} ${MARK}`, usage: { input: size - read, read, write: 0 } }
      }
      billed.push({ account, kind: "turn", prompt: size, read, summarized })
      warmOn = account
      return { kind: "ok", text: `answered on ${account}`, usage: { input: 1_000, read, write: size - 1_000 - read } }
    }
    const windowOf = (account: string) => {
      if (account === "first") return window
      return 0.1
    }
    const world = World.make({
      seed,
      model: MODEL,
      models: [catalog(scenario.prices)],
      script: () => World.say(""),
      anthropic: {
        accounts,
        script,
        quota: (account) => ({
          fiveHour: { utilization: windowOf(account), resetAt: World.START + 3 * HOUR },
          sevenDay: { utilization: 0.2, resetAt: World.START + 72 * HOUR },
        }),
      },
      integrations: {
        anthropic: Object.entries(accounts).map(([name, account], index) => ({
          id: `cred_${name}`,
          label: `Anthropic ${index + 1}`,
          ...account,
          expires: World.START + 8 * HOUR,
        })),
      },
    })
    yield* world.load(Plugins.anthropicAuth(world.provider()), { directory: WORK })
    yield* world.load(Plugins.pool(), { directory: WORK, options: { sweepMinutes: 0, cacheLifeMs: HOUR, limitsFile: "/nonexistent/sim/limits.json" } })
    yield* world.load(Plugins.idleCompact, { directory: WORK })
    const root = yield* world.session(WORK, { title: "Root" })
    let session = root
    if (scenario.subagent) session = yield* world.session(WORK, { parentID: root, title: "Worker" })
    const idle = () => world.sessions.get(session)?.running === false
    yield* world.prompt(session, `${MARK} the first turn`)
    yield* world.until(idle, RUN_LIMIT_MS)
    // The second turn's answer reports the first login's window.
    window = scenario.window
    yield* world.prompt(session, `${MARK} the second turn`)
    yield* world.until(idle, RUN_LIMIT_MS)
    const before = billed.length
    if (scenario.failCompaction === true) yield* world.failNextCompaction(session)
    yield* world.advance(60_000)
    yield* world.prompt(session, `${MARK} the third turn`)
    yield* world.until(idle, RUN_LIMIT_MS)
    return { world, billed, third: billed.slice(before), session, transcript: world.messages(session) }
  })

const sequence = (billed: ReadonlyArray<Billed>) => billed.map((request) => [request.kind, request.account, request.summarized])
const compactions = (billed: ReadonlyArray<Billed>) => billed.filter((request) => request.kind === "compaction")
const decodeMove = Schema.decodeUnknownSync(Schema.Struct({ moving: Schema.Boolean }))

seeded("a 211k-token subagent the pace moves compacts first on the warm old login, and the moved turn carries the summary", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { third, transcript } = yield* run(seed, { size: 211_000, window: 0.95, subagent: true, prices: FLAT })
    // The compaction request went out first, on the first login, and read the conversation from its cache.
    expect(sequence(third)).toEqual([
      ["compaction", "first", false],
      ["turn", "second", true],
    ])
    expect(third[0]?.read).toBe(210_000)
    // The moved request carries the compacted context: far below 211k.
    expect(third[1]?.prompt).toBeLessThan(50_000)
    // The turn completed on the second login.
    expect(transcript.at(-1)).toMatchObject({ type: "assistant", text: "answered on second" })
    expect(transcript.filter((message) => message.type === "compaction")).toMatchObject([{ status: "completed", reason: "auto" }])
  }),
)

seeded("a 211k-token root whose login is spent compacts first on the new login when that pays (the catalog's tier above 200k)", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { third, transcript } = yield* run(seed, { size: 211_000, window: 1, subagent: false, prices: TIERED })
    // The first login is held: the summary request reads the conversation uncached on the second.
    expect(sequence(third)).toEqual([
      ["compaction", "second", false],
      ["turn", "second", true],
    ])
    expect(third[0]?.read).toBe(0)
    expect(third[1]?.prompt).toBeLessThan(50_000)
    expect(transcript.at(-1)).toMatchObject({ type: "assistant", text: "answered on second" })
  }),
)

seeded("a 211k-token root whose login is spent just moves where compacting uncached costs more (untiered Opus)", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { third } = yield* run(seed, { size: 211_000, window: 1, subagent: false, prices: FLAT })
    expect(sequence(third)).toEqual([["turn", "second", false]])
  }),
)

seeded("a 20k-token session the pool moves just moves: no compaction", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { third } = yield* run(seed, { size: 20_000, window: 0.95, subagent: true, prices: FLAT })
    expect(sequence(third)).toEqual([["turn", "second", false]])
  }),
)

seeded("a compaction that fails leaves the turn to go on the new login uncompacted, after one attempt", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { third, transcript } = yield* run(seed, { size: 211_000, window: 0.95, subagent: true, prices: FLAT, failCompaction: true })
    expect(sequence(third)).toEqual([
      ["compaction", "first", false],
      ["turn", "second", false],
    ])
    expect(third[1]?.prompt).toBe(211_000)
    expect(transcript.at(-1)).toMatchObject({ type: "assistant", text: "answered on second" })
  }),
)

seeded("no move: the session stays on its login and nothing compacts", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, billed, third, session } = yield* run(seed, { size: 211_000, window: 0.1, subagent: true, prices: FLAT })
    expect(compactions(billed)).toEqual([])
    expect(sequence(third)).toEqual([["turn", "first", false]])
    expect(decodeMove(yield* world.rpc(POOL, "move", { sessionID: session, providerID: "anthropic", model: MODEL.id }))).toEqual({ moving: false })
  }),
)
