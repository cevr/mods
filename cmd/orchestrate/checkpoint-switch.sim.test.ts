// Checkpoint from the log, the switch (mods/log-view/SPEC.md, section "Checkpoint from the log"; law L7). The real
// plugins on the simulated host, each test at the runner's seeds; the read path is LV-3's stand-in
// (checkpoint-log-world.ts).
//
// - The option still names the model's summary: the orchestrator under { orchestrator: "summary" } compacts with one
//   model request and the model's text, and so does any other agent with the option absent (guards: both hold at main
//   and must keep holding).
// - Roll-back: a root on the orchestrator compacts derived (the option absent), then the owner names "summary" and it
//   compacts with the model, then he takes the option away and it compacts derived again. The third checkpoint is the
//   view of the whole log: it names the summary's turn as the checkpoint before it, still lists the question and the
//   queue item opened before the first, carries only his turn since the second, and one model request was made in all.
import { Effect, Option } from "effect"
import { CHAIN, linesUnder, saidUnder, SECTIONS } from "../../mods/log-view/checkpoint-laws.ts"
import { simulationRunner } from "../../sim/seed.ts"
import { scratch } from "../../tests/scratch.ts"
import { MODEL_SUMMARY, open, type Way, WORK } from "./checkpoint-log-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/checkpoint-switch.sim.test.ts")

const FIRST = "ship the dock row today"
const SECOND = "and keep its old tail"
const THIRD = "then say nothing of the pool"
const QUESTION = "Deploy the dock on Friday?"

/** One world under the option given, its record in a scratch folder that goes with the test. */
const within = <A, E>(seed: number, checkpoint: Option.Option<Readonly<Record<string, Way>>>, body: (run: Effect.Success<ReturnType<typeof open>>) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => scratch("checkpoint-switch-sim-")),
    (dir) => Effect.flatMap(open(seed, dir.path + "/record.db", checkpoint), body).pipe(Effect.scoped),
    (dir) => Effect.sync(() => dir[Symbol.dispose]()),
  )

seeded("L7 guard: the option naming summary for the orchestrator, and any other agent with the option absent, compact with the model's summary as before", ({ seed, expect }) =>
  Effect.gen(function* () {
    const named = yield* within(seed, Option.some({ orchestrator: "summary" }), (run) =>
      Effect.gen(function* () {
        const root = yield* run.world.session(WORK, { agent: "orchestrator" })
        yield* run.say(root, FIRST)
        return yield* run.compact(root)
      }),
    )
    const other = yield* within(seed, Option.none(), (run) =>
      Effect.gen(function* () {
        const root = yield* run.world.session(WORK, { agent: "orchestrator" })
        const child = yield* run.world.session(WORK, { parentID: root, agent: "worker" })
        yield* run.say(child, FIRST)
        return yield* run.compact(child)
      }),
    )
    expect([named, other].map((done) => ({ asked: done.asked, summary: done.summary }))).toEqual([
      { asked: 1, summary: MODEL_SUMMARY },
      { asked: 1, summary: MODEL_SUMMARY },
    ])
  }),
)

seeded("L7 roll-back: derived, then summary, then derived again reads right: the third names the summary before it, keeps what was open before the first, and carries only his turn since the second", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* within(seed, Option.none(), (each) =>
      Effect.gen(function* () {
        const root = yield* each.world.session(WORK, { agent: "orchestrator" })
        const said = [yield* each.say(root, FIRST)]
        yield* each.call(root, "ask_user_async", { questions: [{ question: QUESTION, assume: "not on Friday" }] })
        yield* each.call(root, "queue", { set: [{ id: "dock", text: "Ship the dock row", state: "running" }] })
        const first = yield* each.compact(root)
        yield* each.setOption(Option.some({ orchestrator: "summary" }))
        said.push(yield* each.say(root, SECOND))
        const second = yield* each.compact(root)
        yield* each.setOption(Option.none())
        said.push(yield* each.say(root, THIRD))
        const third = yield* each.compact(root)
        return { root, said, first, second, third, asks: [each.callTurn(root, "ask_user_async", QUESTION)], queues: [each.callTurn(root, "queue", "Ship the dock row")] }
      }),
    )
    const his = (text: string) => linesUnder(text, SECTIONS.turns).join("\n")
    const cite = (turn: string) => "[" + run.root + "/" + turn + "]"
    const carried = (text: string) => [FIRST, SECOND, THIRD].map((words, at) => his(text).includes(cite(run.said[at] ?? "none") + " " + words))
    const open = (text: string) => ({
      questions: saidUnder(text, SECTIONS.questions, run.root).map((line) => ({ row: line.row, cited: line.cites.length > 0 && line.cites.every((turn) => run.asks.includes(turn)) })),
      queue: saidUnder(text, SECTIONS.queue, run.root).map((line) => ({ row: line.row, cited: line.cites.length > 0 && line.cites.every((turn) => run.queues.includes(turn)) })),
    })
    const rows = { questions: [{ row: "question:q1", cited: true }], queue: [{ row: "queue:dock", cited: true }] }
    expect({
      asked: [run.first.asked, run.second.asked, run.third.asked],
      second: run.second.summary,
      chains: [run.first.summary.split("\n")[1], run.third.summary.split("\n")[1]],
      open: [open(run.first.summary), open(run.third.summary)],
      carried: [carried(run.first.summary), carried(run.third.summary)],
      model: [run.first.summary, run.third.summary].map((text) => text.includes(MODEL_SUMMARY)),
    }).toEqual({
      asked: [0, 1, 0],
      second: MODEL_SUMMARY,
      chains: [CHAIN + "none", CHAIN + cite(run.second.turn)],
      open: [rows, rows],
      carried: [
        [true, false, false],
        [false, false, true],
      ],
      model: [false, false],
    })
  }),
)
