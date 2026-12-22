// @reads cmd/orchestrate mods/orchestrate
// accept: deep (4.9 s alone on a quiet host: 1-minute load 22 on 12 cores, none quieter to be had; it boots real OpenCode and starts a subagent on a scripted model)
// What an implementor is offered of the skills, in real OpenCode with the orchestrate plugin: its system prompt lists
// the table's skills only (mods/orchestrate/subagent-skills-table.ts) in at most 1,000 tokens, a listed one loads, and
// an unlisted one is refused with the path of its file. The root that starts it lists every skill with its own words.
// It needs OPENCODE_DEV (the fork); without it the case says it was skipped.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Config, Effect, Option, Order, Path, Record, Schema, Stream } from "effect"
import { describe, expect, it } from "effect-bun-test"
import { SUBAGENT_SKILLS } from "../mods/orchestrate/subagent-skills-table.ts"
import { Llm, OpenCodeDriver } from "../scenarios/test-driver.ts"
import { hangGuard } from "./hang-guard.ts"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const TABLE = Record.keys(SUBAGENT_SKILLS)
const LISTED = "effect"
const UNLISTED = "docx"
const OTHERS = [UNLISTED, "docs", "xlsx"]
/** The scripted provider's second model: an implementor is not started on its default, a GPT by its name. */
const CHILD_MODEL = "simulation/sim-model"
const ROOT_TASK = "Start the implementor of alpha."
const CHILD_TASK = "Build alpha as its brief says."

/** The most the list may cost, in tokens at four characters each. */
const LIST_TOKENS = 1_000

/** As long as the owner's real descriptions get, so the list's size is the table's doing. */
const longDescription = (id: string) => `The ${id} skill. ${"Use it when the task asks for it, in many words. ".repeat(10)}`.trim()
const bodyOf = (id: string) => `BODY-OF-${id}`
/** The project's skills: the table's (OpenCode has its own `opencode`) and others. */
const files = Object.fromEntries(
  [...TABLE.filter((id) => id !== "opencode"), ...OTHERS].map((id) => [`.claude/skills/${id}/SKILL.md`, `---\nname: ${id}\ndescription: ${longDescription(id)}\n---\n${bodyOf(id)}\n`]),
)

/** The skill list a request's system prompt holds. */
const listIn = (request: string) => Option.getOrElse(Option.fromNullishOr(/<available_skills>[\s\S]*?<\/available_skills>/.exec(request)), () => [""])[0]
const idsIn = (list: string) => Arr.sort([...list.matchAll(/<id>([^<]+)<\/id>/g)].flatMap(([, id]) => Option.toArray(Option.fromUndefinedOr(id))), Order.String)

const say = (text: string) => Stream.make(Llm.text(text), Llm.finish())
const call = (id: string, name: string, input: Parameters<typeof Llm.toolCall>[0]["input"]) => Stream.make(Llm.toolCall({ index: 0, id, name, input }), Llm.finish("tool-calls"))

/** Each answer by the newest marker its request holds: the root starts the implementor, which loads a listed skill, then an unlisted one. */
const answers = [
  [ROOT_TASK, () => call("call_start", "subagent", { agent: "implementor", model: CHILD_MODEL, step: { run: "repository", unit: "alpha", round: 1 }, description: "alpha", prompt: CHILD_TASK })],
  ["call_start", () => say("Started.")],
] as const
const childAnswers = [
  [CHILD_TASK, () => call("call_listed", "skill", { id: LISTED })],
  ["call_listed", () => call("call_unlisted", "skill", { id: UNLISTED })],
  ["call_unlisted", () => say("Alpha is built.")],
] as const
const isRoot = (request: string) => request.includes(ROOT_TASK)
const reply = (request: string) => {
  if (request.includes("You name conversations")) return say("Skills")
  const steps = [...answers.filter(() => isRoot(request)), ...childAnswers.filter(() => !isRoot(request))]
  return Option.match(Arr.findLast(steps, ([marker]) => request.includes(marker)), { onNone: () => say("Nothing to do."), onSome: ([, answer]) => answer() })
}

/** The model requests of the run, as text: the root's and its implementor's. */
const drive = (fork: string, plugin: string) =>
  OpenCodeDriver.use(
    {
      opencode: { dev: fork },
      config: {
        autoupdate: false,
        username: "Demo",
        // A Wednesday afternoon, so no Sabbath rule touches the run.
        // The driver's default allows every action to every agent, after the plugins' rules; the owner's config has no such rule.
        permissions: [],
        providers: { simulation: { models: { "sim-model": { name: "Sim", capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 128_000, output: 16_000 } } } } },
        plugins: [{ package: plugin, options: { now: "2026-11-04T15:00:00Z" } }],
      },
      tuiConfig: { animations: false, tabs: { mode: "off" } },
      tui: { viewport: { cols: 106, rows: 40 } },
      project: { git: true, files },
    },
    ({ ui, llm }) =>
      Effect.gen(function* () {
        const requests: Array<string> = []
        yield* llm.serve((request) => {
          const text = encodeJson(request).replaceAll("\\n", "\n").replaceAll('\\"', '"')
          requests.push(text)
          return reply(text)
        })
        yield* ui.waitFor("Orchestrator", { timeout: 30_000 })
        yield* ui.submit(ROOT_TASK)
        const child = Effect.sync(() => requests.filter((request) => request.includes(CHILD_TASK) && !isRoot(request)))
        yield* ui.waitFor(() => Effect.map(child, Arr.some((request) => request.includes("call_unlisted"))), { timeout: 30_000 })
        return { root: requests.filter(isRoot), child: yield* child }
      }),
  )

describe("an implementor's skills", () => {
  it.live.layer(BunServices.layer)(
    "its prompt lists the table's only, a listed one loads and an unlisted one is refused with its file's path; the root lists all",
    () =>
      Effect.gen(function* () {
        const fork = yield* Config.option(Config.String("OPENCODE_DEV"))
        if (Option.isNone(fork)) return yield* Effect.logWarning("tests/subagent-skills.test.ts: skipped. Set OPENCODE_DEV to the fork.")
        const path = yield* Path.Path
        const seen = yield* drive(path.resolve(fork.value), path.resolve("cmd/orchestrate"))

        const root = listIn(seen.root.join("\n"))
        expect(idsIn(root)).toEqual(expect.arrayContaining([...TABLE, ...OTHERS]))
        expect(root).toContain(longDescription(LISTED))

        for (const request of seen.child) {
          const list = listIn(request)
          expect(idsIn(list)).toEqual(Arr.sort(TABLE, Order.String))
          expect(list.length / 4).toBeLessThanOrEqual(LIST_TOKENS)
        }
        const last = seen.child.join("\n")
        expect(last).toContain(bodyOf(LISTED))
        expect(last).toMatch(new RegExp(`Skill ${UNLISTED} is not offered to the implementor agent\\. If the task needs it, read its file instead: \\S+/\\.claude/skills/${UNLISTED}/SKILL\\.md`))
        expect(last).not.toContain(bodyOf(UNLISTED))
      }),
    hangGuard("fork-turn"),
  )
})
