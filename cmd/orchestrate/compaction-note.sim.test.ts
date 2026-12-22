// What the model is sent after a root's compactions, at the runner's seeds: the real orchestrate, status, queue,
// questions and memory plugins on the simulated host, whose compactions keep the recent turns as the fork's do
// (sim/host.ts `compactionTail`). The root, on the orchestrator (its checkpoint the view of its log), starts a step,
// sets a queue of 0 to 30 items under a run of 0 to 40 units, and compacts 1 to 3 times; before each compaction it is
// idle, hears him, writes its queue again or reads its status, and the next may start while the note before is on its way.
//
// - The request after the last compaction holds each queue item's text and each unit's line at most once, exactly one
//   ledger and one status, and no line of an earlier checkpoint or note that the newest ones do not say.
// - The queue is never lost: each item stands in the request, or is counted by the part that is cut.
// - The turns the checkpoint replaced still open: it names the read, and the checkpoint before it.
// - The run's own steps are a behaviour of mods/orchestrate/CompactionNote.tla.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Effect, Match, Option, Schema } from "effect"
import type { Observation } from "everystate"
import { COMPACTED_DESCRIPTION, REREAD } from "@dotfiles/opencode-orchestrate/tools"
import { LEDGER_HEADING } from "@dotfiles/opencode-orchestrate/ledger"
import { CHAIN, OPENING } from "../../mods/log-view/checkpoint-laws.ts"
import { RAW } from "../../mods/log-view/scanner.ts"
import * as Plugins from "../../sim/plugins.ts"
import { type Seeded, simulationRunner } from "../../sim/seed.ts"
import { scratch } from "../../tests/scratch.ts"
import { conformTo } from "../../tests/spec-trace.ts"
import { open, PIN, WORK } from "./checkpoint-log-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/compaction-note.sim.test.ts")

/** What the fork's hosts keep beside a summary (core session/compaction.ts, `keep`). */
const KEEP_TOKENS = 15_000
const AFTER = "what is next?"

const two = (n: number) => String(n).padStart(2, "0")
const itemText = (n: number) => `Queue row ${two(n)} of the fixture ledger`
const unitLine = (n: number) => `- u${two(n)}: `
const times = (text: string, part: string) => text.split(part).length - 1

/** What the root does before a compaction. */
const BEFORE = ["idle", "his turn", "queue written again", "status read"] as const

/** The seed's plan: how many items, units and compactions, what comes before each, and whether it waits for the note before. */
const planOf = (seed: number) => {
  let state = seed * 7_919
  const below = (count: number) => {
    state = (state * 48_271 + 11) % 2_147_483_647
    return state % count
  }
  const items = below(31)
  const units = below(41)
  const compactions = 1 + below(3)
  return { items, units, rounds: Array.from({ length: compactions }, () => ({ before: BEFORE[below(BEFORE.length)] ?? "idle", waits: below(2) === 0 })) }
}

const START = "start the first step"
const SET = "set your queue"
const STATUS = "read your status"
type Call = { readonly name: string; readonly input: { readonly [key: string]: Schema.Json } }

/** One world under a plan: the last request's text, every completed checkpoint, every note, and the run's journal. */
const compacted = (seed: number, plan: ReturnType<typeof planOf>, logReads = true) =>
  Effect.acquireUseRelease(
    Effect.sync(() => scratch("compaction-note-")),
    (dir) =>
      Effect.gen(function* () {
        const set = { name: "queue", input: { set: Array.from({ length: plan.items }, (_, n) => ({ id: `row-${two(n)}`, text: itemText(n), state: "next" })) } }
        const planned = new Map<string, Call>([
          [START, { name: "subagent", input: { agent: "implementor", step: { run: "repository", unit: "u00", round: 1 }, description: "u00", prompt: "Implement it.", background: true } }],
          [SET, set],
          [STATUS, { name: "orchestrate", input: { action: "status" } }],
        ])
        const runs = Plugins.runLedger(WORK, { p1: Array.from({ length: plan.units }, (_, n) => [`u${two(n)}`, "verify", 1] as const) }, PIN)
        const run = yield* open(seed, `${dir.path}/record.db`, Option.none(), { runs, planned, compactionTail: KEEP_TOKENS })
        const { world } = run
        const root = yield* world.session(WORK, { agent: "orchestrator" })
        yield* run.say(root, START)
        yield* run.say(root, SET)
        if (!logReads) yield* world.rpcFault(RAW.id, "sessionReadRaw", "hang")
        yield* Effect.forEach(
          plan.rounds,
          (round) =>
            Effect.gen(function* () {
              yield* Match.value(round.before).pipe(
                Match.when("idle", () => Effect.void),
                Match.when("his turn", () => run.say(root, "carry on with the fixture")),
                Match.when("queue written again", () => run.say(root, SET)),
                Match.when("status read", () => run.say(root, STATUS)),
                Match.exhaustive,
              )
              yield* run.compact(root)
              // Else the next compaction starts while this one's note is on its way.
              if (round.waits) yield* world.advance(25_000)
            }),
          { discard: true },
        )
        yield* world.advance(25_000)
        yield* run.say(root, AFTER)
        const messages = world.messages(root)
        const summaries = messages.flatMap((message) => Match.value(message).pipe(Match.when({ type: "compaction", status: "completed" }, (done) => [done.summary]), Match.orElse((): ReadonlyArray<string> => [])))
        const notes = messages.flatMap((message) => Match.value(message).pipe(Match.when({ type: "synthetic", description: COMPACTED_DESCRIPTION }, (note) => [note.text]), Match.orElse((): ReadonlyArray<string> => [])))
        const last = Option.getOrElse(Option.map(Arr.findLast(world.asked(), (request) => request.sessionID === root && request.kind === "primary" && request.text.includes(AFTER)), (request) => request.text), () => "")
        return { root, summaries, notes, last, trace: world.trace() }
      }).pipe(Effect.scoped),
    (dir) => Effect.sync(() => dir[Symbol.dispose]()),
  )

