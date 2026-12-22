// The ToolCall aggregate's stories: a subagent starts as the agent the guard
// routes it to, or latches while the Sabbath or the pace holds it; a latch is
// decided again when it opens; a follow-up is refused over the Sabbath or
// while its child is latched; another tool call in a subagent is refused over
// the Sabbath; a subagent call finishes.
import { describe, expect, test } from "bun:test"
import { Effect, Option } from "effect"
import { isStep } from "./described.ts"
import { stepField, StepRefused } from "./step.ts"
import * as Story from "@dotfiles/decider/story"
// `Story.then` by another name: a story step, not a Promise chain (effect/noPromiseChainsInTests reads any `.then` call as one).
import { then as thenEvents } from "@dotfiles/decider/story"
import { KNOWLTON } from "@dotfiles/decider/sabbath"
import { explain, resumesAt, SabbathRest } from "./sabbath.ts"
import {
  CodexNeverImplements,
  FinishSubagent,
  Finished,
  Latched,
  NeverStarts,
  OpenLatch,
  PACE_POLL_MS,
  routeOf,
  StartSubagent,
  Started,
  StepMisplaced,
  StillLatched,
  SubagentFinished,
  SubagentLatched,
  SubagentStarted,
  ToolCall,
  UseTool,
} from "./tool-call.ts"

/** Friday 30 October 2026, 19:00 in Knowlton (EDT): after sunset, in the Sabbath. */
const FRIDAY_EVENING = "2026-10-30T23:00:00Z"
/** Wednesday 4 November 2026, 10:00 in Knowlton. */
const WEDNESDAY = "2026-11-04T15:00:00Z"
const SABBATH = /^It is the Sabbath; agent work resumes at Oct 31, 2026, 5:\d{2}:\d{2} PM EDT \(15 min after sunset, Knowlton, QC\)\.$/

const story = Story.make(ToolCall)
const run = (...steps: Parameters<typeof story>) => Effect.runPromise(story(...steps))

const call = { sessionID: "root", callID: "call-1" }
const STEP = { run: "pc", unit: "auth", round: 1 }
/** The step a role's start names, as its event carries it; no other agent has one. */
const stepped = (agent: string) => stepField(Option.map(Option.liftPredicate(agent, isStep), (role) => ({ role, ...STEP })))
/** A subagent call from the build agent asking for `asked`, on Wednesday's terms, as given: a role's names no step. */
const stepless = (asked: StartSubagent["asked"], fields: Partial<StartSubagent> = {}) =>
  StartSubagent.make({ call, from: "build", asked, background: false, fullAgent: false, place: KNOWLTON, ...fields })
/** The same call; one that runs as a role names `STEP`. */
const start = (asked: unknown, fields: Partial<StartSubagent> = {}) => {
  const input = stepless(asked, fields)
  return StartSubagent.make({ ...stepped(routeOf(input).agent), ...input })
}
const started = (fields: Omit<SubagentStarted, "_tag" | "call" | "from">) => SubagentStarted.make({ call, from: "build", ...stepped(fields.agent), ...fields })
const latched = (fields: Omit<SubagentLatched, "_tag" | "call" | "from">) => SubagentLatched.make({ call, from: "build", ...stepped(fields.agent), ...fields })
/** The latch for an implementor's start, at its time, with what the guard gathered then. */
const open = (fields: Partial<OpenLatch> = {}) =>
  OpenLatch.make({ call, from: "build", agent: "implementor", reason: "kept", child: "child-1", place: KNOWLTON, started: false, ...stepped(fields.agent ?? "implementor"), ...fields })

