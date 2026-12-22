// Checkpoint from the log, at the plugins (mods/log-view/SPEC.md, section "Checkpoint from the log"; laws L1, L2,
// L3, L5 and L7's default). The real plugins on the simulated host, each test at the runner's seeds; the read path is
// LV-3's stand-in (checkpoint-log-world.ts).
//
// A root on the orchestrator, the checkpoint option ABSENT: he says two things, the root sets a queue of two items and
// ends one, asks him two questions and withdraws one, then the owner's /compact runs.
//
// - The compaction asks the model nothing (L5, L7: derived is the orchestrator's default) and its checkpoint is the
//   view of the root's log: the open question and the queue item not done, each citing a turn of a call whose record
//   names it; the ended ones not listed; his turns word for word (L2, L3).
// - The same with the questions and the queue stores failing or never answering: the same folded sections, since no
//   store is on their path (L1).
// - With the log's records unreadable (the raw read never answers) the hook still answers, in the budget, each folded
//   section UNREAD, and his turns still carried from the host's own messages (L5, L3).
import { Effect, Option } from "effect"
import { BUDGET_MS } from "./checkpoint-rows.ts"
import { CHAIN, linesUnder, LOG_SECTIONS, NONE, OPENING, saidUnder, SECTIONS, STORE_LABEL, UNREAD } from "../../mods/log-view/checkpoint-laws.ts"
import { RAW } from "../../mods/log-view/scanner.ts"
import { QUESTIONS } from "../../mods/questions/question.ts"
import { QUEUE } from "../../mods/queue/queue.ts"
import { simulationRunner } from "../../sim/seed.ts"
import { scratch } from "../../tests/scratch.ts"
import { MODEL_SUMMARY, open, WORK } from "./checkpoint-log-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/checkpoint-log.sim.test.ts")

const DIRECTIVE = "ship the dock row today\nand keep its old tail"
const LATER = "and say nothing of the pool"
const OPEN_QUESTION = "Deploy the dock on Friday?"
const WITHDRAWN_QUESTION = "Rename the dock first?"

/** A root with his turns, a queue and questions in its log, compacted; faults() runs just before the /compact. */
const compacted = (seed: number, faults: (world: Effect.Success<ReturnType<typeof open>>) => Effect.Effect<void>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => scratch("checkpoint-log-sim-")),
    (dir) =>
      Effect.gen(function* () {
        const run = yield* open(seed, dir.path + "/record.db", Option.none())
        const root = yield* run.world.session(WORK, { agent: "orchestrator" })
        const directive = yield* run.say(root, DIRECTIVE)
        yield* run.call(root, "queue", { set: [{ id: "build", text: "Compile the bundle", state: "running" }, { id: "dock", text: "Ship the dock row", state: "waiting", after: ["build"] }] })
        yield* run.call(root, "ask_user_async", { questions: [{ question: OPEN_QUESTION, assume: "not on Friday" }] })
        yield* run.call(root, "ask_user_async", { questions: [{ question: WITHDRAWN_QUESTION, assume: "no" }] })
        yield* run.call(root, "ask_user_async", { withdraw: ["q2"] })
        yield* run.call(root, "queue", { upsert: [{ id: "build", state: "done" }] })
        const later = yield* run.say(root, LATER)
        yield* faults(run)
        const done = yield* run.compact(root)
        return {
          root,
          directive,
          later,
          ...done,
          turns: run.turnIds(root),
          asked: done.asked,
          questionTurns: [run.callTurn(root, "ask_user_async", OPEN_QUESTION), run.callTurn(root, "ask_user_async", WITHDRAWN_QUESTION), run.callTurn(root, "ask_user_async", "withdraw")],
          queueTurns: [run.callTurn(root, "queue", "Compile the bundle"), run.callTurn(root, "queue", '"done"')],
        }
      }).pipe(Effect.scoped),
    (dir) => Effect.sync(() => dir[Symbol.dispose]()),
  )

