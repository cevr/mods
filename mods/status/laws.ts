// What every implementation of a contract in service.ts owes, as shared test
// suites. Each implementation's test beside it runs the suite over its Layer.
import { describe, expect, test } from "bun:test"
import { Array as Arr, DateTime, Effect, type Layer, Option, Order, Result, type Scope } from "effect"
import { AgentCalled, AgentReturned, type Event } from "./agent-calls.ts"
import { type RunTable, unitsOf } from "./run-table.ts"
import { CallLog, RunTables } from "./service.ts"

const scenario = <A, E>(body: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(body))

// ── CallLog ──

/** A call log under test: its Layer, a way to record events as its writer does, and a way to make it unreadable. */
export interface CallLogProbe {
  readonly layer: Layer.Layer<CallLog>
  readonly record: (events: ReadonlyArray<Event>) => Effect.Effect<void>
  readonly spoil: Effect.Effect<void>
}

const recorded: ReadonlyArray<Event> = [
  AgentCalled.make({ sessionID: "ses_law", callID: "call-1", agent: "worker", description: "law", child: "ses_child" }),
  AgentReturned.make({ sessionID: "ses_law", callID: "call-1", child: "ses_child", status: "running" }),
  AgentCalled.make({ sessionID: "ses_law", callID: "call-2", agent: "planner" }),
  AgentReturned.make({ sessionID: "ses_law", callID: "call-2" }),
]

/** `make` gives a call log with nothing recorded yet (no log at all), within the test's scope. */
export const callLogLaws = (name: string, make: Effect.Effect<CallLogProbe, never, Scope.Scope>) =>
  describe(`${name} keeps the CallLog laws`, () => {
    test("no log yet holds no events", () =>
      scenario(
        Effect.gen(function* () {
          const probe = yield* make
          expect(yield* CallLog.use((log) => log.events).pipe(Effect.provide(probe.layer))).toEqual([])
        }),
      ))

    test("holds every recorded event, in order, read afresh on every call", () =>
      scenario(
        Effect.gen(function* () {
          const probe = yield* make
          const events = CallLog.use((log) => log.events).pipe(Effect.provide(probe.layer))
          yield* probe.record(recorded.slice(0, 2))
          expect(yield* events).toEqual(recorded.slice(0, 2))
          yield* probe.record(recorded.slice(2))
          expect(yield* events).toEqual([...recorded])
        }),
      ))

    test("a log that cannot be read fails with CallLogUnreadable and says why", () =>
      scenario(
        Effect.gen(function* () {
          const probe = yield* make
          yield* probe.spoil
          const failure = yield* CallLog.use((log) => log.events).pipe(Effect.provide(probe.layer), Effect.flip)
          expect(failure._tag).toBe("CallLogUnreadable")
          expect(failure.message).not.toBe("")
        }),
      ))
  })

// ── RunTables ──

/**
 * A unit as `make` seeds it: its id, its phase and its round. A phase is one the
 * ledger holds (orchestrate's ledger-store.ts `PHASES`; the binary and the
 * memory ledger refuse any other), never a state of the old status files.
 */
export interface SeedUnit {
  readonly unit: string
  readonly phase: string
  readonly round: number
}

/** A run as `make` seeds it: its name and its units. */
export interface SeedRun {
  readonly name: string
  readonly units: ReadonlyArray<SeedUnit>
}

/**
 * The runs under test: their Layer, a repository directory holding the runs
 * `make` was given, a directory in no repository, a way to make the store
 * they are read from unreadable (`spoil`), and, where each run is read
 * apart from the others, a way to make one unreadable by its name
 * (`spoilRun`; none where every run shares one store). Each spoil answers
 * what it made fail, which the failure must name.
 */
export interface RunTablesProbe {
  readonly layer: Layer.Layer<RunTables>
  readonly repository: string
  readonly outside: string
  readonly spoil: Effect.Effect<string>
  readonly spoilRun: Option.Option<(name: string) => Effect.Effect<string>>
}

const seeds: ReadonlyArray<SeedRun> = [
  { name: "fresh", units: [{ unit: "plan", phase: "implement", round: 1 }] },
  {
    name: "port",
    units: [
      { unit: "dock", phase: "waiting", round: 1 },
      { unit: "wake", phase: "verify", round: 2 },
    ],
  },
]

