// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// The orchestrate plugin's question tools on the simulated host, at the
// file's seeds: by default it adds `ask_orchestrator` and `answer_subagent`,
// and its agents' swap leaves a root (a primary agent) `ask_user_async` and a
// subagent (the `worker` role) `ask_orchestrator`, as the tools each request
// offers; `subagents: "owner"` adds neither tool and swaps nothing; an option
// that does not decode fails the plugin's start, naming it. The ask blocks: the
// asker's tool call waits for the answer, which is its result, through a real turn
// and a subagent the root started (no report while it waits; one after); accepting the
// assumption, the release, an interrupt and a restart. Below the plugin,
// the nudge's words over a memory `Look`, and which ask tool a session has.
import { Plugin } from "@opencode/plugin/effect"
import { Cause, Effect, Exit, Option, Schema } from "effect"
import { QUESTIONS } from "@dotfiles/opencode-questions/question"
import { ACCEPT as QUESTIONS_ACCEPT } from "@dotfiles/opencode-questions/question"
import { ACCEPT, ASK_ORCHESTRATOR, ASK_OWNER, HAS_ORCHESTRATOR, letterNudge, NO_ORCHESTRATOR, PRINCIPLES_NAMED, receipt, toolFor, wrongTool } from "@dotfiles/opencode-orchestrate/asking"
import { documents, type Look } from "@dotfiles/opencode-orchestrate/documents"
import * as Plugins from "../../sim/plugins.ts"
import type { JsonObject } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/asking.sim.test.ts")

const DIRECTORY = "/scratch/asking"
const PIN = "2026-11-18T15:00:00Z"
const QUESTION_TOOLS = ["ask_user_async", "ask_orchestrator", "answer_subagent"]

/** The question tools a root's request and its worker's request offer, with the orchestrate plugin's `options`. */
const offered = (seed: number, options: JsonObject) =>
  Effect.gen(function* () {
    const tools = new Map<string, ReadonlyArray<string>>()
    const world = World.make({
      seed,
      start: Date.parse(PIN),
      script: (request) => {
        tools.set(request.sessionID, request.tools.filter((name) => QUESTION_TOOLS.includes(name)).toSorted())
        return World.say("ok")
      },
    })
    yield* world.load(Plugins.questions, { directory: DIRECTORY })
    yield* world.load(Plugins.orchestrate(), { directory: DIRECTORY, options: { now: PIN, ...options } })
    const root = yield* world.session(DIRECTORY)
    const worker = yield* world.session(DIRECTORY, { parentID: root, title: "worker probe", agent: "worker" })
    yield* world.prompt(root, "go")
    yield* world.prompt(worker, "go")
    yield* world.advance(5_000)
    return { root: tools.get(root) ?? [], worker: tools.get(worker) ?? [] }
  })

seeded("by default a root asks the owner and a worker its orchestrator; both may answer a subagent", ({ seed, expect }) =>
  Effect.gen(function* () {
    expect(yield* offered(seed, {})).toEqual({ root: ["answer_subagent", "ask_user_async"], worker: ["answer_subagent", "ask_orchestrator"] })
  }),
)

seeded('with subagents: "owner" neither tool is added and both ask the owner', ({ seed, expect }) =>
  Effect.gen(function* () {
    expect(yield* offered(seed, { subagents: "owner" })).toEqual({ root: ["ask_user_async"], worker: ["ask_user_async"] })
  }),
)

seeded("an option that does not decode fails the plugin's start, naming it", ({ seed, expect }) =>
  Effect.gen(function* () {
    const world = World.make({ seed, start: Date.parse(PIN), script: () => World.say("ok") })
    const exit = yield* Effect.exit(world.load(Plugins.orchestrate(), { directory: DIRECTORY, options: { now: PIN, subagents: "nobody" } }))
    expect(Exit.isFailure(exit)).toBe(true)
    expect(Exit.match(exit, { onFailure: Cause.pretty, onSuccess: () => "" })).toContain("subagents")
  }),
)

// The nudge a question carries, both ways (the subagent's receipt and the letter its orchestrator reads), over a
// memory `Look`: it names the documents that exist and only those, and its words about the ledger stand either way.
const REPO = "/work/app"
const PACKAGE = `${REPO}/packages/api`
const LEDGER = "the run's ledger (plan.md"
const PUT = { ok: true, opened: [{ id: "q1", question: "Which port?", assume: "8080" }] }

