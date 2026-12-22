// The kernel's description over a session's life (kernel-description-is-current-and-short-for-roles), on the stand-in
// host: over generated joins and leaves, requests and compactions,
//
// - between two compactions every request offers the same bytes, the compaction's own request and a failed one's too;
// - the first request after a compaction offers what a new session would get, and tells no earlier change again;
// - a role's description is at most ROLE_CHARS long and names no tool the shipped agents.json denies the role.
import { Array as Arr, Boolean as Bool, Effect, Option, Random } from "effect"
import { catalog } from "@dotfiles/opencode-kernel/catalog.fixture"
import type { Json } from "@dotfiles/opencode-kernel/frame"
import { actionDenied, type Reached } from "@dotfiles/opencode-kernel/tools"
import { simulationBudget } from "../../sim/budget.ts"
import { simulationRunner } from "../../sim/seed.ts"
import shipped from "../../mods/orchestrate/agents.json"
import { start } from "./host.fixture.ts"

const { seeded } = simulationRunner("cmd/kernel/description-refresh.sim.test.ts", { budget: simulationBudget(10_000) })

const ROLE_CHARS = 5_000
const ROLES = ["implementor", "verifier", "worker"] as const
const AGENTS = ["build", ...ROLES] as const
type Agent = (typeof AGENTS)[number]

const text = { type: "string" }
const struct = (properties: Readonly<Record<string, Json>>, required: Array<string> = Object.keys(properties)) => ({ type: "object", properties, required })

/** The tools a role is offered on a real host, with their real inputs; the first sentence is what the catalog shows. */
const ROLE_TOOLS: ReadonlyArray<Reached> = [
  { name: "answer_subagent", description: "Answer a question a subagent of your tree put to you (ask_orchestrator), at any depth (its letter says where it stands), by the ref its letter gives (<session id>:<question id>).", input: struct({ answers: { type: "array", items: struct({ id: text, text }) } }) },
  { name: "ask_orchestrator", description: "Ask your orchestrator (the root session of your tree, the one the owner talks to, however deep you are) a question and wait for its answer.", input: struct({ questions: { type: "array", items: struct({ question: text, header: text, assume: text }, ["question", "assume"]) }, withdraw: { type: "array", items: text } }, []) },
  { name: "ask_user_async", description: "Ask the user a question without blocking: the turn goes on, and the answer arrives as a message.", input: struct({ questions: { type: "array", items: struct({ question: text, header: text, assume: text }, ["question", "assume"]) } }) },
  { name: "edit", description: "Edit the contents of a file by finding and replacing exact text.", input: struct({ path: text, oldString: text, newString: text, replaceAll: { type: "boolean" } }, ["path", "oldString", "newString"]) },
  { name: "principles", description: "The owner's principles, one skill each (`principle-<name>`), read from the skill files at each call.", input: struct({ action: { enum: ["list", "search", "get"] }, query: text, name: text }, ["action"]) },
  { name: "read", description: "Read the contents of a file or directory.", input: struct({ path: text, offset: { type: "integer" }, limit: { type: "integer" } }, ["path"]) },
  { name: "sessions_read", description: "Read a session's transcript.", input: struct({ sessionID: text }) },
  { name: "sessions_search", description: "Search the sessions.", input: struct({ query: text }) },
  { name: "shell", description: "Execute a shell command and return its handle.", input: struct({ command: text }) },
  { name: "skill", description: "Load a specialized skill's instructions and resources into the current conversation when the task at hand matches its description.", input: struct({ id: text }) },
  { name: "webfetch", description: "Fetch a page.", input: struct({ url: text }) },
  { name: "websearch", description: "Search the web using the user's selected search integration.", input: struct({ query: text }) },
  { name: "write", description: "Writes a file to the local filesystem, overwriting if one exists.", input: struct({ path: text, content: text }) },
]
/** Every tool of the host: the role's, then the rest of the real catalog, whose names a role is denied. */
const POOL: ReadonlyArray<Reached> = [
  ...ROLE_TOOLS,
  ...catalog.flatMap((tool): ReadonlyArray<Reached> => Arr.filter([{ name: tool.id, description: tool.description, input: struct({ target: text }) }], () => !ROLE_TOOLS.some((mine) => mine.name === tool.id))),
]
/** The permission that gates a tool, where it is not the tool's name. */
const GATES = new Map([["write", "edit"], ["patch", "edit"]])

