// A child's row on the ledger against what the host runs: over random sequences of starts, latches, releases,
// hand-backs, stops, failures, timeouts, removals and restarts (some runs resumed, some not), every session the host no
// longer runs has ended with an outcome, none that still runs has, and a held start that never ran has no start.
import { describe, expect } from "bun:test"
import { Effect, Match, Option } from "effect"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { type LedgerWrite, type SessionRow, sessionsWhere } from "../ledger-store.ts"
import { LedgerStore, type LedgerUnavailable } from "../service.ts"
import { Execution, executionWrites, HostRun, removedWrites, settledWrites } from "../session-ends.ts"
import { created, handedBack } from "../session-reports.ts"
import * as MemoryLedgerStore from "./ledger-store.ts"

const WHERE = { repo: "dotfiles", host: "mac" }
const ROOT = "ses_root"

/** A child as the host holds it: held and never run, running, idle after a run with its outcome, or removed. */
interface Child {
  readonly state: "held" | "running" | "idle" | "gone"
  readonly outcome: Option.Option<string>
  readonly ran: boolean
}
const child = (state: Child["state"], ran: boolean, outcome: Option.Option<string> = Option.none()): Child => ({ state, outcome, ran })

/** A seeded generator: the same seed, the same sequence. */
const random = (seed: number) => {
  let state = seed >>> 0
  return (n: number): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) % n
  }
}

const ACTIONS = ["start", "latch", "release", "handBack", "stop", "fail", "timeout", "remove", "restart"] as const
type Action = (typeof ACTIONS)[number]

/** The host's record of a child, as the server reads it after a restart. */
const hostRunOf = (held: Child, at: number): HostRun =>
  Match.value(held.state).pipe(
    Match.when("running", () => HostRun.cases.Running.make({})),
    Match.when("gone", () => HostRun.cases.Gone.make({})),
    Match.orElse(() => HostRun.cases.Idle.make({ outcome: held.outcome, at: Option.some(at) })),
  )

/** What the row says against the host: each way it says otherwise. */
const breaksOf = (id: string, held: Child, row: Option.Option<SessionRow>): ReadonlyArray<string> => {
  const started = Option.exists(row, (each) => Option.isSome(each.started))
  const hasEnd = Option.exists(row, (each) => Option.isSome(each.ended))
  const ended = hasEnd && Option.exists(row, (each) => Option.isSome(each.outcome))
  return [
    ...Arr(held.state === "running" && !started, `${id} runs and its row has no start`),
    ...Arr(held.state === "running" && hasEnd, `${id} runs and its row has an end`),
    ...Arr(held.state !== "running" && held.ran && !ended, `${id} no longer runs (${held.state}) and its row has no end and outcome`),
    ...Arr(held.state === "held" && started, `${id} is held and its row has a start`),
  ]
}
const Arr = (when: boolean, line: string): ReadonlyArray<string> => Option.toArray(Option.liftPredicate(line, () => when))