describe("a subagent starts", () => {
  test("as the role it asks for, on its model, and finishes", () =>
    run(
      Story.clock(WEDNESDAY),
      Story.when(start("implementor", { model: "anthropic/claude-opus#high", description: "implement the unit", background: true })),
      Story.then(
        started({
          asked: "implementor",
          agent: "implementor",
          reason: "kept",
          model: "anthropic/claude-opus#high",
          background: true,
          description: "implement the unit",
        }),
      ),
      Story.state(Started.make({ agent: "implementor" })),
      Story.when(FinishSubagent.make({ call, child: "child-1", status: "running" })),
      Story.then(SubagentFinished.make({ call, child: "child-1", status: "running" })),
      Story.state(Finished.make({ status: "running" })),
    ))

  test("a new start whose named model was the role's own says so: model-dropped; a follow-up keeps its reason, and both name the model dropped", () =>
    run(
      Story.clock(WEDNESDAY),
      Story.when(start("verifier", { model: "anthropic/claude-opus#medium", dropped: "anthropic/claude-opus" })),
      Story.then(started({ asked: "verifier", agent: "verifier", reason: "model-dropped", model: "anthropic/claude-opus#medium", dropped: "anthropic/claude-opus" })),
      Story.when(start(undefined, { child: "child-1", childAgent: "verifier", dropped: "anthropic/claude-opus" })),
      Story.then(started({ agent: "verifier", reason: "continued", child: "child-1", dropped: "anthropic/claude-opus" })),
    ))

  test("a worker asked at max runs at its model's default, and says it was lowered", () =>
    run(
      Story.clock(WEDNESDAY),
      Story.when(start("general", { model: "anthropic/claude-opus#max", description: "Critique the stills" })),
      Story.then(
        started({ asked: "general", agent: "worker", reason: "general", model: "anthropic/claude-opus", description: "Critique the stills", lowered: "max" }),
      ),
    ))

  test("a worker that inherits max runs at its model's default; one that inherits another effort runs as it would", () =>
    run(
      Story.clock(WEDNESDAY),
      Story.when(start(undefined, { inherited: "anthropic/claude-opus#max", description: "Check the export" })),
      Story.then(started({ agent: "worker", reason: "untyped", model: "anthropic/claude-opus", description: "Check the export", lowered: "max" })),
      Story.when(start(undefined, { inherited: "anthropic/claude-opus#high", description: "Check the export" })),
      Story.then(started({ agent: "worker", reason: "untyped", description: "Check the export" })),
    ))

  test("a worker at max runs at max for mechanical work, and a role at max runs as asked", () =>
    run(
      Story.clock(WEDNESDAY),
      Story.when(start("worker", { model: "anthropic/claude-opus#max", description: "Rename the rows", mechanical: true })),
      Story.then(started({ asked: "worker", agent: "worker", reason: "kept", model: "anthropic/claude-opus#max", description: "Rename the rows" })),
      Story.when(start("verifier", { model: "anthropic/claude-opus#max", description: "verifier deep-1 r1" })),
      Story.then(started({ asked: "verifier", agent: "verifier", reason: "kept", model: "anthropic/claude-opus#max", description: "verifier deep-1 r1" })),
      // A worker call whose step names its role runs as that role, at the effort it asked.
      Story.when(start("general", { model: "anthropic/claude-opus#max", description: "Look deep", step: { ...STEP, role: "verifier" } })),
      Story.then(started({ asked: "general", agent: "verifier", reason: "described", model: "anthropic/claude-opus#max", description: "Look deep" })),
    ))

  test("a held worker asked at max latches at its model's default", () =>
    run(
      Story.clock(WEDNESDAY),
      Story.when(
        start("general", {
          model: "anthropic/claude-opus#max",
          description: "Critique the stills",
          hold: { whose: "pool", reason: "anthropic is at 95%", retryAt: Date.parse(WEDNESDAY) + 600_000 },
        }),
      ),
      Story.then(
        latched({
          asked: "general",
          agent: "worker",
          reason: "general",
          model: "anthropic/claude-opus",
          description: "Critique the stills",
          lowered: "max",
          hold: "pace",
          whose: "pool",
          why: "anthropic is at 95%",
          opensAt: Date.parse(WEDNESDAY) + 600_000,
          recheckAt: Date.parse(WEDNESDAY) + PACE_POLL_MS,
        }),
      ),
    ))

  test("a finish the log never saw start is recorded all the same", () =>
    run(
      Story.when(FinishSubagent.make({ call, status: "error" })),
      Story.then(SubagentFinished.make({ call, status: "error" })),
      Story.state(Finished.make({ status: "error" })),
    ))

  test("a kernel cell's calls share its id, so a second start on the call is decided on its own", () =>
    run(
      Story.given(started({ asked: "implementor", agent: "implementor", reason: "kept" })),
      Story.clock(WEDNESDAY),
      Story.when(start("verifier")),
      Story.then(started({ asked: "verifier", agent: "verifier", reason: "kept" })),
      Story.state(Started.make({ agent: "verifier" })),
    ))
})