/** A file system holding exactly `paths`. */
const memory = (paths: ReadonlyArray<string>): Look => ({ exists: (path) => Effect.succeed(paths.includes(path)) })

seeded("the nudge names NORTH_STAR.md and AGENTS.md when they exist, and the principles by their tool, in the receipt and the letter", ({ expect }) =>
  Effect.gen(function* () {
    const look = memory([`${REPO}/.git`, `${REPO}/NORTH_STAR.md`, `${PACKAGE}/AGENTS.md`])
    const paths = yield* documents(look, PACKAGE)
    expect(paths).toEqual([`${PACKAGE}/AGENTS.md`, `${REPO}/NORTH_STAR.md`])
    for (const words of [receipt(PUT, paths), letterNudge(paths, Option.none()), letterNudge(paths, Option.some("ses_root"))]) {
      for (const path of paths) expect(words).toContain(path)
      expect(words).toContain(LEDGER)
      expect(words).toContain(PRINCIPLES_NAMED)
    }
  }),
)

seeded("with none of them the nudge names no path, and its words about the principles and the ledger still stand", ({ expect }) =>
  Effect.gen(function* () {
    const paths = yield* documents(memory([]), PACKAGE)
    expect(paths).toEqual([])
    for (const words of [receipt(PUT, paths), letterNudge(paths, Option.none())]) {
      expect(words).not.toContain("/")
      expect(words).toContain(LEDGER)
      expect(words).toContain(PRINCIPLES_NAMED)
    }
  }),
)

seeded("the letter says whom to ask upward, and the wrong ask tool is refused with why", ({ expect }) =>
  Effect.sync(() => {
    expect(letterNudge([], Option.none())).toContain(ASK_OWNER)
    expect(letterNudge([], Option.some("ses_root"))).toContain(ASK_ORCHESTRATOR)
    expect([toolFor(Option.none()), toolFor(Option.some("ses_root"))]).toEqual([ASK_OWNER, ASK_ORCHESTRATOR])
    expect(wrongTool(ASK_ORCHESTRATOR, Option.none())).toEqual(Option.some(NO_ORCHESTRATOR))
    expect(wrongTool(ASK_OWNER, Option.some("ses_root"))).toEqual(Option.some(HAS_ORCHESTRATOR))
    expect([wrongTool(ASK_OWNER, Option.none()), wrongTool(ASK_ORCHESTRATOR, Option.some("ses_root")), wrongTool("shell", Option.none())]).toEqual([
      Option.none(),
      Option.none(),
      Option.none(),
    ])
  }),
)

// The blocking ask, through a turn on the simulated host: the root starts a worker through the subagent tool, the
// worker's model calls ask_orchestrator, and its call waits. While it waits the worker makes no request and its
// parent gets no report of it; the answer is the call's result, and the worker's next request carries it; its one
// report comes after its work ends.
const QUESTION = "Which port should the dev server use?"
const ASSUMED = "8080"
const SessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))

/** What the questions plugin's `open` answers, as far as these laws read it. */
const Open = Schema.Struct({
  questions: Schema.Array(Schema.Struct({ options: Schema.optional(Schema.Array(Schema.Struct({ label: Schema.String }))) })),
  held: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String }))),
})

/** The count of `needle` in `text`. */
const countOf = (text: string, needle: string) => text.split(needle).length - 1