/** One seed's sequence, played on the memory ledger: the invariant's breaks after the first step that has any. */
const play = (seed: number, steps: number) =>
  Effect.gen(function* () {
    const store = yield* LedgerStore
    const pick = random(seed)
    const host = new Map<string, Child>()
    let clock = 1_000_000
    const tick = (by = 1000) => (clock += by)
    const write = (writes: ReadonlyArray<LedgerWrite>) => store.write(writes)
    const run = (id: string, execution: Execution) => write(executionWrites(WHERE, id, ROOT, tick(), execution))
    /** One child in `state`, picked; none when there is none. */
    const one = (states: ReadonlyArray<Child["state"]>) => {
      const ids = [...host].flatMap(([id, each]) => Arr(states.includes(each.state), id))
      return Option.fromUndefinedOr(ids[pick(Math.max(ids.length, 1))])
    }
    const ended = (state: Child["state"], outcome: string, execution: Execution) =>
      Effect.forEach(Option.toArray(one(["running"])), (id) => Effect.sync(() => host.set(id, child(state, true, Option.some(outcome)))).pipe(Effect.andThen(run(id, execution))), { discard: true })
    const restart = Effect.gen(function* () {
      // The server ends with no event; each running child is resumed (a new run) or not (idle, interrupted).
      for (const [id] of [...host].filter(([, each]) => each.state === "running")) {
        if (pick(2) === 0) yield* run(id, Execution.cases.Started.make({}))
        else host.set(id, child("idle", true, Option.some("interrupted")))
      }
      // A minute after the start: the open rows the server no longer runs end.
      const open = yield* store.sessions(sessionsWhere({ host: WHERE.host, open: true }))
      yield* write(settledWrites(open, (row) => Option.map(Option.fromUndefinedOr(host.get(row.id)), (each) => hostRunOf(each, clock)), tick(60_000)))
    })
    const handlers: Record<Action, (id: string) => Effect.Effect<void, LedgerUnavailable>> = {
      start: (id) =>
        Effect.sync(() => host.set(id, child("running", true))).pipe(
          Effect.andThen(write([created(WHERE, id, tick(), ROOT, Option.some("worker"))])),
          Effect.andThen(run(id, Execution.cases.Started.make({}))),
        ),
      latch: (id) => Effect.sync(() => host.set(id, child("held", false))).pipe(Effect.andThen(write([created(WHERE, id, tick(), ROOT, Option.some("implementor"))]))),
      release: () => Effect.forEach(Option.toArray(one(["held"])), (id) => Effect.sync(() => host.set(id, child("running", true))).pipe(Effect.andThen(run(id, Execution.cases.Started.make({})))), { discard: true }),
      handBack: () =>
        Effect.forEach(
          Option.toArray(one(["running"])),
          (id) =>
            Effect.sync(() => host.set(id, child("idle", true, Option.some("succeeded")))).pipe(
              Effect.andThen(write([handedBack(WHERE, id, tick(), { role: "implementor", unit: "u", round: 1, verdict: "ready", file: Option.none() })])),
              Effect.andThen(run(id, Execution.cases.Succeeded.make({}))),
            ),
          { discard: true },
        ),
      stop: () => ended("idle", "interrupted", Execution.cases.Interrupted.make({ reason: "user" })),
      fail: () => ended("idle", "failed", Execution.cases.Failed.make({})),
      timeout: () => ended("idle", "interrupted", Execution.cases.Interrupted.make({ reason: "inactivity" })),
      remove: () =>
        Effect.forEach(
          Option.toArray(one(["held", "running", "idle"])),
          (id) =>
            Effect.sync(() => host.set(id, child("gone", Option.exists(Option.fromUndefinedOr(host.get(id)), (was) => was.ran)))).pipe(
              Effect.andThen(Effect.flatMap(store.sessions(sessionsWhere({ id })), (rows) => write(removedWrites(rows, tick())))),
            ),
          { discard: true },
        ),
      restart: () => restart,
    }
    for (let step = 0; step < steps; step++) {
      const action = ACTIONS[pick(ACTIONS.length)] ?? "start"
      yield* handlers[action](`ses_${seed}_${step}`)
      const rows = new Map((yield* store.sessions(sessionsWhere({ parent: ROOT }))).map((row) => [row.id, row] as const))
      const breaks = [...host].flatMap(([id, held]) => breaksOf(id, held, Option.fromUndefinedOr(rows.get(id)))).map((line) => `step ${step} ${action}: ${line}`)
      if (breaks.length > 0) return breaks
    }
    return []
  }).pipe(Effect.provide(MemoryLedgerStore.layer))

describe("a child's row follows what the host runs", () => {
  effectTest(
    "over 300 random sequences of 40 steps, no session's row says otherwise than the host",
    Effect.map(Effect.forEach(Array.from({ length: 300 }, (_, n) => n + 1), (seed) => Effect.map(play(seed, 40), (lines) => lines.map((line) => `seed ${seed}: ${line}`))), (all) => expect(all.flat()).toEqual([])),
    hangGuard("in-memory"),
  )

  effectTest(
    "a stopped child ends, stopped; a held one has no start until it runs; a shutdown's interrupt is no end",
    Effect.gen(function* () {
      const store = yield* LedgerStore
      yield* store.write([created(WHERE, "ses_s", 1000, ROOT, Option.some("worker")), ...executionWrites(WHERE, "ses_s", ROOT, 2000, Execution.cases.Started.make({}))])
      yield* store.write(executionWrites(WHERE, "ses_s", ROOT, 3000, Execution.cases.Interrupted.make({ reason: "user" })))
      yield* store.write([created(WHERE, "ses_h", 4000, ROOT, Option.some("implementor"))])
      yield* store.write([created(WHERE, "ses_r", 5000, ROOT, Option.some("worker")), ...executionWrites(WHERE, "ses_r", ROOT, 6000, Execution.cases.Started.make({}))])
      yield* store.write(executionWrites(WHERE, "ses_r", ROOT, 7000, Execution.cases.Interrupted.make({ reason: "shutdown" })))
      const rows = yield* store.sessions(sessionsWhere({ parent: ROOT }))
      expect(rows.map((row) => [row.id, Option.isSome(row.started), row.outcome]).toSorted()).toEqual([
        ["ses_h", false, Option.none()],
        ["ses_r", true, Option.none()],
        ["ses_s", true, Option.some("stopped")],
      ])
    }).pipe(Effect.provide(MemoryLedgerStore.layer), Effect.orDie),
    hangGuard("in-memory"),
  )
})
