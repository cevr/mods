// The derived checkpoint on the simulated host (sim/world.ts), at the runner's seeds: the orchestrate plugin with its
// `checkpoint` option naming the root's agent `derived`, the questions plugin beside it. The owner asks for a row and
// the root records it as his commitment citing his turn, puts him a question, then he says more and asks a compaction.
//
// - The compaction asks the model nothing: the world's compaction reply is never asked for, so the session's summary
//   is the checkpoint the record gives.
// - It holds his directive (its id, the turn it cites and his words), the ask owed to him with when it was asked, his
//   turn no row cites word for word, and no time of the clock.
// - A root on an agent the option leaves out compacts as before: the model's summary.
import { DateTime, Effect, Match, Option } from "effect"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { scratch } from "../../tests/scratch.ts"

const { seeded } = simulationRunner("cmd/orchestrate/checkpoint.sim.test.ts")

const WORK = "/scratch/checkpoint"
/** A Wednesday afternoon, so the Sabbath holds nothing. */
const PIN = "2026-11-04T15:00:00Z"
const MODEL_SUMMARY = "## Objective\n- sim summary"
const DIRECTIVE = "ship the dock row today"
const LATER = "and keep the old tail word for word"
const QUESTION = "Deploy the dock on Friday?"
/** The option naming the root's agent (and build's) derived. */
const DERIVED = { orchestrator: "derived", build: "derived" } satisfies Readonly<Record<string, "summary" | "derived">>

const script: World.Script = (request) => {
  if (request.kind === "title") return World.say("Checkpoint fixture")
  if (request.kind === "compaction") return World.say(MODEL_SUMMARY)
  return World.say("noted")
}

/** One world under the `checkpoint` option given: a root, its directive recorded, an ask owed, then a compaction. */
const compacted = (seed: number, checkpoint: Readonly<Record<string, "summary" | "derived">>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => scratch("checkpoint-sim-")),
    (dir) =>
      Effect.gen(function* () {
        const world = World.make({ seed, start: Date.parse(PIN), script })
        const options = { now: PIN, record: `${dir.path}/record.db`, checkpoint }
        yield* world.load(Plugins.orchestrate(), { directory: WORK, options })
        yield* world.load(Plugins.questions, { directory: WORK })
        yield* world.load(Plugins.queue(), { directory: WORK })
        const root = yield* world.session(WORK)
        const idle = () => Option.exists(Option.fromUndefinedOr(world.sessions.get(root)), (session) => !session.running && session.inbox.length === 0)
        const say = (text: string) =>
          Effect.gen(function* () {
            yield* world.prompt(root, text)
            yield* world.until(idle, 60_000)
            const message = world.messages(root).findLast((each) => each.type === "user" && "text" in each && each.text === text)
            return `${root}/${message?.id ?? "none"}`
          })
        const asked = yield* say(DIRECTIVE)
        const added = yield* world.tool(root, "commitments", { action: "add", source_kind: "owner-ask", source_ref: "chat", ref: asked, parts: [{ id: "dock", title: "the dock row" }] })
        const question = yield* world.tool(root, "ask_user_async", { questions: [{ question: QUESTION, assume: "not on Friday" }] })
        const later = yield* say(LATER)
        const before = world.requests().filter((request) => request.sessionID === root && request.kind === "compaction").length
        yield* world.compact(root)
        yield* world.until(idle, 60_000)
        const summaries = world.messages(root).flatMap((message) => Match.value(message).pipe(Match.when({ type: "compaction", status: "completed" }, (done) => [done.summary]), Match.orElse(() => [])))
        const compactions = world.requests().filter((request) => request.sessionID === root && request.kind === "compaction").length - before
        return { root, asked, later, added, question, summaries, compactions, now: world.now() }
      }),
    (dir) => Effect.sync(() => dir[Symbol.dispose]()),
  )

seeded("a derived compaction asks the model nothing and keeps his directive, the ask owed him and his uncited turn", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* compacted(seed, DERIVED)
    expect(run.added).toEqual({ output: expect.stringContaining("added dock"), error: false })
    expect(run.compactions).toBe(0)
    expect(run.summaries).toHaveLength(1)
    const summary = run.summaries[0] ?? ""
    expect(summary).not.toContain(MODEL_SUMMARY)
    expect(summary).toStartWith(`Checkpoint of ${run.root}: `)
    // His directive: its id, the turn it cites, and his words as that turn holds them (not the row's title).
    expect(summary).toContain(`- dock [${run.asked}]: ${DIRECTIVE}`)
    // The ask owed to him, with when it was put (the row's own time), and his later turn word for word.
    expect(summary).toMatch(new RegExp(`- q1 \\[${run.root}:q1\\] \\(asked \\d{4}-\\d\\d-\\d\\dT[^;]+; nothing waits on it\\): ${QUESTION.replace("?", "\\?")}`))
    expect(summary).toContain(`- [${run.later}] ${LATER}`)
    // The memory ledger takes no query: its sections say so by name, never "- none"; the queue answered, empty.
    expect(summary).toContain("- UNREAD-rules : UNREAD: rules not read (this host's ledger takes no query)")
    expect(summary).toContain("- UNREAD-hand-backs : UNREAD: hand-backs not read")
    expect(summary).not.toContain("UNREAD-queue")
    // His first turn is cited by the row, so it is not repeated among the uncited.
    expect(summary).not.toContain(`- [${run.asked}] `)
    // No time of the clock: not the compaction's instant, not today's date.
    expect(summary).not.toContain(DateTime.formatIso(DateTime.makeUnsafe(run.now)))
  }),
)

seeded("a root on an agent the option leaves out compacts with the model's summary, as before", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* compacted(seed, {})
    expect(run.compactions).toBe(1)
    expect(run.summaries).toEqual([expect.stringContaining(MODEL_SUMMARY)])
  }),
)
