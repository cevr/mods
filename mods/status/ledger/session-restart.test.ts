// A child's row after its server ends, against what the restarted host runs: over every state a child can be in when
// the server ends (mid-request, mid-tool, latched, idle) and every way it ends (SIGKILL, SIGTERM, a clean stop), with
// the restart recovering its turn or not, one reconcile pass leaves no row started without an end unless the host runs
// it, a latched child that never ran has no start, and the status never lists running a child the host does not run,
// before that pass as after it. The host's record is the fork's own (`time.busy` on a run's start, `time.idle` on its
// end, a shutdown's interrupt included; a SIGKILL publishes nothing), read through session-ends.ts as the server does.
import { describe, expect } from "bun:test"
import { Effect, Option } from "effect"
import { type SessionRow, sessionsWhere } from "@dotfiles/opencode-orchestrate/ledger-store"
import * as MemoryLedgerStore from "@dotfiles/opencode-orchestrate/memory/ledger-store"
import { LedgerStore } from "@dotfiles/opencode-orchestrate/service"
import { Execution, executionWrites, hostRunOf, settledWrites } from "@dotfiles/opencode-orchestrate/session-ends"
import { created } from "@dotfiles/opencode-orchestrate/session-reports"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { statusOf } from "./call-log.ts"

const WHERE = { repo: "dotfiles", host: "mac" }
const ROOT = "ses_root"
const STATES = ["mid-request", "mid-tool", "latched", "idle"] as const
const KILLS = ["SIGKILL", "SIGTERM", "clean stop"] as const

/** The host's record of a session: its run's times, as the fork's projector keeps them. */
interface Record {
  readonly busy: Option.Option<number>
  readonly idle: Option.Option<number>
  readonly outcome: Option.Option<string>
  readonly active: boolean
}
/** A call with no end after its newest start: the one the status asks the host about (call-log.ts). */
const isOpen = (row: SessionRow): boolean => Option.isNone(Option.filter(row.ended, (end) => Option.match(row.started, { onNone: () => true, onSome: (start) => end >= start })))

/** The host's record as the server reads it (session-ends.ts `hostRunOf`), in the process begun at `since`. */
const runOf = (record: Record, since: number) => hostRunOf({ busy: record.busy, idle: record.idle }, record.outcome, since)

/** One child through one server's end and one restart: what each check finds wrong, none when it holds. */
const play = (state: (typeof STATES)[number], kill: (typeof KILLS)[number], recovered: boolean) =>
  Effect.gen(function* () {
    const store = yield* LedgerStore
    const id = "ses_child"
    // The first server process, from t=1000: the child made, and run unless latched; an idle one ran and ended.
    yield* store.write([created(WHERE, id, 1_100, ROOT, Option.some("worker"))])
    let record: Record = { busy: Option.none(), idle: Option.none(), outcome: Option.none(), active: false }
    if (state !== "latched") {
      yield* store.write(executionWrites(WHERE, id, ROOT, 1_200, Execution.cases.Started.make({})))
      record = { ...record, busy: Option.some(1_200), active: true }
    }
    if (state === "idle") {
      yield* store.write(executionWrites(WHERE, id, ROOT, 1_300, Execution.cases.Succeeded.make({})))
      record = { ...record, idle: Option.some(1_300), outcome: Option.some("succeeded"), active: false }
    }
    // The server ends: a SIGKILL publishes nothing; SIGTERM and a clean stop interrupt a running turn for the
    // shutdown (an idle time on the host's record, no end on the row: the next start may run it again).
    if (record.active && kill !== "SIGKILL") {
      yield* store.write(executionWrites(WHERE, id, ROOT, 1_400, Execution.cases.Interrupted.make({ reason: "shutdown" })))
      record = { ...record, idle: Option.some(1_400) }
    }
    const wasRunning = record.active
    record = { ...record, active: false }
    // The second server process, from t=2000: a turn left running is recovered (a new run) or not.
    const since = 2_000
    if (wasRunning && recovered) {
      yield* store.write(executionWrites(WHERE, id, ROOT, 2_100, Execution.cases.Started.make({})))
      record = { ...record, busy: Option.some(2_100), active: true }
    }
    const listed = (rows: ReadonlyArray<SessionRow>, when: string) =>
      rows.flatMap((row) => Option.toArray(Option.liftPredicate(`${when}: the status lists ${row.id} running and the host does not run it`, () => statusOf(row, Option.liftPredicate(runOf(record, since), () => isOpen(row))) === "running" && !record.active)))
    const before = listed(yield* store.sessions(sessionsWhere({ parent: ROOT })), "before the pass")
    // One reconcile pass, as the server makes it a minute after its start.
    const open = yield* store.sessions(sessionsWhere({ host: WHERE.host, open: true }))
    yield* store.write(settledWrites(open, () => Option.some(runOf(record, since)), 62_000))
    const rows = yield* store.sessions(sessionsWhere({ parent: ROOT }))
    const row = rows.find((each) => each.id === id)
    const started = Option.exists(Option.fromUndefinedOr(row), (each) => Option.isSome(each.started))
    const ended = Option.exists(Option.fromUndefinedOr(row), (each) => Option.isSome(each.ended) && Option.isSome(each.outcome))
    return [
      ...before,
      ...listed(rows, "after the pass"),
      ...Option.toArray(Option.liftPredicate("after the pass: started with no end, and the host does not run it", () => started && !ended && !record.active)),
      ...Option.toArray(Option.liftPredicate("after the pass: the host runs it and its row has an end", () => record.active && ended)),
      ...Option.toArray(Option.liftPredicate("a latched child that never ran has a start", () => state === "latched" && started)),
    ]
  }).pipe(Effect.provide(MemoryLedgerStore.layer))

describe("a child's row after its server ends", () => {
  effectTest(
    "every state at the end x every way the server ends x recovered or not: after a restart and one pass, a row runs only while the host runs it",
    Effect.gen(function* () {
      const found: Array<string> = []
      for (const state of STATES)
        for (const kill of KILLS)
          for (const recovered of [false, true]) found.push(...(yield* play(state, kill, recovered)).map((line) => `${state}, ${kill}, recovered ${recovered}: ${line}`))
      expect(found).toEqual([])
    }),
    hangGuard("in-memory"),
  )
})