describe("the guard's routing", () => {
  test("an untyped call runs as the worker", () =>
    run(Story.clock(WEDNESDAY), Story.when(start(undefined)), Story.then(started({ agent: "worker", reason: "untyped" }))))

  test("an empty agent is untyped too, and is still what was asked", () =>
    run(Story.clock(WEDNESDAY), Story.when(start("")), Story.then(started({ asked: "", agent: "worker", reason: "untyped" }))))

  test("a general call runs as the worker", () =>
    run(
      Story.clock(WEDNESDAY),
      Story.when(start("general-purpose")),
      Story.then(started({ asked: "general-purpose", agent: "worker", reason: "general" })),
    ))

  test("a former role name runs as the role", () =>
    run(
      Story.clock(WEDNESDAY),
      Story.when(start("orchestrate-reviewer")),
      Story.then(started({ asked: "orchestrate-reviewer", agent: "verifier", reason: "renamed" })),
    ))

  test("any other agent runs as asked", () =>
    run(Story.clock(WEDNESDAY), Story.when(start("explore")), Story.then(started({ asked: "explore", agent: "explore", reason: "kept" }))))

  test("with the full-agent escape, an untyped call runs as the general agent", () =>
    run(
      Story.clock(WEDNESDAY),
      Story.when(start(undefined, { fullAgent: true })),
      Story.then(started({ agent: "general", reason: "kept" })),
    ))

  test("a follow-up naming no agent keeps its child's", () =>
    run(
      Story.clock(WEDNESDAY),
      Story.when(start(undefined, { child: "child-1", childAgent: "verifier" })),
      Story.then(started({ agent: "verifier", reason: "continued", child: "child-1" })),
    ))

  test("a follow-up asking for a general agent or the worker keeps its child's too", () =>
    run(
      Story.clock(WEDNESDAY),
      Story.when(start("general", { child: "child-1", childAgent: "verifier", description: "gate-test-disk implementor (resume)" })),
      Story.then(
        started({ asked: "general", agent: "verifier", reason: "continued", child: "child-1", description: "gate-test-disk implementor (resume)" }),
      ),
    ))

  test("a follow-up naming an agent is routed as any call", () =>
    run(
      Story.clock(WEDNESDAY),
      Story.when(start("implementor", { child: "child-1", childAgent: "worker" })),
      Story.then(started({ asked: "implementor", agent: "implementor", reason: "kept", child: "child-1" })),
    ))

  test("a follow-up whose child's agent is unknown runs as the worker, whatever its description says", () =>
    run(
      Story.clock(WEDNESDAY),
      Story.when(start("general", { child: "child-1", description: "verifier sso r3 (resume)" })),
      Story.then(started({ asked: "general", agent: "worker", reason: "general", child: "child-1", description: "verifier sso r3 (resume)" })),
    ))

  test("role work asked of a general agent runs as the role its step names, never the one its description does", () =>
    run(
      Story.clock(WEDNESDAY),
      Story.when(start("general", { description: "implementor auth r1", background: true, step: { ...STEP, role: "verifier" } })),
      Story.then(started({ asked: "general", agent: "verifier", reason: "described", background: true, description: "implementor auth r1" })),
      Story.state(Started.make({ agent: "verifier" })),
      Story.when(start("general", { description: "implementor auth r1" })),
      thenEvents(started({ asked: "general", agent: "worker", reason: "general", description: "implementor auth r1" })),
    ))

  test("a role without its step is refused, held or not, a new start and a follow-up alike", () => {
    const refused = (agent: string) =>
      new StepRefused({ agent, why: `the ${agent} needs \`step\`, the unit it works on: step: { run: "<run>", unit: "<unit>", round: <n> }. The description is only for people` })
    return run(
      Story.clock(WEDNESDAY),
      Story.when(stepless("implementor", { description: "implementor auth r1", hold: { whose: "pool", reason: "held" } })),
      Story.rejected(refused("implementor")),
      Story.when(stepless("general", { child: "child-1", childAgent: "verifier" })),
      Story.rejected(refused("verifier")),
    )
  })

  test("a step in a run that does not hold its unit is refused with the run that does", () =>
    run(
      Story.clock(WEDNESDAY),
      Story.when(start("implementor", { openIn: "ops" })),
      Story.rejected(new StepMisplaced({ unit: "auth", run: "pc", openIn: "ops" })),
    ))
})

