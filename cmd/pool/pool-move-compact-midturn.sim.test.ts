// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A session the pool moves to another login inside a turn compacts first when
// that is worth it, on the simulated host with the fork's runner Steps
// (`sendRefusal`): idle compaction's `experimental.model.resolve` hook sets
// `compact` on the Step, and the host compacts before the Step's request and
// routes it again (the fork's runner/llm.ts, b40b19ce). Two made-up Anthropic
// logins, the Anthropic auth plugin, the pool and idle compaction, against a
// scripted Anthropic that bills the conversation's size (211k or 20k tokens)
// unless the request carries the summary, and reads the prefix from cache only
// on the login that last served it. A turn is two steps: a shell call, then the
// answer. Between them the first login's five-hour window reaches the pace's
// hold line (a subagent's work moves while the login still serves one
// request), or the second step's request is refused with a plan-limit 429 (the
// login is held: the summary is read uncached on the new one, which pays at
// 211k only on the catalog's tier above 200k).
import { Array as Arr, Effect, Option, Schema } from "effect"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/pool/pool-move-compact-midturn.sim.test.ts")

const HOUR = 3_600_000
const WORK = "/scratch/move-compact-midturn"
const RUN_LIMIT_MS = 120_000
const SUMMARY = "SUMMARY-OF-THE-CONVERSATION"
/** In every prompt of the session under test, and in its summary: what tells its requests from another session's. */
const MARK = "MOVING-SESSION"
const TOOL_OUTPUT = "tool-output-of-the-step"
const MODEL = { providerID: "anthropic", id: "claude-opus-5-5" }
const OPUS = { input: 4, output: 20, cache: { read: 0.2, write: 5 } }
const FLAT: World.CatalogModel["cost"] = [OPUS]
const TIERED: World.CatalogModel["cost"] = [OPUS, { tier: { size: 200_000 }, input: 8, output: 30, cache: { read: 0.4, write: 10 } }]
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
/** The shell tool's name as a request offers it: as is, or as the auth plugin encodes it (`mcp_T` and its base64). */
const SHELL_NAMES = ["shell", `mcp_T${Buffer.from("shell").toString("base64").replace(/=+$/, "")}`]
const ToolNames = Schema.Array(Schema.Struct({ name: Schema.String }))

interface Billed {
  readonly account: string
  readonly kind: "turn" | "compaction" | "refused"
  /** Every prompt token the provider billed: uncached input, cache reads and writes. */
  readonly prompt: number
  readonly read: number
  readonly summarized: boolean
}

interface Scenario {
  readonly size: number
  /** Between the turn's two steps: the first login at the pace's hold line, a 429 on it, or nothing. */
  readonly between: "pace" | "429" | "none"
  readonly prices: World.CatalogModel["cost"]
  readonly failCompaction?: boolean
  /** The first login at the hold line before the turn starts: the wake moves it (and compacts), not the step. */
  readonly beforeTurn?: boolean
}

