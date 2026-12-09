// The setup pool-move-compact.sim.test.ts and pool-move-compact-edges.sim.test.ts share, split so each file keeps its CPU budget.
import { Effect, Match, Option, Schema } from "effect"
import { CHECKPOINT_WAY, handlers, wayFor } from "../../mods/orchestrate/checkpoint-way.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import * as World from "../../sim/world.ts"

export const HOUR = 3_600_000
export const WORK = "/scratch/move-compact"
export const RUN_LIMIT_MS = 120_000
export const SUMMARY = "SUMMARY-OF-THE-CONVERSATION"
/** In every prompt of the session under test, and in its summary: what tells its requests from another session's. */
export const MARK = "MOVING-SESSION"
export const MODEL = { providerID: "anthropic", id: "claude-opus-5-5" }
export const OPUS = { input: 4, output: 20, cache: { read: 0.2, write: 5 } }
/** Opus 5.5's prices as the catalog lists them, flat or with a doubled tier above 200k. */
export const FLAT: World.CatalogModel["cost"] = [OPUS]
/** The model's catalog entry: `cost`, a million-token window, an hour's cache. */
export const catalog = (cost: World.CatalogModel["cost"]): World.CatalogModel => ({
  ...MODEL,
  modelID: MODEL.id,
  limit: { context: 1_000_000 },
  cost,
  settings: { cache: { ttl: "1h" } },
})

export const text = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
export const isCompaction = (body: Provider.RequestInfo["body"]) => text(body).includes("summarize the conversation above")
export const isTurn = (body: Provider.RequestInfo["body"]) => Array.isArray(body["tools"]) && body["tools"].length > 0

/** The agent the session under test runs under: the world's default. */
export const AGENT = "build"

/**
 * Orchestrate's checkpoint, as far as a move's compaction reads it: the real rpc and the real decision (`wayFor`) over a
 * `checkpoint` option naming the session's agent derived, and a compaction hook that, for a derived agent, supplies the
 * checkpoint itself (`SUMMARY`, as orchestrate's hook supplies the view of the log), so the host makes no model request.
 */
export const derivedCheckpoint = {
  id: "sim.derived-checkpoint",
  effect: (ctx: Parameters<typeof Plugins.idleCompact.effect>[0]) =>
    Effect.gen(function* () {
      const option = Option.some({ [AGENT]: "derived" as const })
      yield* ctx.rpc.register(CHECKPOINT_WAY, handlers(option)).pipe(Effect.orDie)
      yield* ctx.session.hook("compaction", (event) =>
        Match.value(wayFor(option)(event.agent)).pipe(
          Match.when("derived", () => Effect.sync(() => void (event.result = { summary: `${SUMMARY} ${MARK}`, metadata: { checkpoint: "derived" } }))),
          Match.orElse(() => Effect.void),
        ),
      )
    }),
}

export interface Billed {
  readonly account: string
  readonly kind: "turn" | "compaction"
  /** Every prompt token the provider billed: uncached input, cache reads and writes. */
  readonly prompt: number
  readonly read: number
  readonly summarized: boolean
}

export interface Scenario {
  /** The conversation's size in tokens. */
  readonly size: number
  /** The first login's five-hour window after the second turn: 0.1 keeps it, 0.95 is the pace's hold line, 1 is spent. */
  readonly window: number
  /** A subagent's session (its work the pace holds at the line), else a root's (an orchestrator's priority). */
  readonly subagent: boolean
  readonly prices: World.CatalogModel["cost"]
  readonly failCompaction?: boolean
  /** The session's checkpoint is the view of its log (orchestrate's `checkpoint` option names its agent derived); absent, no orchestrate plugin answers, as before. */
  readonly checkpoint?: "derived"
}

/** One scenario's world, to the third turn's rest: what the provider billed, the third turn's part, and the transcript. */
export const run = (seed: number, scenario: Scenario) =>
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
    if (scenario.checkpoint === "derived") yield* world.load(derivedCheckpoint, { directory: WORK })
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

export const sequence = (billed: ReadonlyArray<Billed>) => billed.map((request) => [request.kind, request.account, request.summarized])
