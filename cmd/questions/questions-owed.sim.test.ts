// A question work waits on is asked again every day until it is answered, and cannot quietly close (memory plan, row
// M2). On the simulated host at a few seeds, a root session asks the owner with `ask_user_async` and names the
// question in a needs-you queue item, so work waits on it. Then:
// - the closes that are not an answer leave it open: the owner's dismissal from the tray is refused, asking the same
//   question again opens a second one beside it, and asks past the cap drop only questions nothing waits on;
// - the due pass puts it to the owner again exactly once per REASK_MS (24 h): never before, once within PASS_EVERY
//   after, each time one line to the asking session;
// - a server restart neither asks it early nor twice: when it was last put is kept on the question;
// - never during the rest: a question due in it is put again once, after the rest ends;
// - a source of what waits that does not answer (the queue RPC hangs) puts nothing again that pass, and says which in
//   one debug line.
import { Array as Arr, Effect, Option, Schema } from "effect"
import { REASK_MS, rest } from "@dotfiles/opencode-questions/model"
import { MAX_OPEN, QUESTIONS } from "@dotfiles/opencode-questions/question"
import * as Plugins from "../../sim/plugins.ts"
import { plain } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/questions/questions-owed.sim.test.ts")

const DIRECTORY = "/scratch/owed"
const QUEUE_ID = "dotfiles-opencode.queue"
const MINUTE = 60_000
/** How often the due pass runs (cmd/questions/server.ts PASS_EVERY), and a minute's slack. */
const PASS = 11 * MINUTE
/** A Monday afternoon in Knowlton: two days on from it never meet the rest. */
const MONDAY = Date.parse("2026-12-07T15:00:00Z")

/** The line the asker gets when its question is put to the owner again. */
const Reasked = Schema.Struct({ metadata: Schema.Struct({ source: Schema.Literal("questions"), reasked: Schema.Struct({ id: Schema.String, asks: Schema.Number }) }) })
const Open = Schema.Struct({ questions: Schema.Array(Schema.Struct({ sessionID: Schema.String, id: Schema.String })) })

/**
 * Each re-ask line `sessionID` holds, as `<id> #<asks>`: in its messages, or still in its inbox (the line does not
 * wake the session, so it waits there for its next turn).
 */
const reasksOf = (world: World.World, sessionID: string) => {
  const waiting = Option.match(Option.fromUndefinedOr(world.sessions.get(sessionID)), { onNone: () => [], onSome: (session) => [...session.inbox] })
  return [...world.messages(sessionID).map(plain), ...waiting].flatMap((line) =>
    Option.toArray(Option.map(Schema.decodeUnknownOption(Reasked)(line), (each) => `${each.metadata.reasked.id} #${each.metadata.reasked.asks}`)),
  )
}

/** The owner's open questions of `sessionID`, by id. */
const openIn = (world: World.World, sessionID: string) =>
  Effect.map(world.rpc(QUESTIONS.id, "open", { sessionIDs: [sessionID] }), (open) => Schema.decodeUnknownSync(Open)(open).questions.map((question) => question.id))

/** A world with the questions and the queue plugins, a root session that asked q1 and a queue item that waits on it. */
const owedWorld = (seed: number, start: number) =>
  Effect.gen(function* () {
    const world = World.make({ seed, start, script: () => World.say("ok") })
    yield* world.load(Plugins.queue(), { directory: DIRECTORY })
    yield* world.load(Plugins.questions, { directory: DIRECTORY })
    // The digest the questions go to, so its relay holds nothing.
    yield* world.load(Plugins.digest(), { directory: DIRECTORY })
    const root = yield* world.session(DIRECTORY, { title: "owed root" })
    const asked = yield* world.tool(root, "ask_user_async", { questions: [{ question: "Start units 2-7?", assume: "wait" }] })
    const named = yield* world.tool(root, "queue", { upsert: [{ id: "go", text: "Start units 2-7", state: "needs-you", ask: "q1" }] })
    return { world, root, refused: [asked, named].flatMap((answer) => Arr.filter([answer.output], () => answer.error === true)) }
  })

seeded("a question work waits on stays open through a dismissal, a later ask and the cap, and is put again once after a day, a restart neither early nor twice", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, root, refused } = yield* owedWorld(seed, MONDAY)
    expect(refused).toEqual([])
    // The closes that are not an answer: the tray's dismissal, the same question again, asks past the cap.
    yield* world.rpc(QUESTIONS.id, "dismiss", { sessionID: root, id: "q1" })
    yield* world.tool(root, "ask_user_async", { questions: [{ question: "Start units 2-7?", assume: "wait" }] })
    for (let index = 0; index < MAX_OPEN; index++) yield* world.tool(root, "ask_user_async", { questions: [{ question: `Filler ${index}?`, assume: "no" }] })
    expect(yield* openIn(world, root)).toContain("q1")
    expect(reasksOf(world, root)).toEqual([])
    // A restart half a day on does not ask early: not before REASK_MS; once within a pass after it.
    yield* world.advance(12 * 3_600_000)
    yield* world.restart
    yield* world.advance(REASK_MS - 12 * 3_600_000 - MINUTE)
    expect(reasksOf(world, root)).toEqual([])
    yield* world.advance(MINUTE + PASS)
    expect(reasksOf(world, root)).toEqual(["q1 #2"])
    const seen = world.elapsed()
    // A restart right after it does not ask twice, nor do the passes after it, that day.
    yield* world.restart
    yield* world.advance(3 * PASS)
    expect(reasksOf(world, root)).toEqual(["q1 #2"])
    // Once the next day: not before two days from the ask, by a pass after a day from the last.
    yield* world.advance(2 * REASK_MS - MINUTE - world.elapsed())
    expect(reasksOf(world, root)).toEqual(["q1 #2"])
    yield* world.advance(seen + REASK_MS + PASS - world.elapsed())
    expect(reasksOf(world, root)).toEqual(["q1 #2", "q1 #3"])
    expect(yield* openIn(world, root)).toContain("q1")
  }),
)

seeded("a question due during the rest is put again once, after it ends, and never in it", ({ seed, expect }) =>
  Effect.gen(function* () {
    // Asked twelve hours before the rest starts: due twelve hours into it.
    const next = rest(MONDAY)
    const start = Math.round(next.start) - 12 * 3_600_000
    const { world, root, refused } = yield* owedWorld(seed, start)
    expect(refused).toEqual([])
    yield* world.advance(Math.round(next.end) - start - MINUTE)
    expect(reasksOf(world, root)).toEqual([])
    yield* world.advance(MINUTE + PASS)
    expect(reasksOf(world, root)).toEqual(["q1 #2"])
    // Not again until a day after that.
    yield* world.advance(REASK_MS - 2 * PASS)
    expect(reasksOf(world, root)).toEqual(["q1 #2"])
  }),
)

seeded("a queue that does not answer puts nothing again that pass, and the debug line names it", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, root, refused } = yield* owedWorld(seed, MONDAY)
    expect(refused).toEqual([])
    yield* world.rpcFault(QUEUE_ID, "get", "hang")
    yield* world.advance(REASK_MS + PASS)
    expect(reasksOf(world, root)).toEqual([])
    expect(world.logs().filter((line) => line.message.includes("the due pass put nothing again: the queue did not answer")).length).toBeGreaterThan(0)
    expect(yield* openIn(world, root)).toContain("q1")
    // The queue answers again: the next pass puts it.
    yield* world.rpcFault(QUEUE_ID, "get", "none")
    yield* world.advance(PASS)
    expect(reasksOf(world, root)).toEqual(["q1 #2"])
  }),
)
