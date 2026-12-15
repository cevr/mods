// Trace conformance, the event-driven half of a spec (AGENTS.md, Specs): a run's recorded events turned into a trace and
// checked by the pinned everystate's `conform` (its WebAssembly build, in process) against a spec beside its mod. A
// trace that conforms is a behaviour of the spec, so every invariant the model check proves holds of the real run's
// steps too; one that does not names the first event the spec forbids.
import { conform, type ConformResult, type Observation } from "everystate"
import { Clock, Effect, FileSystem, Match, Option } from "effect"
import * as LedgerJournal from "../mods/orchestrate/process/ledger-journal.ts"
import { matchingInput } from "./read-path.ts"

/** What a conformance check found, and how long it took. */
export interface Conformed {
  readonly status: ConformResult["status"]
  readonly matched: number
  readonly observations: number
  readonly message: string
  readonly ms: number
}

/** `trace` checked against the spec `tla` under `cfg` (repository paths, `<Module>.tla` and a configuration beside it). */
export const conformTo = Effect.fn("SpecTrace.conformTo")(function* (tla: string, cfg: string, trace: ReadonlyArray<Observation>) {
  const fs = yield* FileSystem.FileSystem
  const root = tla.slice(tla.lastIndexOf("/") + 1, -".tla".length)
  const source = yield* fs.readFileString(matchingInput("{mods,cmd}/**/*.{tla,cfg}", tla))
  const config = yield* fs.readFileString(matchingInput("{mods,cmd}/**/*.{tla,cfg}", cfg))
  const started = yield* Clock.currentTimeMillis
  const found = conform({ root, modules: { [root]: source }, config, trace: [...trace] })
  const ms = (yield* Clock.currentTimeMillis) - started
  return { status: found.status, matched: found.matched, observations: found.observations, message: found.message ?? "", ms } satisfies Conformed
})

/** One start of a journal law's server: the session ids it wrote, how it stopped, and its journal's text after the stop. */
export interface JournalStart {
  readonly ids: ReadonlyArray<string>
  readonly stop: string
  readonly journal: string
}

/**
 * A journal law's run (mods/orchestrate/process/journal.test.ts) as a trace of mods/orchestrate/LedgerJournal.tla:
 * each start under the fault keeps its writes and stops, the journal on disk read after each stop; the fault clears;
 * the last start lands what the journal kept, one store row at a time, in the order the store holds them, and is
 * stopped with its journal emptied. Writes are numbered in the order they were made; a session the run never wrote
 * is 0, which no behaviour of the spec holds.
 */
export const journalTrace = (starts: ReadonlyArray<JournalStart>, rows: ReadonlyArray<string>, left: string): ReadonlyArray<Observation> => {
  const made = starts.flatMap((start) => start.ids)
  const number = (session: string) => made.indexOf(session) + 1
  const onDisk = (text: string) => LedgerJournal.pendingOf(LedgerJournal.readText(text).lines).map((kept) => number(kept.id.split(":")[1] ?? ""))
  let before = 0
  const faulted = starts.flatMap((start): ReadonlyArray<Observation> => {
    const first = before
    before += start.ids.length
    return [
      { action: "Start" },
      { action: "Replay" },
      ...start.ids.map((): Observation => ({ action: "Keep" })),
      ...start.ids.map((_, at): Observation => ({ action: "AppendOk", params: [first + at + 1] })),
      { action: "Stop", params: [start.stop], state: { up: false, journal: onDisk(start.journal) } },
    ]
  })
  const landed = rows.flatMap((_, at): ReadonlyArray<Observation> => [{ action: "RetryLands", state: { rows: rows.slice(0, at + 1).map(number) } }, { action: "Landed" }])
  return [
    { state: { up: false, ledgerUp: false, journal: [], rows: [] } },
    ...faulted,
    { action: "LedgerFaultClears", state: { ledgerUp: true } },
    { action: "Start" },
    { action: "Replay" },
    ...landed,
    { action: "Stop", params: ["clean"], state: { up: false, journal: onDisk(left), rows: rows.map(number) } },
  ]
}

/**
 * A child-lifecycle simulation trace (`[stepTag, "Phase/End"]` pairs from
 * `cmd/kernel/settle-child-attempts.sim.test.ts`) mapped to observations of
 * `mods/kernel/ChildLifecycle.tla`.
 */
