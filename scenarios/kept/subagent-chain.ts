// Subagents nest as deep as the pool allows: on the scripted model, the root starts a worker from a kernel cell
// (tools.subagent), which starts the next the same way,
// four deep (the depth mods' generated config sets refuses none), and each hands back to the session that started it:
// every link's session holds its child's report with the child's word, and no session is told of a depth limit.
// The depth is the global config's (scenarios/runner/server.ts, as daily writes it), and the scratch project has its
// own experimental block without it: `subagent-chain-project-block` is that law alone, a chain three deep, past the
// fork's default of 2, which starts only while the project block keeps the global depth.
import { Effect, Option } from "effect"
import { context, kernelCall, plain, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { reportsOf } from "./handback-once.ts"

const wordOf = (link: number) => `CHAIN_LINK_${link}_BACK`

/** Link `link`'s prompt in a chain `links` deep: start the next link in a kernel cell (the last starts none), then say its word. */
const promptOf = (link: number, links: number): string => {
  const say = `verify: say ${wordOf(link)}`
  if (link === links) return say
  const next = { agent: "worker", model: "sim/sim-model", description: `chain link ${link + 1}`, prompt: promptOf(link + 1, links) }
  return `${kernelCall(`const started = await tools.subagent(${quote(next)}); console.log("STARTED " + started.sessionID)`)}\n${say}`
}

/** The child a session's cell started, as it printed it. */
const childOf = (text: string): Option.Option<string> => Option.fromNullishOr(/STARTED (ses_[A-Za-z0-9]+)/.exec(plain(text))?.[1])

/** A chain `links` deep under the name `name`. */
const chain = (name: string, links: number): Scenario => ({
  name,
  covers: ["mods/orchestrate/", "cmd/orchestrate/", "mods/wake/", "cmd/wake/", "mods/subagents/", "scripts/daily.ts", "scenarios/runner/server.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const root = yield* session(server)
    yield* Effect.asVoid(server.post(`/api/session/${root}/prompt`, { text: promptOf(0, links) }))
    const checks: Array<readonly [boolean, string]> = []
    const notes: Array<string> = []
    let at = root
    for (let link = 0; link < links; link++) {
      const started = yield* until(context(server, at), (text) => Option.isSome(childOf(text)), 90_000)
      const child = Option.getOrElse(childOf(started.value), () => "")
      checks.push([child.startsWith("ses_"), `link ${link} starts link ${link + 1} (${child || "no start"})`])
      if (!child.startsWith("ses_")) {
        notes.push(`note: link ${link}'s session ends: ${plain(started.value).slice(-1500)}`)
        break
      }
      const back = yield* until(context(server, at), (text) => reportsOf(text, child) > 0 && plain(text).includes(wordOf(link + 1)), 120_000)
      checks.push([back.held, `link ${link + 1} hands back to link ${link}, the session that started it, with its word`])
      checks.push([!plain(back.value).includes("depth limit"), `link ${link} is told of no depth limit`])
      if (!back.held) notes.push(`note: link ${link}'s session ends: ${plain(back.value).slice(-1500)}`)
      at = child
    }
    return outcomeOf(checks, notes)
  }),
})

export const subagentChain = chain("subagent-chain", 4)
export const subagentChainProjectBlock = chain("subagent-chain-project-block", 3)
