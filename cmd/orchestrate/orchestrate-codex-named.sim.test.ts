// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A start that names a Codex model runs on it, on the simulated host (sim/world.ts), each test at 20 seeds. The
// owner's call (2026-11-28): "i'd like to use codec sol fast 6.2 for our sub-agents in ergo … I want codec SOL in
// fast mode. I don't want Opus in fast mode." An implementor, a worker or a general naming Codex Sol fast (by its
// fast mode, at a variant or bare, or Sol with `fast: true`) runs on it under an Opus root: its call line names
// it, the provider is asked with it, and the pace is asked of the openai pool. An implementor naming no model
// runs on the role's Claude model, and a Claude start never runs fast. The orchestrate and wakes plugins are
// their composition roots on the world (sim/plugins.ts); the pool is a stand-in that admits and keeps each ask.
import type { CallLine } from "@dotfiles/opencode-orchestrate/call-line"
import { FAST_AS_ASKED } from "@dotfiles/opencode-orchestrate/call-line"
import { paceOfReply, parseAdmission } from "@dotfiles/opencode-orchestrate/pace"
import { POOL_STATUS } from "@dotfiles/opencode-pool/status"
import { Plugin } from "@opencode/plugin/effect"
import { Array as Arr, Effect, Option, Schema } from "effect"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { stepFor } from "./models.fixture.ts"

const { seeded } = simulationRunner("cmd/orchestrate/orchestrate-codex-named.sim.test.ts")

const WORK = "/scratch/project"
/** The orchestrate plugin's fixed clock: a Wednesday afternoon, so only the pace holds. */
const PIN = "2026-11-04T15:00:00Z"
const ASK = "Fix the export in a subagent."
const BRIEF = "Brief Q: fix the CSV export."
const ANSWER = "The export is fixed."
const HEARD = "Root heard: the export is fixed."

/** A catalog model, as opencode-drive's simulation provider offers one. */
const offered = (providerID: string, id: string, fields: Partial<World.CatalogModel> = {}): World.CatalogModel => ({
  providerID,
  id,
  modelID: id,
  limit: { context: 128_000 },
  cost: [],
  variants: [{ id: "medium" }, { id: "high" }],
  ...fields,
})
/** The catalog's fast mode of a model: a model of its own, `<id>-fast`, asking `<id>` (models-dev.ts). */
const fastMode = (model: World.CatalogModel): World.CatalogModel => ({ ...model, id: `${model.id}-fast`, modelID: model.id })

const OPUS = offered("anthropic", "claude-opus-5-5", { family: "claude-opus", time: { released: Date.parse("2026-10-01") } })
const SOL = offered("openai", "gpt-6.2-sol", { variants: [{ id: "high" }], family: "gpt-sol", time: { released: Date.parse("2026-11-01") } })
const CATALOG = [OPUS, fastMode(OPUS), SOL, fastMode(SOL)]

/** A subagent call's input as these tests make one. */
interface SubagentCall {
  readonly agent: string
  readonly step?: { readonly role?: string; readonly run: string; readonly unit: string; readonly round: number }
  readonly description: string
  readonly prompt: string
  readonly model?: string
  readonly fast?: boolean
}

/** One request as a test reads it back: whether it is a child's, and its model. */
interface Seen {
  readonly child: boolean
  readonly model: World.ModelRef
}

/** The root starts `start` and hears its answer; the child answers its brief. */
const script =
  (seen: Array<Seen>, start: SubagentCall): World.Script =>
  (request) => {
    const s = request.text
    if (request.kind === "title") return World.say("export fix")
    seen.push({ child: !s.includes(ASK) && s.includes(BRIEF), model: request.model })
    if (!s.includes(ASK)) return World.say(ANSWER)
    if (s.includes(ANSWER)) return World.say(HEARD)
    if (!s.includes("call_start")) return World.call("call_start", "subagent", { ...start })
    return World.say("?")
  }

const PaceInput = Schema.Struct({ providerID: Schema.String, model: Schema.optionalKey(Schema.String) })
/** One pace the pool was asked: the provider and the model. */
type PaceAsked = typeof PaceInput.Type
const POOL = { ...POOL_STATUS, methods: { pace: POOL_STATUS.methods.pace, started: POOL_STATUS.methods.started } }
/** The stand-in pool: room for every start, each ask kept. */
const pool = (paces: Array<PaceAsked>) =>
  Plugin.define({
    id: "fixture.pool",
    effect: (ctx) =>
      ctx.rpc
        .register(POOL, {
          pace: (input) =>
            Effect.sync(() => {
              paces.push(Schema.decodeUnknownSync(PaceInput)(input))
              return { ok: true, measured: true, reason: "scripted room" }
            }),
          started: () => Effect.succeed({}),
        })
        .pipe(Effect.orDie, Effect.asVoid),
  })