/** A UTC stamp as the ledger writes one: to the minute at least, a `Z` zone. */
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/

/** A run's units as its table shows them, by unit: what the seed fixed, without the wall-clock `Since`. */
const byName = Order.mapInput(Order.String, (run: { readonly name: string }) => run.name)
const byUnit = Order.mapInput(Order.String, (unit: { readonly unit: string }) => unit.unit)

const unitsShown = (runs: ReadonlyArray<RunTable>) =>
  Arr.sort(runs, byName).map((run) => ({ name: run.name, units: Arr.sort(unitsOf(run.table).map(({ unit, state, round }) => ({ unit, state, round })), byUnit) }))

const seeded = (runs: ReadonlyArray<SeedRun>) =>
  runs.map((run) => ({ name: run.name, units: Arr.sort(run.units.map((unit) => ({ unit: unit.unit, state: unit.phase, round: String(unit.round) })), byUnit) }))

/** The probe's runs as listed from `directory`. */
const listOf = (probe: RunTablesProbe, directory: string) => RunTables.use((runs) => runs.list(directory)).pipe(Effect.provide(probe.layer))

/** `make(runs)` gives a repository holding `runs`, each unit in its phase and round, within the test's scope. */
export const runTablesLaws = (name: string, make: (runs: ReadonlyArray<SeedRun>) => Effect.Effect<RunTablesProbe, never, Scope.Scope>) =>
  describe(`${name} keeps the RunTables laws`, () => {
    test("lists each run of the repository with each unit's phase and round, since a UTC stamp no earlier than the seed", () =>
      scenario(
        Effect.gen(function* () {
          // The stamps are to the second at best: the seed's own second counts.
          const before = Math.floor(DateTime.toEpochMillis(yield* DateTime.now) / 1000) * 1000
          const probe = yield* make(seeds)
          const { runs } = yield* listOf(probe, probe.repository)
          expect(unitsShown(runs)).toEqual(seeded(seeds))
          const since = runs.flatMap((run) => unitsOf(run.table).map((unit) => unit.since))
          expect(since.length).toBe(3)
          for (const stamp of since) {
            expect(stamp).toMatch(STAMP)
            expect(Option.getOrElse(Option.map(DateTime.make(stamp), DateTime.toEpochMillis), () => Number.NaN)).toBeGreaterThanOrEqual(before)
          }
        }),
      ))

    test("a repository with no runs, and a directory in no repository, have none", () =>
      scenario(
        Effect.gen(function* () {
          const probe = yield* make([])
          const list = (directory: string) => listOf(probe, directory)
          expect(yield* list(probe.repository)).toEqual({ runs: [], unreadable: [] })
          expect(yield* list(probe.outside)).toEqual({ runs: [], unreadable: [] })
        }),
      ))

    test("a store that cannot be read fails with RunsUnreadable naming what failed, never a list that reads as no runs", () =>
      scenario(
        Effect.gen(function* () {
          const probe = yield* make(seeds)
          const failed = yield* probe.spoil
          const listed = yield* Effect.result(listOf(probe, probe.repository))
          expect(Result.isFailure(listed)).toBe(true)
          const failure = Result.getFailure(listed)
          expect(Option.map(failure, (each) => each._tag)).toEqual(Option.some("RunsUnreadable"))
          expect(Option.map(failure, (each) => each.message.includes(failed))).toEqual(Option.some(true))
        }),
      ))

    test("a run that cannot be read is left out with a RunsUnreadable naming it and the other runs still list, where runs are read apart; where they share one store none can spoil alone", () =>
      scenario(
        Effect.gen(function* () {
          const probe = yield* make(seeds)
          const list = listOf(probe, probe.repository)
          if (Option.isNone(probe.spoilRun)) {
            // Not applicable: one store holds every run, so the store spoils whole (the law above).
            yield* probe.spoil
            expect(Result.isFailure(yield* Effect.result(list))).toBe(true)
            return
          }
          const failed = yield* probe.spoilRun.value("fresh")
          const listed = yield* list
          expect(unitsShown(listed.runs)).toEqual(seeded(seeds.filter((run) => run.name !== "fresh")))
          expect(listed.unreadable.map((each) => [each._tag, each.message.includes(failed)])).toEqual([["RunsUnreadable", true]])
        }),
      ))
  })