/** One scenario's world to the end of the turn under test: what the provider billed in it, and the transcript. */
const run = (seed: number, scenario: Scenario) =>
  Effect.gen(function* () {
    const accounts = Provider.accounts(seed, ["first", "second"])
    const billed: Array<Billed> = []
    let window = 0.1
    let warmOn = ""
    /** The next turn request answers with a shell call (a turn's first step). */
    let callTool = true
    let refuse = false
    const sizeOf = (summarized: boolean) => {
      if (summarized) return 12_000
      return scenario.size
    }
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
      if (isCompaction(body)) {
        billed.push({ account, kind: "compaction", prompt: size, read, summarized })
        return { kind: "ok", text: `${SUMMARY} ${MARK}`, usage: { input: size - read, read, write: 0 } }
      }
      if (refuse && account === "first") {
        refuse = false
        billed.push({ account, kind: "refused", prompt: size, read, summarized })
        return { kind: "usage-429", claim: "five_hour", resetAt: World.START + 3 * HOUR }
      }
      billed.push({ account, kind: "turn", prompt: size, read, summarized })
      warmOn = account
      const usage = { input: 1_000, read, write: size - 1_000 - read }
      if (!callTool) return { kind: "ok", text: `answered on ${account}`, usage }
      callTool = false
      // The first step's answer: the pace or the refusal comes before the second step.
      if (scenario.between === "pace") window = 0.95
      if (scenario.between === "429") refuse = true
      const names = Option.getOrElse(Schema.decodeUnknownOption(ToolNames)(body["tools"]), () => [])
      const shell = Arr.findFirst(names, (tool) => SHELL_NAMES.includes(tool.name))
      return Option.match(shell, {
        onNone: (): Provider.Answer => ({ kind: "ok", text: "no shell offered", usage }),
        onSome: (tool): Provider.Answer => ({ kind: "ok", tool: { name: tool.name, input: { command: `echo ${TOOL_OUTPUT}` } }, usage }),
      })
    }
    const windowOf = (account: string) => {
      if (account === "first") return window
      return 0.1
    }
    const world = World.make({
      seed,
      sendRefusal: true,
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
    // A subagent's session: its work the pace holds at the line.
    const session = yield* world.session(WORK, { parentID: root, title: "Worker" })
    const idle = () => world.sessions.get(session)?.running === false
    // A first turn caches the conversation on the first login.
    callTool = false
    yield* world.prompt(session, `${MARK} the first turn`)
    yield* world.until(idle, RUN_LIMIT_MS)
    if (scenario.beforeTurn === true) {
      // The next answer on the first login reports its window at the hold line: the wake moves the turn after.
      window = 0.95
      yield* world.prompt(session, `${MARK} read the window`)
      yield* world.until(idle, RUN_LIMIT_MS)
    }
    const before = billed.length
    if (scenario.failCompaction === true) yield* world.failNextCompaction(session)
    yield* world.advance(60_000)
    callTool = true
    yield* world.prompt(session, `${MARK} the turn under test`)
    yield* world.until(idle, RUN_LIMIT_MS)
    return { billed: billed.slice(before), transcript: world.messages(session) }
  })

const sequence = (billed: ReadonlyArray<Billed>) => billed.map((request) => [request.kind, request.account, request.summarized])

/** The turn's shell call ran and its output stayed in the transcript; the turn ended on the answer. */
const completed = (transcript: ReadonlyArray<World.Message>, account: string) => ({
  tool: transcript.filter((message) => message.type === "tool" && message.output.includes(TOOL_OUTPUT)).length,
  last: transcript.at(-1),
  account,
})

seeded("inside a turn, a 211k-token session the pace moves compacts first on the warm login, and the next step goes small to the new one", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { billed, transcript } = yield* run(seed, { size: 211_000, between: "pace", prices: FLAT })
    expect(sequence(billed)).toEqual([
      ["turn", "first", false],
      ["compaction", "first", false],
      ["turn", "second", true],
    ])
    // The summary read the conversation from the first login's cache; the moved step is small.
    expect(billed[1]?.read).toBe(210_000)
    expect(billed[2]?.prompt).toBeLessThan(50_000)
    expect(completed(transcript, "second")).toMatchObject({ tool: 1, last: { type: "assistant", text: "answered on second" } })
    expect(transcript.filter((message) => message.type === "compaction")).toMatchObject([{ status: "completed", reason: "auto" }])
  }),
)

seeded("inside a turn, a 429 holds the login: a 211k-token session compacts first on the new login where that pays (tiered)", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { billed, transcript } = yield* run(seed, { size: 211_000, between: "429", prices: TIERED })
    expect(sequence(billed)).toEqual([
      ["turn", "first", false],
      ["refused", "first", false],
      ["compaction", "second", false],
      ["turn", "second", true],
    ])
    expect(billed[2]?.read).toBe(0)
    expect(billed[3]?.prompt).toBeLessThan(50_000)
    expect(completed(transcript, "second")).toMatchObject({ tool: 1, last: { type: "assistant", text: "answered on second" } })
  }),
)

seeded("inside a turn, a 20k-token session just moves", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { billed, transcript } = yield* run(seed, { size: 20_000, between: "pace", prices: FLAT })
    expect(sequence(billed)).toEqual([
      ["turn", "first", false],
      ["turn", "second", false],
    ])
    expect(completed(transcript, "second")).toMatchObject({ tool: 1, last: { type: "assistant", text: "answered on second" } })
  }),
)

seeded("a compaction asked for inside a turn that fails leaves the step to go uncompacted, once", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { billed, transcript } = yield* run(seed, { size: 211_000, between: "pace", prices: FLAT, failCompaction: true })
    expect(sequence(billed)).toEqual([
      ["turn", "first", false],
      ["compaction", "first", false],
      ["turn", "second", false],
    ])
    expect(billed[2]?.prompt).toBe(211_000)
    expect(completed(transcript, "second")).toMatchObject({ tool: 1, last: { type: "assistant", text: "answered on second" } })
  }),
)

seeded("no move inside a turn: no compaction, both steps on the first login", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { billed, transcript } = yield* run(seed, { size: 211_000, between: "none", prices: FLAT })
    expect(sequence(billed)).toEqual([
      ["turn", "first", false],
      ["turn", "first", false],
    ])
    expect(completed(transcript, "first")).toMatchObject({ tool: 1, last: { type: "assistant", text: "answered on first" } })
  }),
)

seeded("a move the wake compacted for at the turn's start compacts nothing again inside the turn", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { billed, transcript } = yield* run(seed, { size: 211_000, between: "none", prices: FLAT, beforeTurn: true })
    expect(sequence(billed)).toEqual([
      ["compaction", "first", false],
      ["turn", "second", true],
      ["turn", "second", true],
    ])
    expect(completed(transcript, "second")).toMatchObject({ tool: 1, last: { type: "assistant", text: "answered on second" } })
  }),
)
