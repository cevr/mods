// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A compaction idle compaction decided to run on the old login before a move, on its warm cache (`summaryOn=old`),
// whose summary request that login then refuses for the model (fleet host, 2026-12-04: a 429 of the model's scope held
// the old login for 14 hours half a second after the decision). The host sends a failed summary again under the
// session's retry policy (the fork's compaction.ts `deliver`), its `retry` hook deciding; idle compaction decides
// the summary again on the pool's quote then, which no longer offers the held login: read uncached on the new login it
// goes there at once where that still pays, and is given up where it costs more, the turn moving uncompacted. Never a
// wait on the hold, and one line says which. Two made-up Anthropic logins the host holds, the auth plugin, the pool
// and idle compaction in the real load order, against a scripted Anthropic whose first login refuses the summary
// request with a 429 of the model's scope that names 14 hours.
import { Effect, Schema } from "effect"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { line } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/pool/pool-move-compact-refused.sim.test.ts")

const HOUR = 3_600_000
const WORK = "/scratch/move-compact-refused"
/** How long the third turn may take: far less than the hold, so a turn that waits on it never reaches its rest. */
const RUN_LIMIT_MS = 120_000
const HOLD_S = 14 * 3600
const SUMMARY = "SUMMARY-OF-THE-CONVERSATION"
const MARK = "MOVING-SESSION"
const SIZE = 211_000
const MODEL = { providerID: "anthropic", id: "claude-opus-5-5" }
const OPUS = { input: 4, output: 20, cache: { read: 0.2, write: 5 } }
/** Opus 5.5's prices as the catalog lists them, flat or with a doubled tier above 200k. */
const FLAT: World.CatalogModel["cost"] = [OPUS]
const TIERED: World.CatalogModel["cost"] = [OPUS, { tier: { size: 200_000 }, input: 8, output: 30, cache: { read: 0.4, write: 10 } }]
const catalog = (cost: World.CatalogModel["cost"]): World.CatalogModel => ({
  ...MODEL, modelID: MODEL.id, limit: { context: 1_000_000 }, cost, settings: { cache: { ttl: "1h" } },
})

const text = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const isCompaction = (body: Provider.RequestInfo["body"]) => text(body).includes("summarize the conversation above")
const isTurn = (body: Provider.RequestInfo["body"]) => Array.isArray(body["tools"]) && body["tools"].length > 0

interface Sent {
  readonly account: string
  readonly kind: "turn" | "compaction"
  readonly summarized: boolean
  readonly refused: boolean
}

const sequence = (sent: ReadonlyArray<Sent>) => sent.map((request) => [request.kind, request.account, request.summarized])

/**
 * A 211k-token subagent the pace moves, compacting first on the warm first login, whose summary request that login
 * refuses for the model: the third turn's requests, whether the session reached its rest, how long it took, the
 * transcript and the log.
 */
