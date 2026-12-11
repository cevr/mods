// @reads all
// @reads-reason computed read at mods/kernel/filestore/files.ts: const info = yield* Effect.tryPromise({ try: () => stat(path), catch: unreadable })
// The blocking ask over interleavings, on the simulated host (the world of ask-world.fixture.ts): each seed plays a
// sequence of the steps that bear on a blocked ask (ask, the cell's cut, the answer, the owner's interrupt of the
// asker, its archive, the interrupt and the archive of its orchestrator, a restart, a withdrawal), and after every
// step the world must hold:
//   (a) the asker runs (blocked, or held at its idle) only while it has a question some live session can answer;
//   (c) no ask_orchestrator handle of the asker stays Open once its question is gone;
// and at the end, once every answerable question was answered:
//   (b) the asker's parent got exactly one report for each execution of it that ended (a restart's ends none).
import { expect } from "bun:test"
import { Effect, Option, Schema } from "effect"
import { QUESTIONS } from "@dotfiles/opencode-questions/question"
import { WAIT_MS } from "@dotfiles/opencode-kernel/waiting"
import { ASK_AGAIN, boot } from "./ask-world.fixture.ts"
import { below, generator } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"

const { seeded } = simulationRunner("cmd/orchestrate/ask-interleavings.sim.test.ts")

const STEPS = ["ask", "cut", "answer", "interruptAsker", "archiveAsker", "interruptOrchestrator", "archiveOrchestrator", "restart", "withdraw"] as const
type Step = (typeof STEPS)[number]

/** The seed's sequence: 4 to 8 steps. */
const stepsOf = (seed: number): ReadonlyArray<Step> => {
  const random = generator(`ask-interleavings:${seed}`)
  return Array.from({ length: 4 + below(random, 5) }, () => STEPS[below(random, STEPS.length)]!)
}

/** Time for a step's effects to land: a model reply, the hold's read once a second, a letter's window. */
const SETTLE = 10_000

const Line = Schema.Struct({ kind: Schema.String, type: Schema.optional(Schema.String), childID: Schema.optional(Schema.String), data: Schema.optional(Schema.Struct({ sessionID: Schema.optional(Schema.String), reason: Schema.optional(Schema.String) })) })
const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(Line))

seeded("H2: over interleavings of the ask's steps, a held asker always has a live answerer, no ask handle outlives its question, and each execution reports once", ({ seed }) =>
  Effect.gen(function* () {
    const { world, root, worker, held, answerAll, handles, stop, running } = yield* boot(seed)
    const archived = new Set<string>()
    const steps = stepsOf(seed)
    const play = (step: Step): Effect.Effect<unknown, unknown> => {
      if (step === "ask") return Effect.when(world.prompt(worker, ASK_AGAIN), Effect.sync(() => !archived.has(worker)))
      if (step === "cut") return world.advance(WAIT_MS + 5_000)
      if (step === "answer") return answerAll.pipe(Effect.ignore)
      if (step === "interruptAsker") return stop(worker)
      if (step === "archiveAsker") return world.archive(worker).pipe(Effect.tap(() => Effect.sync(() => archived.add(worker))))
      if (step === "interruptOrchestrator") return stop(root)
      if (step === "archiveOrchestrator") return world.archive(root).pipe(Effect.tap(() => Effect.sync(() => archived.add(root))))
      if (step === "restart") return Effect.andThen(world.down, world.up)
      return Effect.flatMap(held(), (ids) => Effect.when(world.rpc(QUESTIONS.id, "put", { sessionID: worker, to: root, nudge: "", withdraw: [...ids] }), Effect.succeed(ids.length > 0)))
    }
    const check = (after: string) =>
      Effect.gen(function* () {
        const open = yield* held()
        const answerable = open.length > 0 && !archived.has(root)
        // (a) Running only while blocked on a question a live session can answer.
        expect({ after, running: running(worker) && !answerable }).toEqual({ after, running: false })
        // (c) No ask handle left Open with its question gone.
        const kept = (yield* handles).filter((handle) => handle.tool === "ask_orchestrator" && handle.state === "Open")
        expect({ after, kept: kept.filter(() => open.length === 0).length }).toEqual({ after, kept: 0 })
      })
    for (const [at, step] of steps.entries()) {
      yield* play(step).pipe(Effect.ignore)
      yield* world.advance(SETTLE)
      yield* check(`${steps.slice(0, at + 1).join(" → ")}`)
    }
    // The end: every answerable question answered, and time for its work to end.
    yield* answerAll.pipe(Effect.ignore)
    yield* world.advance(5 * 60_000)
    yield* check(`${steps.join(" → ")} → answered`)
    // (b) One report per execution of the asker that ended (an owner's stop included; a restart's cut ends none).
    const lines = world.trace().split("\n").flatMap((line) => Option.toArray(decodeLine(line)))
    const ended = lines.filter((line) => line.kind === "event" && line.data?.sessionID === worker && (line.type === "session.execution.succeeded" || line.type === "session.execution.failed" || (line.type === "session.execution.interrupted" && line.data.reason === "user"))).length
    const reported = lines.filter((line) => line.kind === "subagent-report" && line.childID === worker).length
    expect({ steps: steps.join(" → "), reported }).toEqual({ steps: steps.join(" → "), reported: ended })
  }),
)