describe("the Sabbath", () => {
  const friday = Date.parse(FRIDAY_EVENING)
  const rest = new SabbathRest({ resumesAt: resumesAt(friday, KNOWLTON)!, place: KNOWLTON })

  test("its rejection says when work resumes, in the Claude Code mod's words", () => {
    expect(rest.why).toMatch(SABBATH)
    expect(rest.why).toBe(explain(rest.resumesAt, KNOWLTON))
  })

  test("a new subagent latches until work resumes, whatever its pace says", () =>
    run(
      Story.clock(FRIDAY_EVENING),
      Story.when(start("implementor", { hold: { whose: "pool", reason: "held" }, description: "implement" })),
      Story.then(
        latched({ asked: "implementor", agent: "implementor", reason: "kept", description: "implement", hold: "sabbath", why: rest.why, opensAt: rest.resumesAt, recheckAt: rest.resumesAt }),
      ),
      Story.state(Latched.make({ agent: "implementor", opensAt: rest.resumesAt })),
    ))

  test("a follow-up is refused, not latched", () =>
    run(Story.clock(FRIDAY_EVENING), Story.when(start(undefined, { child: "child-1", childAgent: "verifier" })), Story.rejected(rest)))

  test("a latch that opens over the Sabbath latches again until work resumes", () =>
    run(
      Story.clock(FRIDAY_EVENING),
      Story.when(open()),
      Story.then(
        latched({ agent: "implementor", reason: "kept", child: "child-1", background: true, hold: "sabbath", why: rest.why, opensAt: rest.resumesAt, recheckAt: rest.resumesAt }),
      ),
    ))

  test("a running subagent's next tool call is refused", () =>
    run(
      Story.clock(FRIDAY_EVENING),
      Story.when(UseTool.make({ call, tool: "shell", inSubagent: true, place: KNOWLTON })),
      Story.rejected(rest),
    ))

  test("the main session's own tools run", () =>
    run(Story.clock(FRIDAY_EVENING), Story.when(UseTool.make({ call, tool: "shell", inSubagent: false, place: KNOWLTON })), Story.then()))

  test("on a weekday a subagent's tools run", () =>
    run(Story.clock(WEDNESDAY), Story.when(UseTool.make({ call, tool: "shell", inSubagent: true, place: KNOWLTON })), Story.then()))
})