const run = (seed: number, prices: World.CatalogModel["cost"]) =>
  Effect.gen(function* () {
    const accounts = Provider.accounts(seed, ["first", "second"])
    const sent: Array<Sent> = []
    let window = 0.1
    let warmOn = ""
    /** The conversation's prompt: the summary's once it carries one. */
    const sizeOf = (summarized: boolean) => {
      if (summarized) return 12_000
      return SIZE
    }
    /** The prefix reads back only on the login that cached it, and a summary is a new prefix. */
    const readOf = (account: string, summarized: boolean, size: number) => {
      if (account !== warmOn || summarized) return 0
      return size - 1_000
    }
    const windowOf = (account: string) => {
      if (account === "first") return window
      return 0.1
    }
    const script = ({ account, body }: Provider.RequestInfo): Provider.Answer => {
      if ((!isTurn(body) && !isCompaction(body)) || !text(body).includes(MARK)) return { kind: "ok", text: "Title" }
      const summarized = text(body).includes(SUMMARY)
      const size = sizeOf(summarized)
      const read = readOf(account, summarized, size)
      if (isCompaction(body)) {
        // The old login refuses the model from now on: a 429 of the model's scope that names 14 hours.
        const refused = account === "first"
        sent.push({ account, kind: "compaction", summarized, refused })
        if (refused) return { kind: "transient-429", retryAfterSeconds: HOLD_S }
        return { kind: "ok", text: `${SUMMARY} ${MARK}`, usage: { input: size - read, read, write: 0 } }
      }
      sent.push({ account, kind: "turn", summarized, refused: false })
      warmOn = account
      return { kind: "ok", text: `answered on ${account}`, usage: { input: 1_000, read, write: size - 1_000 - read } }
    }
    const world = World.make({
      seed,
      model: MODEL,
      models: [catalog(prices)],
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
          id: `cred_${name}`, label: `Anthropic ${index + 1}`, ...account, expires: World.START + 48 * HOUR,
        })),
      },
    })
    yield* world.load(Plugins.anthropicAuth(world.provider()), { directory: WORK })
    yield* world.load(Plugins.pool(), { directory: WORK, options: { sweepMinutes: 0, cacheLifeMs: HOUR, limitsFile: "/nonexistent/sim/limits.json" } })
    yield* world.load(Plugins.idleCompact, { directory: WORK })
    const root = yield* world.session(WORK, { title: "Root" })
    const session = yield* world.session(WORK, { parentID: root, title: "Worker" })
    const idle = () => world.sessions.get(session)?.running === false
    yield* world.prompt(session, `${MARK} the first turn`)
    yield* world.until(idle, RUN_LIMIT_MS)
    // The second turn's answer puts the first login at the pace's hold line: the third turn moves, compacting first.
    window = 0.95
    yield* world.prompt(session, `${MARK} the second turn`)
    yield* world.until(idle, RUN_LIMIT_MS)
    const before = sent.length
    yield* world.advance(60_000)
    const start = world.now()
    yield* world.prompt(session, `${MARK} the third turn`)
    yield* world.until(idle, RUN_LIMIT_MS).pipe(Effect.ignore)
    return { third: sent.slice(before), rested: idle(), tookMs: world.now() - start, transcript: world.messages(session), logs: world.logs().map(line) }
  })

/** The one line idle compaction says what became of the refused summary with. */
const refusedLines = (logs: ReadonlyArray<string>) => logs.filter((entry) => entry.includes("idle-compact: the summary before a move"))

seeded("a refused summary that would cost more read uncached on the new login is given up: the turn moves at once, uncompacted", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { third, rested, tookMs, transcript, logs } = yield* run(seed, FLAT)
    expect(sequence(third)).toEqual([
      ["compaction", "first", false],
      ["turn", "second", false],
    ])
    // Never a wait on the hold: the turn reached its rest within the run's limit.
    expect(rested).toBe(true)
    expect(tookMs).toBeLessThan(RUN_LIMIT_MS)
    expect(transcript.at(-1)).toMatchObject({ type: "assistant", text: "answered on second" })
    // One line says it was given up, on a quote that no longer offers the held login: the summary would go uncached.
    const said = refusedLines(logs)
    expect(said).toHaveLength(1)
    expect(said[0]).toContain("given up")
    expect(said[0]).toContain('"summaryOn":"new"')
    expect(said[0]).toContain('"reason":"costs-more"')
  }),
)

seeded("a refused summary that still pays read uncached on the new login goes there at once, and the moved turn carries it", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { third, rested, tookMs, transcript, logs } = yield* run(seed, TIERED)
    expect(sequence(third)).toEqual([
      ["compaction", "first", false],
      ["compaction", "second", false],
      ["turn", "second", true],
    ])
    expect(rested).toBe(true)
    expect(tookMs).toBeLessThan(RUN_LIMIT_MS)
    expect(transcript.at(-1)).toMatchObject({ type: "assistant", text: "answered on second" })
    const said = refusedLines(logs)
    expect(said).toHaveLength(1)
    expect(said[0]).toContain("goes again at once on the new login")
    expect(said[0]).toContain('"summaryOn":"new"')
  }),
)