export const childLifecycleTrace = (points: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<Observation> => {
  const split = (phaseEnd = "/") => {
    const [phase = "", endState = ""] = phaseEnd.split("/")
    return { phase, endState }
  }
  const firstPhase = Option.getOrElse(
    Option.flatMap(Option.fromUndefinedOr(points[0]), (row) => Option.fromUndefinedOr(row[1])),
    () => "Active/NoEnd",
  )
  const firstState = split(firstPhase)
  return [
    { state: { phase: "Held", endState: "NoEnd", pendingShell: false, pendingWake: false } },
    { action: "ReadCatalog", params: [true] },
    { action: "Admit", state: { traceTag: "started", phase: firstState.phase, endState: firstState.endState } },
    { action: "ShellPending", state: { pendingShell: true } },
    ...points.slice(1).map(([tag = "", phaseEnd = ""]): Observation => {
      const state = { traceTag: tag, ...split(phaseEnd) }
      return Match.value(tag).pipe(
        Match.when("diagnostic", () => ({ action: "Diagnostic", state })),
        Match.when("failed", () => ({ action: "FailedSegment", state })),
        Match.when("exited", () => ({ action: "ShellExited", state })),
        Match.when("enqueued", () => ({ action: "WakeEnqueued", params: [1], state })),
        Match.when("resumed", () => ({ action: "WakeResumed", state })),
        Match.when("delivered", () => ({ action: "WakeDelivered", params: [1], state })),
        Match.when("succeeded", () => ({ action: "SucceededSegment", state })),
        Match.orElse(() => ({ action: tag, state })),
      )
    }),
  ]
}

/** A root-turn law's run (scenarios/root-turn-stays-short.ts): what arrived in order ("user" for the user's prompt, else an event id), and each model step's fresh input with how many had arrived before it. */
export interface RootTurnRun {
  readonly admitted: ReadonlyArray<string>
  readonly steps: ReadonlyArray<{ readonly fresh: string; readonly admittedBefore: number }>
}

/**
 * A root-turn law's run as a trace of mods/orchestrate/RootTurn.tla (RootTurn.conform.cfg): the root starts in its
 * first step; what arrives during a step arrives in order (an event is its number, the user's prompt is USER, 0); each
 * step ends in text (Stop); a later step is a new turn (Settle, then Begin) whose `delivered` is everything the steps so
 * far were sent, read from their fresh input in the order it names them (`user` is the user's prompt text); the run
 * ends idle with nothing waiting. A step that took events and the user's prompt together, or one that took an event
 * twice or out of order, is no behaviour of the fix.
 */
export const rootTurnTrace = (run: RootTurnRun, user: string): ReadonlyArray<Observation> => {
  const sentIn = (fresh: string) => {
    const named = [...fresh.matchAll(/ev-(\d{3})/g)].map((found) => ({ at: found.index, item: Number(found[1]) }))
    const prompt = fresh.indexOf(user)
    const all = [...named, ...Array.from({ length: Number(prompt >= 0) }, () => ({ at: prompt, item: 0 }))]
    return [...new Set(all.toSorted((left, right) => left.at - right.at).map((each) => each.item))]
  }
  let delivered: ReadonlyArray<number> = []
  const steps = run.steps.flatMap((step, index): ReadonlyArray<Observation> => {
    // The first step is the run's opening; each later one is a new turn.
    const turn: ReadonlyArray<Observation> = Match.value(index).pipe(
      Match.when(0, (): ReadonlyArray<Observation> => []),
      Match.orElse((): ReadonlyArray<Observation> => {
        delivered = [...delivered, ...sentIn(step.fresh)]
        return [{ action: "Settle", state: { phase: "waking" } }, { action: "Begin", state: { phase: "step", delivered } }]
      }),
    )
    const until = run.steps[index + 1]?.admittedBefore ?? run.admitted.length
    const arrivals = run.admitted.slice(step.admittedBefore, until).map((entry): Observation => ({ action: Match.value(entry).pipe(Match.when("user", () => "Write"), Match.orElse(() => "Arrive")) }))
    return [...turn, ...arrivals, { action: "Stop" }]
  })
  return [{ state: { phase: "step", delivered: [], inbox: [] } }, ...steps, { action: "Settle", state: { phase: "idle", inbox: [] } }]
}
