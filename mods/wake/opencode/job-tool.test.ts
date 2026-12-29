// Whether a session has the job tool, over a stand-in host: its tools, its agents' rules and its session's own rules,
// folded as the host folds them.
import { describe, expect } from "bun:test"
import { Effect, Option } from "effect"
import { it } from "effect-bun-test"
import { actionDenied } from "../../kernel/tools.ts"
import { make, type Rule } from "./job-tool.ts"

const rule = (action: string, effect: "allow" | "deny"): Rule => ({ action, resource: "*", effect })
const AGENTS = new Map([
  ["build", [rule("*", "allow")]],
  ["reader", [rule("*", "allow"), rule("job", "deny")]],
])

interface World {
  readonly tools?: ReadonlyArray<string>
  readonly agent?: string
  readonly rules?: ReadonlyArray<Rule>
  readonly gone?: boolean
}

const has = ({ tools = ["shell", "job"], agent, rules = [], gone = false }: World) =>
  make<string>(
    {
      tools: Effect.succeed(tools),
      session: () => {
        if (gone) return Effect.fail("no such session")
        return Effect.succeed({ agent: Option.fromUndefinedOr(agent), directory: "/work/app", rules })
      },
      agentRules: (named) => Effect.fromOption(Option.fromUndefinedOr(AGENTS.get(Option.getOrElse(named, () => "build")))),
    },
    actionDenied,
  )("ses_a")

const ROWS: ReadonlyArray<readonly [string, World, boolean]> = [
  ["has it, when its agent's rules leave it", { agent: "build" }, true],
  ["has it, when it names no agent and the default one has it", {}, true],
  ["has it, when its own rules give back what its agent's deny", { agent: "reader", rules: [rule("job", "allow")] }, true],
  ["lacks it, when no plugin registers it", { agent: "build", tools: ["shell"] }, false],
  ["lacks it, when its agent's rules deny it", { agent: "reader" }, false],
  ["lacks it, when its own rules deny it", { agent: "build", rules: [rule("job", "deny")] }, false],
  ["lacks it, when its agent is not known", { agent: "nobody" }, false],
  ["lacks it, when the session cannot be read", { gone: true }, false],
]

describe("whether a session has the job tool", () => {
  for (const [name, world, expected] of ROWS) it.effect(name, () => Effect.map(has(world), (found) => expect(found).toBe(expected)))
})