describe("the pace", () => {
  const now = Date.parse(WEDNESDAY)
  const region = "go refuses glm-5 from this host's region; no login or wait changes that; use another model or another host"

  test("a hold no wait opens (the model unavailable from this host's region) refuses a start at once, in the pool's words: no latch", () =>
    run(
      Story.clock(now),
      Story.when(start("implementor", { model: "go/glm-5", hold: { whose: "pool", reason: region, retryAt: now + 86_400_000, never: true } })),
      Story.rejected(new NeverStarts({ reason: region, model: "go/glm-5" })),
    ))

  test("a follow-up on such a model is refused too, not latched on its child", () =>
    run(
      Story.clock(now),
      Story.when(start("general", { child: "child-1", childAgent: "worker", hold: { whose: "pool", reason: region, never: true } })),
      Story.rejected(new NeverStarts({ reason: region })),
    ))

  test("the pool's hold latches a new agent until the time it names, asked again every two minutes", () =>
    run(
      Story.clock(now),
      Story.when(start("implementor", { hold: { whose: "pool", reason: "all pool accounts are held", retryAt: now + 300_000 } })),
      Story.then(
        latched({
          asked: "implementor",
          agent: "implementor",
          reason: "kept",
          hold: "pace",
          whose: "pool",
          why: "all pool accounts are held",
          opensAt: now + 300_000,
          recheckAt: now + PACE_POLL_MS,
        }),
      ),
    ))

  test("the Codex account's hold, past its time, opens in a second", () =>
    run(
      Story.clock(now),
      Story.when(start("implementor", { hold: { whose: "codex", reason: "weekly pace", retryAt: now - 5_000 } })),
      Story.then(
        latched({ asked: "implementor", agent: "implementor", reason: "kept", hold: "pace", whose: "codex", why: "weekly pace", opensAt: now + 1_000, recheckAt: now + 1_000 }),
      ),
    ))

  test("a hold that names no time opens in a minute", () =>
    run(
      Story.clock(now),
      Story.when(start(undefined, { hold: { whose: "pool", reason: "no room" } })),
      Story.then(latched({ agent: "worker", reason: "untyped", hold: "pace", whose: "pool", why: "no room", opensAt: now + 60_000, recheckAt: now + 60_000 })),
    ))
})

describe("a latch", () => {
  const now = Date.parse(WEDNESDAY)

  test("still held when it opens, it latches again with the new reason and time", () =>
    run(
      Story.clock(now),
      Story.when(open({ model: "anthropic/claude-opus#high", hold: { whose: "pool", reason: "anthropic is at 95%", retryAt: now + 900_000 } })),
      Story.then(
        latched({
          agent: "implementor",
          reason: "kept",
          model: "anthropic/claude-opus#high",
          child: "child-1",
          background: true,
          hold: "pace",
          whose: "pool",
          why: "anthropic is at 95%",
          opensAt: now + 900_000,
          recheckAt: now + PACE_POLL_MS,
        }),
      ),
    ))

  test("admitted when it opens, it starts on its child in the background", () =>
    run(
      Story.clock(now),
      Story.when(open({ model: "anthropic/claude-opus#high", description: "implement the unit" })),
      Story.then(started({ agent: "implementor", reason: "kept", model: "anthropic/claude-opus#high", child: "child-1", background: true, description: "implement the unit" })),
      Story.state(Started.make({ agent: "implementor" })),
    ))

  test("a child that already ran starts nothing again", () => run(Story.clock(now), Story.when(open({ started: true })), Story.then()))

  test("a follow-up to a child still latched is refused, with when it opens", () =>
    run(
      Story.clock(now),
      Story.when(start("implementor", { child: "child-1", childLatched: now + 300_000 })),
      Story.rejected(new StillLatched({ child: "child-1", opensAt: now + 300_000 })),
    ))
})