/** What a law reads of a checkpoint: its opening, each folded section's rows with the turns they cite, his turns. */
const readOf = (run: Effect.Success<ReturnType<typeof compacted>>) => {
  const lines = run.summary.split("\n")
  const his = linesUnder(run.summary, SECTIONS.turns).join("\n")
  return {
    asked: run.asked,
    model: run.summary.includes(MODEL_SUMMARY),
    opening: OPENING.map((part) => (lines[0] ?? "").includes(part)),
    chain: lines[1] ?? "",
    questions: saidUnder(run.summary, SECTIONS.questions, run.root).map((line) => ({ row: line.row, cited: line.cites.length > 0 && line.cites.every((turn) => run.questionTurns.includes(turn)) })),
    questionWords: linesUnder(run.summary, SECTIONS.questions).map((line) => [line.includes(OPEN_QUESTION), line.includes(WITHDRAWN_QUESTION)]),
    queue: saidUnder(run.summary, SECTIONS.queue, run.root).map((line) => ({ row: line.row, cited: line.cites.length > 0 && line.cites.every((turn) => run.queueTurns.includes(turn)) })),
    queueWords: linesUnder(run.summary, SECTIONS.queue).map((line) => [line.includes("Ship the dock row"), line.includes("Compile the bundle")]),
    his: [his.includes("[" + run.root + "/" + run.directive + "] " + DIRECTIVE), his.includes("[" + run.root + "/" + run.later + "] " + LATER)],
    unread: LOG_SECTIONS.flatMap((heading) => linesUnder(run.summary, heading).filter((line) => line.startsWith(UNREAD))),
  }
}

const WANTED = {
  asked: 0,
  model: false,
  opening: [true, true],
  chain: CHAIN + "none",
  questions: [{ row: "question:q1", cited: true }],
  questionWords: [[true, false]],
  queue: [{ row: "queue:dock", cited: true }],
  queueWords: [[true, false]],
  his: [true, true],
  unread: [],
}

seeded("L7 L2 L3: with the option absent the orchestrator's compaction asks the model nothing, and its checkpoint is the view of its log", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* compacted(seed, () => Effect.void)
    expect(readOf(run)).toEqual(WANTED)
    // Every reference in the text opens a turn of this session's log, and a section read from a store says so.
    const cited = [...run.summary.matchAll(new RegExp("\\[" + run.root + "/([^\\]\\s]+)\\]", "g"))].map((match) => String(match[1]))
    expect(cited.filter((turn) => !run.turns.has(turn))).toEqual([])
    expect(run.summary.split("\n").filter((line) => line.startsWith("## ") && /commitment|rule|hand-back|automation|wake/i.test(line) && !line.endsWith(STORE_LABEL))).toEqual([])
  }),
)

seeded("L1: with the questions and the queue stores failing or never answering the folded sections are the same: no store is on their path", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* compacted(seed, (each) => each.world.rpcFault(QUESTIONS.id, "open", "die").pipe(Effect.andThen(each.world.rpcFault(QUEUE.id, "get", "hang"))))
    expect(readOf(run)).toEqual(WANTED)
  }),
)

seeded("L5 L3: with the log's records unreadable the hook still answers within its budget, asks the model nothing, every folded section stands UNREAD, and his turns are still carried", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* compacted(seed, (each) => each.world.rpcFault(RAW.id, "sessionReadRaw", "hang"))
    expect({
      asked: run.asked,
      model: run.summary.includes(MODEL_SUMMARY),
      opening: OPENING.map((part) => (run.summary.split("\n")[0] ?? "").includes(part)),
      sections: LOG_SECTIONS.map((heading) => linesUnder(run.summary, heading).map((line) => line.startsWith(UNREAD) && line !== NONE)),
      his: readOf(run).his,
      inBudget: run.took <= BUDGET_MS + 1_000,
    }).toEqual({ asked: 0, model: false, opening: [true, true], sections: LOG_SECTIONS.map(() => [true]), his: [true, true], inBudget: true })
  }),
)

seeded("a second compaction reads the turns since the first, not the session: what the first turns opened is still listed, citing its turn", ({ seed, expect }) =>
  Effect.acquireUseRelease(
    Effect.sync(() => scratch("checkpoint-log-sim-")),
    (dir) =>
      Effect.gen(function* () {
        const run = yield* open(seed, dir.path + "/record.db", Option.none())
        const root = yield* run.world.session(WORK, { agent: "orchestrator" })
        yield* run.call(root, "queue", { set: [{ id: "dock", text: "Ship the dock row", state: "running" }] })
        yield* Effect.forEach(Array.from({ length: 20 }, (_, at) => "turn " + at), (text) => run.say(root, text), { discard: true })
        yield* run.compact(root)
        const before = run.turnIds(root).size
        yield* run.say(root, LATER)
        const read = run.fork.cost.rows
        const second = yield* run.compact(root)
        expect({
          queue: saidUnder(second.summary, SECTIONS.queue, root),
          fewer: run.fork.cost.rows - read < before / 2,
          unread: LOG_SECTIONS.flatMap((heading) => linesUnder(second.summary, heading).filter((line) => line.startsWith(UNREAD))),
        }).toEqual({ queue: [{ row: "queue:dock", cites: [run.callTurn(root, "queue", "Ship the dock row")] }], fewer: true, unread: [] })
      }).pipe(Effect.scoped),
    (dir) => Effect.sync(() => dir[Symbol.dispose]()),
  ),
)