/** A world with the questions and orchestrate plugins, a fixture holding the plugin context, and a root that starts a worker that asks. */
const blocking = (seed: number) =>
  Effect.gen(function* () {
    const ids = { root: "" }
    const ctxs: Array<Plugin.Context> = []
    const world = World.make({
      seed,
      start: Date.parse(PIN),
      script: (request) => {
        if (request.sessionID === ids.root) {
          if (!request.text.includes("call_spawn")) return World.call("call_spawn", "subagent", { agent: "worker", description: "worker probe", prompt: "Pick the port." })
          return World.say("root noted")
        }
        const asks = countOf(request.text, "call_ask_")
        // A call the restart cut is asked again, unless the answer came meanwhile as a letter.
        const cut = request.text.lastIndexOf("Tool execution interrupted")
        const interrupted = cut > request.text.lastIndexOf(`call_ask_${asks}`) && !request.text.slice(cut).includes("A: ")
        if (asks === 0 || interrupted) return World.call(`call_ask_${asks + 1}`, "ask_orchestrator", { questions: [{ question: QUESTION, assume: ASSUMED }] })
        return World.say("WORKER_DONE")
      },
    })
    yield* world.load(Plugins.questions, { directory: DIRECTORY })
    yield* world.load(Plugins.orchestrate(), { directory: DIRECTORY, options: { now: PIN } })
    yield* world.load(Plugin.define({ id: "fixture.context", effect: (ctx) => Effect.sync(() => void ctxs.push(ctx)) }), { directory: DIRECTORY })
    ids.root = yield* world.session(DIRECTORY)
    yield* world.prompt(ids.root, "go")
    yield* world.advance(20_000)
    const worker = world.asked().find((asked) => asked.sessionID !== ids.root)?.sessionID ?? ""
    const workerAsked = () => world.asked().filter((asked) => asked.sessionID === worker)
    const reports = () => world.trace().split("\n").filter((line) => line.includes('"subagent-report"') && line.includes(worker))
    const letters = () => world.messages(ids.root).filter((message) => message.type === "synthetic" && Object.hasOwn(message.metadata, "asked"))
    const held = () =>
      world.rpc(QUESTIONS.id, "open", { sessionIDs: [ids.root, worker] }).pipe(Effect.map((open) => Option.getOrElse(Option.fromUndefinedOr(Schema.decodeUnknownSync(Open)(open).held), () => []).map((row) => row.id)))
    return { world, root: ids.root, worker, workerAsked, reports, letters, held, ctxs }
  })

seeded("the ask blocks: no request and no report while it waits; the answer is the call's result, then one report", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, root, worker, workerAsked, reports, letters } = yield* blocking(seed)
    expect(worker).not.toBe("")
    expect(letters().length).toBe(1)
    yield* world.advance(10 * 60_000)
    // Ten minutes on, the worker still waits in its one call: one request, no report to its parent.
    expect(workerAsked().length).toBe(1)
    expect(reports()).toEqual([])
    const answered = yield* world.tool(root, "answer_subagent", { answers: [{ id: `${worker}:q1`, text: "3000" }] })
    expect(answered.error).toBeFalsy()
    yield* world.advance(20_000)
    const after = workerAsked()
    expect(after.length).toBe(2)
    expect(after[1]?.text).toContain("A: 3000")
    expect(after[1]?.text).toMatch(/differs from your assumption/)
    // The answer was the call's result: no answer letter woke the worker.
    expect(world.messages(worker).filter((message) => message.type === "synthetic" && Object.hasOwn(message.metadata, "answers"))).toEqual([])
    expect(reports().length).toBe(1)
  }),
)

seeded("accepting the assumption answers the call with it, said as accepted", ({ seed, expect }) =>
  Effect.gen(function* () {
    // The word the orchestrator is told to write is the word the questions plugin reads as accepting.
    expect(ACCEPT).toBe(QUESTIONS_ACCEPT)
    const { world, root, worker, workerAsked, reports } = yield* blocking(seed)
    const answered = yield* world.tool(root, "answer_subagent", { answers: [{ id: `${worker}:q1`, text: "accept" }] })
    expect(answered.error).toBeFalsy()
    yield* world.advance(20_000)
    expect(workerAsked().length).toBe(2)
    expect(workerAsked()[1]?.text).toMatch(/accepted your assumption/)
    expect(workerAsked()[1]?.text).toContain(`A: ${ASSUMED}`)
    expect(reports().length).toBe(1)
  }),
)

seeded("the release: the session asked is deleted, and the call returns the proposed assumption, said plainly", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, root, workerAsked } = yield* blocking(seed)
    yield* world.remove(root)
    yield* world.advance(20_000)
    expect(workerAsked().length).toBe(2)
    expect(workerAsked()[1]?.text).toMatch(/no answer can come/)
    expect(workerAsked()[1]?.text).toContain(`go on with your assumption: ${ASSUMED}`)
  }),
)

