// The setup pool-move-compact-midturn.sim.test.ts and pool-move-compact-midturn-edges.sim.test.ts share, split so each file keeps its CPU budget.
import { Array as Arr, Effect, Option, Schema } from "effect"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import * as World from "../../sim/world.ts"
import { derivedCheckpoint } from "./pool-move-compact.fixture.ts"

export const HOUR = 3_600_000
export const WORK = "/scratch/move-compact-midturn"
export const RUN_LIMIT_MS = 120_000
export const SUMMARY = "SUMMARY-OF-THE-CONVERSATION"
/** In every prompt of the session under test, and in its summary: what tells its requests from another session's. */
export const MARK = "MOVING-SESSION"
export const TOOL_OUTPUT = "tool-output-of-the-step"
export const MODEL = { providerID: "anthropic", id: "claude-opus-5-5" }
export const OPUS = { input: 4, output: 20, cache: { read: 0.2, write: 5 } }
export const FLAT: World.CatalogModel["cost"] = [OPUS]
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
/** The shell tool's name as a request offers it: as is, or as the auth plugin encodes it (`mcp_T` and its base64). */
export const SHELL_NAMES = ["shell", `mcp_T${Buffer.from("shell").toString("base64").replace(/=+$/, "")}`]
export const ToolNames = Schema.Array(Schema.Struct({ name: Schema.String }))

export interface Billed {
  readonly account: string
  readonly kind: "turn" | "compaction" | "refused"
  /** Every prompt token the provider billed: uncached input, cache reads and writes. */
  readonly prompt: number
  readonly read: number
  readonly summarized: boolean
}

export interface Scenario {
  readonly size: number
  /** Between the turn's two steps: the first login at the pace's hold line, a 429 on it, or nothing. */
  readonly between: "pace" | "429" | "none"
  readonly prices: World.CatalogModel["cost"]
  readonly failCompaction?: boolean
  /** The first login at the hold line before the turn starts: the wake moves it (and compacts), not the step. */
  readonly beforeTurn?: boolean
  /** The session's checkpoint is the view of its log (orchestrate's `checkpoint` option names its agent derived); absent, no orchestrate plugin answers, as before. */
  readonly checkpoint?: "derived"
}

/** One scenario's world to the end of the turn under test: what the provider billed in it, and the transcript. */
export const run = (seed: number, scenario: Scenario) =>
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
    if (scenario.checkpoint === "derived") yield* world.load(derivedCheckpoint, { directory: WORK })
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

export const sequence = (billed: ReadonlyArray<Billed>) => billed.map((request) => [request.kind, request.account, request.summarized])

/** The turn's shell call ran and its output stayed in the transcript; the turn ended on the answer. */
export const completed = (transcript: ReadonlyArray<World.Message>, account: string) => ({
  tool: transcript.filter((message) => message.type === "tool" && message.output.includes(TOOL_OUTPUT)).length,
  last: transcript.at(-1),
  account,
})