/** What the promises read of a run's last request. */
const readOf = (plan: ReturnType<typeof planOf>, run: Effect.Success<ReturnType<typeof compacted>>) => {
  const newest = [run.summaries.at(-1) ?? "", run.notes.at(-1) ?? ""].join("\n").split("\n")
  const earlier = [...run.summaries.slice(0, -1), ...run.notes.slice(0, -1)].flatMap((text) => text.split("\n")).filter((line) => line !== "")
  const sent = new Set(run.last.split("\n"))
  const items = Array.from({ length: plan.items }, (_, n) => times(run.last, itemText(n)))
  return {
    ledgers: times(run.last, LEDGER_HEADING),
    rereads: times(run.last, REREAD),
    statuses: times(run.last, "orchestrate: run p1:"),
    itemsTwice: items.filter((count) => count > 1).length,
    itemsMissing: items.filter((count) => count === 0).length,
    unitsNotOnce: Array.from({ length: plan.units }, (_, n) => times(run.last, unitLine(n))).filter((count) => count !== 1).length,
    earlierLines: [...new Set(earlier)].filter((line) => sent.has(line) && !newest.includes(line)),
    opens: OPENING.every((part) => run.last.includes(part)),
    chains: times(run.last, CHAIN),
  }
}
const ONCE = { ledgers: 1, rereads: 1, itemsTwice: 0, unitsNotOnce: 0, earlierLines: [], opens: true, chains: 1 }

seeded("after 1 to 3 compactions the model is sent each queue item, each unit's line, the ledger and the status once, and nothing of an earlier note", ({ seed, expect }) =>
  Effect.gen(function* () {
    const plan = planOf(seed)
    const run = yield* compacted(seed, plan)
    expect(run.summaries).toHaveLength(plan.rounds.length)
    expect(readOf(plan, run)).toEqual({ ...ONCE, statuses: Math.min(plan.units, 1), itemsMissing: 0 })
  }),
)

seeded("a checkpoint whose log did not read leaves the queue to the note, once", ({ seed, expect }) =>
  Effect.gen(function* () {
    const plan = { ...planOf(seed), items: 1 + (seed % 12) }
    const run = yield* compacted(seed, plan, false)
    expect(readOf(plan, run)).toEqual({ ...ONCE, statuses: Math.min(plan.units, 1), itemsMissing: 0 })
  }),
)

const HostEvent = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ kind: Schema.Literal("event"), type: Schema.Literal("session.compaction.ended"), data: Schema.Struct({ sessionID: Schema.String }) }),
    Schema.Struct({ kind: Schema.Literal("event"), type: Schema.Literal("session.inbox.delivered"), data: Schema.Struct({ sessionID: Schema.String, inboxID: Schema.String }) }),
    Schema.Struct({
      kind: Schema.Literal("event"),
      type: Schema.Literal("session.inbox.enqueued"),
      data: Schema.Struct({ sessionID: Schema.String, inboxID: Schema.String, item: Schema.Struct({ type: Schema.Literal("synthetic"), payload: Schema.Struct({ description: Schema.Literal(COMPACTED_DESCRIPTION) }) }) }),
    }),
  ]),
)
const decodeHostEvent = Schema.decodeUnknownOption(HostEvent)

/** The host's events as a trace of CompactionNote.tla: each compaction and the plugin's read of it, each note sent and admitted, each delivery and its read. */
const observed = (trace: string, root: string): ReadonlyArray<Observation> => {
  const compactions = { done: 0 }
  const notes = new Map<string, number>()
  return trace.split("\n").flatMap((line) => Option.toArray(decodeHostEvent(line))).filter((event) => event.data.sessionID === root).flatMap((event): ReadonlyArray<Observation> => {
    if (event.type === "session.compaction.ended") {
      compactions.done += 1
      return [{ action: "Compact", state: { done: compactions.done } }, { action: "Handle", state: { newest: compactions.done } }]
    }
    if (event.type === "session.inbox.enqueued") {
      notes.set(event.data.inboxID, compactions.done)
      return [{ action: "Send", params: [compactions.done] }, { action: "Admit", params: [compactions.done] }]
    }
    return Option.match(Option.fromUndefinedOr(notes.get(event.data.inboxID)), {
      onNone: () => [],
      onSome: (of) => [{ action: "Deliver", params: [of] }, { action: "Handle", state: { waiting: false } }],
    })
  })
}

const conforms = ({ seed, expect }: Seeded) =>
  Effect.gen(function* () {
    const run = yield* compacted(seed, planOf(seed))
    const found = yield* conformTo("mods/orchestrate/CompactionNote.tla", "mods/orchestrate/CompactionNote.cfg", observed(run.trace, run.root))
    expect({ status: found.status, message: found.message }).toEqual({ status: "conforms", message: "" })
  })

seeded("the run's notes are a behaviour of the spec", (run) => Effect.provide(conforms(run), BunServices.layer))