describe("a held start latches on its own model", () => {
  const now = Date.parse(WEDNESDAY)
  const OPUS = "anthropic/claude-opus#medium"
  const SOL = "openai/gpt-sol#medium"
  const poolHold = { whose: "pool" as const, reason: "anthropic is at 95%", retryAt: now + 900_000 }

  test("the pool admits it: it starts on Opus", () =>
    run(
      Story.clock(now),
      Story.when(start("verifier", { model: OPUS })),
      Story.then(started({ asked: "verifier", agent: "verifier", reason: "kept", model: OPUS })),
    ))

  test("the pool holds Opus: it latches on Opus until the hold opens", () =>
    run(
      Story.clock(now),
      Story.when(start("implementor", { model: OPUS, hold: poolHold, description: "implementor sso r1" })),
      Story.then(
        latched({
          asked: "implementor",
          agent: "implementor",
          reason: "kept",
          model: OPUS,
          description: "implementor sso r1",
          hold: "pace",
          whose: "pool",
          why: "anthropic is at 95%",
          opensAt: now + 900_000,
          recheckAt: now + PACE_POLL_MS,
        }),
      ),
    ))

  test("over the Sabbath it latches on Opus until work resumes", () => {
    const friday = Date.parse(FRIDAY_EVENING)
    const rest = new SabbathRest({ resumesAt: resumesAt(friday, KNOWLTON)!, place: KNOWLTON })
    return run(
      Story.clock(friday),
      Story.when(start("implementor", { model: OPUS, hold: poolHold })),
      Story.then(latched({ asked: "implementor", agent: "implementor", reason: "kept", model: OPUS, hold: "sabbath", why: rest.why, opensAt: rest.resumesAt, recheckAt: rest.resumesAt })),
    )
  })

  test("a follow-up the pace holds makes no new agent: it latches on its own child until it opens", () =>
    run(
      Story.clock(now),
      Story.when(start("implementor", { child: "child-1", hold: poolHold })),
      thenEvents(latched({ asked: "implementor", agent: "implementor", reason: "kept", child: "child-1", hold: "pace", whose: "pool", why: "anthropic is at 95%", opensAt: now + 900_000, recheckAt: now + PACE_POLL_MS })),
    ))

  test("a held follow-up whose pace names no time opens a minute from now", () =>
    run(
      Story.clock(now),
      Story.when(start("implementor", { child: "child-1", hold: { whose: "pool", reason: "over pace" } })),
      thenEvents(latched({ asked: "implementor", agent: "implementor", reason: "kept", child: "child-1", hold: "pace", whose: "pool", why: "over pace", opensAt: now + 60_000, recheckAt: now + 60_000 })),
    ))

  test("a held follow-up whose pace names a time already past opens a second from now", () =>
    run(
      Story.clock(now),
      Story.when(start("implementor", { child: "child-1", hold: { whose: "pool", reason: "over pace", retryAt: now - 5_000 } })),
      thenEvents(latched({ asked: "implementor", agent: "implementor", reason: "kept", child: "child-1", hold: "pace", whose: "pool", why: "over pace", opensAt: now + 1_000, recheckAt: now + 1_000 })),
    ))

  test("a latch opens on its model", () =>
    run(
      Story.clock(now),
      Story.when(open({ model: OPUS })),
      Story.then(started({ agent: "implementor", reason: "kept", model: OPUS, child: "child-1", background: true })),
    ))

  /** A held agent's two decisions, a new start and a latch's open, each with the fields its event carries. */
  const heldOn = (agent: string) => [
    { command: start(agent, { model: OPUS, hold: poolHold }), fields: { asked: agent, ...routeOf(start(agent)) } },
    { command: open({ agent, model: OPUS, hold: poolHold }), fields: { agent, reason: "kept" as const, child: "child-1", background: true as const } },
  ]
  const cases = ["verifier", "implementor", "orchestrate-implementor", "worker", "general", "explore", "build", ""].flatMap((agent) =>
    heldOn(agent).map(({ command, fields }) => ({
      command,
      event: latched({ ...fields, model: OPUS, hold: "pace", whose: "pool", why: poolHold.reason, opensAt: now + 900_000, recheckAt: now + PACE_POLL_MS }),
    })),
  )

  test("every held agent latches on its own model, on start or open: no role falls back", () =>
    run(Story.clock(now), ...cases.map(({ command }) => Story.when(command)), Story.then(...cases.map(({ event }) => event))))

  test("Codex never implements: an implementor start on a Codex model is refused", () =>
    run(Story.clock(now), Story.when(start("implementor", { model: SOL, codex: SOL })), Story.rejected(new CodexNeverImplements({ agent: "implementor", model: SOL }))))
})