/** The run on one world under an Opus root: its start, until the root heard the answer. */
const boot = (seed: number, start: SubagentCall, codexProviders: ReadonlyArray<string> = ["codex"]) =>
  Effect.gen(function* () {
    const seen: Array<Seen> = []
    const calls: Array<CallLine> = []
    const paces: Array<PaceAsked> = []
    const admitted: Array<string> = []
    const world = World.make({ seed, start: Date.parse(PIN), script: script(seen, start), models: CATALOG, model: { providerID: OPUS.providerID, id: OPUS.id }, subagentDepth: 2 })
    const codex = (model: string) => {
      admitted.push(model)
      return Option.fromUndefinedOr(paceOfReply(parseAdmission(0, "admit: scripted room\n")))
    }
    const options = { now: PIN, codex: { providers: codexProviders, script: "/nonexistent/loop-probe-x/admit.ts" } }
    yield* world.load(Plugins.orchestrate({ lines: calls, codex }), { directory: WORK, options })
    yield* world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
    yield* world.load(pool(paces), { directory: WORK })
    const root = yield* world.session(WORK)
    yield* world.prompt(root, ASK)
    yield* world.until(() => world.messages(root).some((message) => message.type === "assistant" && message.text === HEARD), 120_000)
    return { line: calls.find((line) => line.kind === "call"), child: seen.flatMap((each) => Arr.filter([each.model], () => each.child)), paces, admitted }
  })

const AGENTS = ["implementor", "worker", "general"]
const SOL_FAST_ASKS: ReadonlyArray<{ readonly ask: Pick<SubagentCall, "model" | "fast">; readonly line: string }> = [
  { ask: { model: "openai/gpt-6.2-sol-fast#high" }, line: "openai/gpt-6.2-sol-fast#high" },
  { ask: { model: "openai/gpt-6.2-sol-fast" }, line: "openai/gpt-6.2-sol-fast" },
  { ask: { model: "openai/gpt-6.2-sol", fast: true }, line: "openai/gpt-6.2-sol-fast" },
]
const startOf = (agent: string, ask: Pick<SubagentCall, "model" | "fast">): SubagentCall => ({ agent, ...stepFor(agent, "export"), description: "Fix the export", prompt: BRIEF, ...ask })

seeded("an implementor, worker or general naming Codex Sol fast runs on it, paced by the openai pool, under an Opus root", ({ seed, expect }) =>
  Effect.gen(function* () {
    for (const agent of AGENTS)
      for (const each of SOL_FAST_ASKS) {
        const where = { agent, ask: each.ask }
        const { line, child, paces } = yield* boot(seed, startOf(agent, each.ask))
        expect([where, line]).toMatchObject([where, { model: each.line, fast: FAST_AS_ASKED }])
        expect([where, child.length > 0]).toEqual([where, true])
        for (const model of child) expect([where, model.providerID, model.id]).toEqual([where, "openai", "gpt-6.2-sol-fast"])
        expect([where, paces.length > 0, paces.filter((asked) => asked.providerID !== "openai")]).toEqual([where, true, []])
      }
  }),
)

// With the plugin's default `codex` option (openai's starts admitted by the Codex account's pace), the Codex
// admission is asked of the model the fast mode asks (`gpt-6.2-sol`, as every pace is), and the Claude pool never.
seeded("with openai as the Codex provider, a start naming Codex Sol fast is admitted by the Codex pace, never the Claude pool", ({ seed, expect }) =>
  Effect.gen(function* () {
    for (const agent of AGENTS) {
      const { line, child, paces, admitted } = yield* boot(seed, startOf(agent, { model: "openai/gpt-6.2-sol-fast#high" }), ["openai"])
      expect([agent, line]).toMatchObject([agent, { model: "openai/gpt-6.2-sol-fast#high" }])
      for (const model of child) expect([agent, model.id]).toEqual([agent, "gpt-6.2-sol-fast"])
      expect([agent, admitted]).toEqual([agent, ["gpt-6.2-sol"]])
      expect([agent, paces.filter((asked) => asked.providerID === "anthropic")]).toEqual([agent, []])
    }
  }),
)

// A worker or general whose step names the implementor role routes as the implementor (role.ts `route`): that route once
// dropped a Codex model it named for Opus.
seeded("a worker or general whose step names the implementor and naming Codex Sol fast runs on it", ({ seed, expect }) =>
  Effect.gen(function* () {
    for (const agent of ["worker", "general"]) {
      const { line, child } = yield* boot(seed, { ...startOf(agent, { model: "openai/gpt-6.2-sol-fast#high" }), step: { role: "implementor", run: "repository", unit: "codex-named", round: 1 }, description: "codex-named" })
      expect([agent, line]).toMatchObject([agent, { agent: "implementor", model: "openai/gpt-6.2-sol-fast#high", fast: FAST_AS_ASKED }])
      expect([agent, child.length > 0]).toEqual([agent, true])
      for (const model of child) expect([agent, model.id]).toEqual([agent, "gpt-6.2-sol-fast"])
    }
  }),
)

seeded("under an Opus root, an unnamed implementor runs the role's Claude model, and a Claude start never runs fast", ({ seed, expect }) =>
  Effect.gen(function* () {
    const unnamed = yield* boot(seed, startOf("implementor", {}))
    expect(unnamed.child.length).toBeGreaterThan(0)
    for (const model of unnamed.child) expect(model).toMatchObject({ providerID: "anthropic", id: "claude-opus-5-5" })
    for (const agent of AGENTS) {
      const ask = { model: "anthropic/claude-opus-5-5-fast" }
      const { child } = yield* boot(seed, startOf(agent, ask))
      expect([agent, child.length > 0]).toEqual([agent, true])
      for (const model of child) expect([agent, model.id]).toEqual([agent, "claude-opus-5-5"])
    }
  }),
)
