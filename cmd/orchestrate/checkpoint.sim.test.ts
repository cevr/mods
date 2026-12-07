// The derived checkpoint on the simulated host (sim/world.ts), at the runner's seeds: the orchestrate plugin with its
// `checkpoint` option naming the root's agent `derived`, the questions plugin beside it and NO memory plugin, so no
// read of the log's records. The owner asks for a row and the root records it as his commitment citing his turn, puts
// him a question, then he says more and asks a compaction. The text's grammar is the view's
// (mods/log-view/checkpoint-laws.ts; SPEC.md, section "Checkpoint from the log"); the same on a host whose log reads
// is checkpoint-log.sim.test.ts.
//
// - The compaction asks the model nothing: the world's compaction reply is never asked for, so the session's summary
//   is the checkpoint.
// - It holds his directive (its id, the turn it cites and his words) under a heading that says its store was read,
//   his turns word for word, each folded section UNREAD (the records did not read), the ledger's sections UNREAD
//   under their label, and no time of the clock.
// - A root on an agent the option names `summary` compacts as before: the model's summary.
import { DateTime, Effect, Match, Option } from "effect"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { scratch } from "../../tests/scratch.ts"
import { headingsOf, linesUnder, LOG_SECTIONS, SECTIONS, STORE_LABEL, UNREAD } from "../../mods/log-view/checkpoint-laws.ts"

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

seeded("a derived compaction asks the model nothing and keeps his directive under its store's label and his turns word for word; with no read of the log's records on this host every folded section stands UNREAD", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* compacted(seed, DERIVED)
    expect(run.added).toEqual({ output: expect.stringContaining("added dock"), error: false })
    expect(run.compactions).toBe(0)
    expect(run.summaries).toHaveLength(1)
    const summary = run.summaries[0] ?? ""
    expect(summary).not.toContain(MODEL_SUMMARY)
    expect(summary).toStartWith(`Checkpoint of ${run.root}`)
    const stored = headingsOf(summary).filter((heading) => heading.endsWith(STORE_LABEL))
    // His directive: its id, the turn it cites, and his words as that turn holds them (not the row's title), in a
    // section that says it was read from its store: no fold gives the commitments yet.
    expect(stored.filter((heading) => linesUnder(summary, heading).some((line) => line.startsWith(`- dock [${run.asked}]: ${DIRECTIVE}`)))).toHaveLength(1)
    // His turns since the checkpoint before, each word for word, citing itself.
    expect(linesUnder(summary, SECTIONS.turns).join("\n")).toContain(`- [${run.asked}] ${DIRECTIVE}`)
    expect(linesUnder(summary, SECTIONS.turns).join("\n")).toContain(`- [${run.later}] ${LATER}`)
    // This host has no read of the log's records (no memory plugin): each folded section says so, never "- none".
    expect(LOG_SECTIONS.map((heading) => linesUnder(summary, heading).map((line) => line.startsWith(UNREAD)))).toEqual(LOG_SECTIONS.map(() => [true]))
    // The memory ledger takes no query: the rules and the hand-backs, read from it, stand UNREAD under their label.
    const unreadStored = (named: RegExp) => stored.filter((heading) => named.test(heading)).map((heading) => linesUnder(summary, heading).map((line) => line.startsWith(UNREAD)))
    expect({ rules: unreadStored(/rule/i), handBacks: unreadStored(/hand-back/i) }).toEqual({ rules: [[true]], handBacks: [[true]] })
    // No time of the clock: not the compaction's instant, not today's date.
    expect(summary).not.toContain(DateTime.formatIso(DateTime.makeUnsafe(run.now)))
    expect(summary).not.toContain(PIN.slice(0, 10))
  }),
)

seeded("a root on an agent the option names summary compacts with the model's summary, as before", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* compacted(seed, { orchestrator: "summary", build: "summary" })
    expect(run.compactions).toBe(1)
    expect(run.summaries).toEqual([expect.stringContaining(MODEL_SUMMARY)])
  }),
)