seeded("an interrupt of the asker ends its wait and withdraws the question, which its orchestrator is told", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, root, worker, held, ctxs } = yield* blocking(seed)
    expect(yield* held()).toEqual(["q1"])
    yield* Effect.forEach(ctxs, (ctx) => ctx.session.stop({ sessionID: SessionID.make(worker) }).pipe(Effect.ignore), { discard: true })
    yield* world.advance(20_000)
    expect(yield* held()).toEqual([])
    // The notice does not wake the orchestrator: it waits in its inbox for its next turn.
    expect(world.trace().split("\n").some((line) => line.includes('"admitted"') && line.includes(root) && line.includes("withdrew its question"))).toBe(true)
    const late = yield* world.tool(root, "answer_subagent", { answers: [{ id: `${worker}:q1`, text: "3000" }] })
    expect(late.error).toBe(true)
  }),
)

seeded("a restart mid-wait: the question stays answerable; asked again, the call waits on it again with no second letter, and the answer is its result", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, root, worker, workerAsked, letters, held } = yield* blocking(seed)
    yield* world.down
    yield* world.up
    yield* world.advance(20_000)
    expect(yield* held()).toEqual(["q1"])
    yield* world.prompt(worker, "go on")
    yield* world.advance(20_000)
    expect(workerAsked().at(-1)?.text).toContain("Tool execution interrupted")
    expect(yield* held()).toEqual(["q1"])
    expect(letters().length).toBe(1)
    const answered = yield* world.tool(root, "answer_subagent", { answers: [{ id: `${worker}:q1`, text: "3000" }] })
    expect(answered.error).toBeFalsy()
    yield* world.advance(20_000)
    expect(workerAsked().at(-1)?.text).toContain("A: 3000")
    expect(world.messages(worker).filter((message) => message.type === "synthetic" && Object.hasOwn(message.metadata, "answers"))).toEqual([])
    expect(letters().length).toBe(1)
  }),
)

seeded("a restart mid-wait, answered before the asker asks again: the answer reaches it as a letter", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, root, worker, workerAsked, letters, held } = yield* blocking(seed)
    yield* world.down
    yield* world.up
    yield* world.advance(20_000)
    expect(yield* held()).toEqual(["q1"])
    expect(letters().length).toBe(1)
    const answered = yield* world.tool(root, "answer_subagent", { answers: [{ id: `${worker}:q1`, text: "3000" }] })
    expect(answered.error).toBeFalsy()
    yield* world.advance(20_000)
    expect(workerAsked().at(-1)?.text).toContain("A: 3000")
    expect(letters().length).toBe(1)
  }),
)

seeded("a call to the orchestrator with options is refused, naming them, and asks nothing; an owner question keeps its choices and does not block", ({ seed, expect }) =>
  Effect.gen(function* () {
    const world = World.make({ seed, start: Date.parse(PIN), script: () => World.say("ok") })
    yield* world.load(Plugins.questions, { directory: DIRECTORY })
    yield* world.load(Plugins.orchestrate(), { directory: DIRECTORY, options: { now: PIN } })
    const root = yield* world.session(DIRECTORY)
    const worker = yield* world.session(DIRECTORY, { parentID: root, title: "worker probe", agent: "worker" })
    const refused = yield* world.tool(worker, ASK_ORCHESTRATOR, { questions: [{ question: QUESTION, options: [{ label: "8080" }, { label: "3000" }], assume: ASSUMED }] })
    expect(refused.error).toBe(true)
    expect(refused.output).toMatch(/options/)
    const owner = yield* world.tool(root, ASK_OWNER, { questions: [{ question: QUESTION, options: [{ label: "8080" }, { label: "3000" }], assume: ASSUMED }] })
    expect(owner.error).toBeFalsy()
    expect(owner.output).toContain("q1")
    const open = Schema.decodeUnknownSync(Open)(yield* world.rpc(QUESTIONS.id, "open", { sessionIDs: [root, worker] }))
    expect(open.questions.map((question) => Option.getOrElse(Option.fromUndefinedOr(question.options), () => []).map((choice) => choice.label))).toEqual([["8080", "3000"]])
    expect(Option.getOrElse(Option.fromUndefinedOr(open.held), () => [])).toEqual([])
  }),
)
