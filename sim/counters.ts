// Deterministic, load-independent work counters for simulated tests.
//
// Each Runtime/World maintains its own WorkCounters struct, and the seed runner
// (sim/seed.ts) installs a per-seed active sink via withWorkCounters so
// per-seed and per-file totals accumulate with integer additions alone.
import { Effect, Option } from "effect"
import { globalSlot } from "../tests/global-slot.ts"

/** Work performed by simulated worlds: load-independent counts for work guards. */
export interface WorkCounters {
  worldsBuilt: number
  pluginStarts: number
  restarts: number
  runtimeForks: number
  layersBuilt: number
  eventLoopTurns: number
  schedulerTasks: number
  nondetBranches: number
  timersFired: number
  storeWrites: number
  storeScans: number
  entriesVisited: number
  traceRecords: number
  wireClones: number
}

export type WorkCounterKey = keyof WorkCounters

export const WORK_COUNTER_KEYS: ReadonlyArray<WorkCounterKey> = [
  "worldsBuilt",
  "pluginStarts",
  "restarts",
  "runtimeForks",
  "layersBuilt",
  "eventLoopTurns",
  "schedulerTasks",
  "nondetBranches",
  "timersFired",
  "storeWrites",
  "storeScans",
  "entriesVisited",
  "traceRecords",
  "wireClones",
]

export const emptyWorkCounters = (): WorkCounters => ({
  worldsBuilt: 0,
  pluginStarts: 0,
  restarts: 0,
  runtimeForks: 0,
  layersBuilt: 0,
  eventLoopTurns: 0,
  schedulerTasks: 0,
  nondetBranches: 0,
  timersFired: 0,
  storeWrites: 0,
  storeScans: 0,
  entriesVisited: 0,
  traceRecords: 0,
  wireClones: 0,
})

export const copyWorkCounters = (counters: Readonly<WorkCounters>): WorkCounters => ({
  worldsBuilt: counters.worldsBuilt,
  pluginStarts: counters.pluginStarts,
  restarts: counters.restarts,
  runtimeForks: counters.runtimeForks,
  layersBuilt: counters.layersBuilt,
  eventLoopTurns: counters.eventLoopTurns,
  schedulerTasks: counters.schedulerTasks,
  nondetBranches: counters.nondetBranches,
  timersFired: counters.timersFired,
  storeWrites: counters.storeWrites,
  storeScans: counters.storeScans,
  entriesVisited: counters.entriesVisited,
  traceRecords: counters.traceRecords,
  wireClones: counters.wireClones,
})

export const addWorkCounters = (target: WorkCounters, delta: Readonly<WorkCounters>): void => {
  for (const key of WORK_COUNTER_KEYS) target[key] += delta[key]
}

export const diffWorkCounters = (after: Readonly<WorkCounters>, before: Readonly<WorkCounters>): WorkCounters => {
  const result = emptyWorkCounters()
  for (const key of WORK_COUNTER_KEYS) result[key] = after[key] - before[key]
  return result
}

export const formatWorkCounters = (counters: Readonly<WorkCounters>): string =>
  WORK_COUNTER_KEYS.map((key) => `${key}=${counters[key]}`).join(" ")

const activeSlot = globalSlot<Array<WorkCounters>>(Symbol.for("dotfiles-opencode/sim/work-counters"))

const stackOf = (): Array<WorkCounters> =>
  Option.getOrElse(activeSlot.get(), () => {
    const created: Array<WorkCounters> = []
    activeSlot.set(created)
    return created
  })

/** Increments `key` on `local` and on the active seed sink, if any. */
export const bumpWork = (local: WorkCounters, key: WorkCounterKey, delta = 1): void => {
  local[key] += delta
  const stack = Option.getOrUndefined(activeSlot.get())
  const sink = stack?.at(-1)
  if (sink !== void 0) sink[key] += delta
}

/** Runs `effect` with `sink` collecting work counters from every world created inside it. */
export const withWorkCounters = <A, E, R>(sink: WorkCounters, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const stack = stackOf()
      stack.push(sink)
      return stack
    }),
    () => effect,
    (stack) =>
      Effect.sync(() => {
        stack.pop()
      }),
  )
