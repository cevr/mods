// The world and the pane's reads the pool-resets simulations share (pool-resets.sim.test.ts and
// pool-resets-refill.sim.test.ts): the Claude logins OpenCode holds, the auth plugin and the pool sweeping every
// 6 s, against the world's Anthropic, and the pool's and the questions tray's answers as the pane reads them.
import { Array as Arr, Data, Effect, Option, Schema } from "effect"
import { type FakeAnswer } from "../../tests/fake-anthropic.ts"
import * as ChatGPT from "../../sim/chatgpt.ts"
import * as Plugins from "../../sim/plugins.ts"
import * as Provider from "../../sim/provider.ts"
import { line } from "../../sim/runtime.ts"
import * as World from "../../sim/world.ts"

export const SECOND = 1000
export const MINUTE = 60 * SECOND
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR
export const WORK = "/scratch/work"
export const SESSION = "ses_resets_root"
export const POOL = "dotfiles-opencode.pool"
/** How long the real run waited for a claim. */
export const CLAIM_LIMIT_MS = 60_000

/** The ChatGPT login OpenCode holds, its account `acct-1` on the world's ChatGPT backend. */
export const CHATGPT = "chatgpt"

/**
 * The world with the Claude logins `names` OpenCode holds (the first active), the auth plugin and the pool sweeping
 * every 6 s; with a ChatGPT backend, the ChatGPT login too, its pool paced on the backend's usage endpoint.
 */
export const serve = (seed: number, names: ReadonlyArray<string>, anthropic: Omit<Provider.Options, "seed" | "accounts">) =>
  Effect.gen(function* () {
    const accounts = Provider.accounts(seed, [...names, CHATGPT])
    const chatgpt = Option.fromNullishOr(anthropic.chatgpt)
    const world = World.make({
      seed,
      script: () => World.say(""),
      anthropic: { accounts, script: working, ...anthropic },
      integrations: {
        anthropic: names.map((name) => ({ id: `cred_${name}`, label: `Claude ${name}`, ...accounts[name], expires: World.START + 8 * HOUR })),
        openai: Option.match(chatgpt, {
          onNone: () => [],
          onSome: () => [
            {
              id: "cred_chatgpt",
              label: "ChatGPT",
              ...accounts[CHATGPT],
              expires: World.START + 8 * HOUR,
              methodID: "chatgpt-browser",
              metadata: { accountID: "acct-1" },
            },
          ],
        }),
      },
    })
    const paced = Option.match(chatgpt, {
      onNone: () => ({}),
      onSome: () => ({ paced: { openai: "openai" }, usageURL: ChatGPT.USAGE_URL }),
    })
    yield* world.load(Plugins.anthropicAuth(world.provider()), { directory: WORK })
    yield* world.load(Plugins.pool(new Map(), Plugins.network(world.provider())), {
      directory: WORK,
      options: { sweepMinutes: 0.1, limitsFile: "/nonexistent/sim/limits.json", ...paced },
    })
    yield* world.load(Plugins.questions, { directory: WORK })
    // The session that waits for a start, where the owner is asked.
    yield* world.session(WORK, { id: SESSION })
    const pool = (method: string, input: Schema.Json = {}) => world.rpc(POOL, method, input)
    const questions = (method: string, input: Schema.Json) => world.rpc(QUESTIONS, method, input)
    const open = questions("open", { sessionIDs: [SESSION] }).pipe(
      Effect.map((answer) => Schema.decodeUnknownOption(Open)(answer).pipe(Option.match({ onNone: () => [], onSome: (decoded) => decoded.questions }))),
    )
    const pace = pool("pace", { providerID: "anthropic", sessionID: SESSION })
    /**
     * The pane paces a start each second of the world's clock and reads the tray, until `done` holds of it: the
     * tray then. Fails past `limit` ms, saying what `label` waited for.
     */
    const until = (done: (rows: ReadonlyArray<OpenQuestion>) => boolean, label: string, limit = CLAIM_LIMIT_MS, paced = true) =>
      Effect.gen(function* () {
        const from = world.now()
        for (;;) {
          if (paced) yield* pace
          const rows = yield* open
          if (done(rows)) return rows
          if (world.now() - from >= limit) return yield* Effect.fail(new Waited({ message: `${label}: still ${line(rows)} after ${limit} ms` }))
          yield* world.advance(SECOND)
        }
      })
    /**
     * `count` agents put to work in sessions of their own: each runs a long command (`working`), busy until it ends,
     * with no start recorded. Fails when one is not busy once prompted.
     */
    const work = (count: number) =>
      Effect.gen(function* () {
        const ids: Array<string> = []
        for (let agent = 0; agent < count; agent++) {
          const id = yield* world.session(WORK, { id: `ses_agent_${agent}` })
          yield* world.prompt(id, "work")
          ids.push(id)
        }
        yield* world.advance(SECOND)
        const idle = ids.filter((id) => world.sessions.get(id)?.running !== true)
        if (idle.length > 0) return yield* Effect.fail(new Waited({ message: `not busy once prompted: ${idle.join(", ")} ${line(idle.map((id) => world.messages(id)))}` }))
        return ids
      })
    return { world, accounts, pool, questions, open, pace, until, work }
  })