const denied = (agent: Agent, tool: string) => agent !== "build" && actionDenied(GATES.get(tool) ?? tool, shipped.agents[agent].permissions)
/** The names `words` uses as a tool: `tools.<name>`, and one in a folded line's braces. */
const named = (words: string) => [
  ...[...words.matchAll(/\btools\.([a-z_]+)/g)].map((match) => match[1] ?? ""),
  ...[...words.matchAll(/\btools\.\{([^}]*)\}/g)].flatMap((match) => (match[1] ?? "").split(", ")),
]
/** What of `words` a role may not read: a denied tool as one it calls or by its plain name, and starting subagents. */
const foreign = (agent: Agent, words: string) => {
  const called = new Set(named(words))
  return [
    ...POOL.flatMap(({ name }) => Arr.filter([name], () => denied(agent, name) && (called.has(name) || (name.includes("_") && words.includes(name))))),
    ...Arr.filter(["start subagents"], (phrase) => words.includes(phrase)),
  ]
}

interface Life {
  readonly agent: Agent
  readonly id: string
  /** The bytes offered since the last compaction, once a request has offered some. */
  frozen: Option.Option<string>
  /** The tools that joined or left since then. */
  changed: Set<string>
}

seeded("a description holds between compactions, is a new session's after one, and is short for a role", ({ seed, expect }) =>
  Effect.gen(function* () {
    // Both engines' words: the shipped hosts run psychoscript, whose are longer.
    const host = yield* start({ engine: Bool.match(seed % 2 === 0, { onTrue: () => "psychoscript", onFalse: () => "bun" }) })
    const live = new Set(POOL.map((tool) => tool.name))
    const lives = AGENTS.map((agent): Life => ({ agent, id: `ses_${agent}`, frozen: Option.none(), changed: new Set() }))
    const toolsOf = (agent: Agent) => POOL.filter((tool) => live.has(tool.name) && !denied(agent, tool.name))
    let fresh = 0
    let refreshed = 0

    const ask = (life: Life, hook: "context" | "compaction") =>
      Effect.gen(function* () {
        const mine = toolsOf(life.agent)
        const got = yield* host.offer(life.id, mine, hook, life.agent)
        yield* Option.match(life.frozen, {
          onSome: (bytes) => Effect.sync(() => expect(got.kernel).toBe(bytes)),
          onNone: () =>
            Effect.gen(function* () {
              const first = yield* host.offer(`ses_new_${fresh++}`, mine, "context", life.agent)
              expect(got.kernel).toBe(first.kernel)
              expect(got.tools).toEqual(first.tools)
            }),
        })
        life.frozen = Option.some(got.kernel)
        // The prompt stays last; each message before it is a notice of a change since the last compaction.
        expect(got.carried.at(-1)).toBe("PROMPT")
        for (const notice of got.carried.slice(0, -1)) {
          const told = [...notice.matchAll(/^- tools\.([a-z_]+)/gm)].map((match) => match[1] ?? "")
          expect(told.length).toBeGreaterThan(0)
          expect(told.filter((name) => !life.changed.has(name))).toEqual([])
        }
        if (life.agent === "build") return
        expect(got.kernel.length).toBeLessThanOrEqual(ROLE_CHARS)
        expect(foreign(life.agent, got.kernel)).toEqual([])
      })

    yield* Effect.forEach(lives, (life) => ask(life, "context"), { discard: true })
    const step = Effect.gen(function* () {
      const roll = yield* Random.nextIntBetween(0, 10)
      const life = Arr.getUnsafe(lives, (yield* Random.nextIntBetween(0, 1_000)) % lives.length)
      if (roll < 4) {
        // A tool of any session joins or leaves; half the time one a role reads, so its own list moves too.
        const from = Bool.match(roll < 2, { onTrue: () => ROLE_TOOLS, onFalse: () => POOL })
        const tool = Arr.getUnsafe(from, (yield* Random.nextIntBetween(0, 1_000)) % from.length).name
        if (!live.delete(tool)) live.add(tool)
        for (const each of lives) each.changed.add(tool)
        return
      }
      if (roll < 8) return yield* ask(life, "context")
      // The compaction's own request reads the prefix as it was cached; a failed one ends there.
      yield* ask(life, "compaction")
      if (roll === 8) return
      yield* host.compacted(life.id, life.agent)
      life.frozen = Option.none()
      life.changed = new Set()
      refreshed++
      yield* ask(life, "context")
    })
    yield* Effect.repeat(step, { times: 59 })
    // One of each, whatever the seed drew: a join in the list is gone from the notices after a compaction.
    for (const life of lives) {
      live.delete("websearch")
      life.changed.add("websearch")
      yield* ask(life, "context")
      yield* host.compacted(life.id, life.agent)
      life.frozen = Option.none()
      life.changed = new Set()
      refreshed++
      yield* ask(life, "context")
    }
    expect(refreshed).toBeGreaterThanOrEqual(lives.length)
  }).pipe(Random.withSeed(seed), Effect.scoped))