/** How long an agent's command runs: the sessions it runs in stay busy for hours. */
export const WORK_COMMAND = "sleep 10800"

/** The shell tool's name as a request offers it: as is, or as the auth plugin encodes it (`mcp_T` and its base64). */
export const SHELL_NAMES = ["shell", `mcp_T${Buffer.from("shell").toString("base64").replace(/=+$/, "")}`]

export const ToolNames = Schema.Array(Schema.Struct({ name: Schema.String }))

/** The model's answers: a request offering the shell, with no tool result yet, runs WORK_COMMAND; any other is answered in text. */
export const working = (request: Provider.RequestInfo): FakeAnswer => {
  const answered = line(request.body["messages"] ?? []).includes('"tool_result"')
  const names = Option.getOrElse(Schema.decodeUnknownOption(ToolNames)(request.body["tools"] ?? []), () => [])
  return Option.match(
    Option.filter(Arr.findFirst(names, (tool) => SHELL_NAMES.includes(tool.name)), () => !answered),
    {
      onNone: (): FakeAnswer => ({ kind: "ok" }),
      onSome: (shell): FakeAnswer => ({ kind: "ok", tool: { name: shell.name, input: { command: WORK_COMMAND } } }),
    },
  )
}

export const QUESTIONS = "dotfiles-opencode.questions"

export const OpenQuestion = Schema.Struct({ id: Schema.String, sessionID: Schema.String, question: Schema.String, header: Schema.optional(Schema.String) })
export type OpenQuestion = typeof OpenQuestion.Type
export const Open = Schema.Struct({ questions: Schema.Array(OpenQuestion) })

/** The pace method's answer, as far as the pane reads it. */
export const Paced = Schema.Struct({ ok: Schema.optional(Schema.Boolean) })

/** What the tray, the provider or the pool did not come to within the wait. */
export class Waited extends Data.TaggedError("Waited")<{ readonly message: string }> {}

/** The row with `header` in the tray. */
export const row = (rows: ReadonlyArray<OpenQuestion>, header: string) =>
  Effect.fromOption(Option.fromNullishOr(rows.find((each) => each.header === header))).pipe(
    Effect.mapError(() => new Waited({ message: `no row ${header} in ${line(rows)}` })),
  )

export const Window = Schema.Struct({ name: Schema.String, utilization: Schema.Number })

/** The pool's `resets` answer, as the pane reads it. */
export const Resets = Schema.Struct({
  resets: Schema.Array(
    Schema.Struct({ label: Schema.String, stage: Schema.String, why: Schema.String, kind: Schema.optional(Schema.String), message: Schema.optional(Schema.String) }),
  ),
  claims: Schema.Array(
    Schema.Struct({ provider: Schema.String, label: Schema.String, outcome: Schema.String, weekly: Schema.String, after: Schema.optional(Schema.Array(Window)) }),
  ),
})

/** The pool's resets, read. */
export const resetsOf = (answer: Schema.Json) => Schema.decodeUnknownEffect(Resets)(answer)

/** A grant's resets left: one until it is claimed. */
export const leftOf = (claimed: ReadonlySet<string>, id: string) => Number(!claimed.has(id))

