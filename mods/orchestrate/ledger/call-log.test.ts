// The call log's lines on the host's ledger: each start, latch, end and hand-back as its child's session row.
import { describe, expect, test } from "bun:test"
import { Effect, Layer, Option } from "effect"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import type { CallLine } from "../call-line.ts"
import { sessionsWhere } from "../ledger-store.ts"
import * as MemoryLedgerStore from "../memory/ledger-store.ts"
import { handedBack, writesOf } from "../session-reports.ts"
import { CallLog, LedgerPlace, LedgerStore } from "../service.ts"
import * as LedgerCallLog from "./call-log.ts"

const WHERE = { repo: "dotfiles", host: "mac" }
const layer = LedgerCallLog.layer.pipe(Layer.provideMerge(Layer.merge(MemoryLedgerStore.layer, Layer.succeed(LedgerPlace, WHERE))))

/** The root's children as the ledger holds them after `lines` are appended, then `after` written. */
const rows = (lines: ReadonlyArray<CallLine>, after: Effect.Effect<void, never, LedgerStore> = Effect.void) =>
  Effect.gen(function* () {
    const log = yield* CallLog
    yield* Effect.forEach(lines, log.append, { discard: true })
    yield* after
    return yield* (yield* LedgerStore).sessions(sessionsWhere({ parent: "root" }))
  }).pipe(Effect.provide(layer), Effect.orDie)

type Call = Extract<CallLine, { readonly kind: "call" }>
const call = (callID: string, at: string, fields: Partial<Call> = {}): Call => ({
  kind: "call",
  at,
  sessionID: "root",
  callID,
  from: "orchestrator",
  agent: "implementor",
  reason: "described",
  model: "anthropic/claude-opus",
  step: { role: "implementor", run: "pc", unit: "auth", round: 2 },
  ...fields,
})

describe("the call log on the ledger", () => {
  effectTest(
    "a start whose child the answer names is that child's row: its step, model, start and end",
    Effect.map(rows([call("c1", "2026-11-04T15:00:00.000Z"), { kind: "done", at: "2026-11-04T15:10:00.000Z", sessionID: "root", callID: "c1", child: "ses_i", status: "completed" }]), ([row]) =>
      expect([row?.id, row?.agent, row?.role, row?.unit, row?.round, row?.model, row?.started, row?.ended, row?.outcome]).toEqual([
        "ses_i",
        Option.some("implementor"),
        Option.some("implementor"),
        Option.some("auth"),
        Option.some(2),
        Option.some("anthropic/claude-opus"),
        Option.some("2026-11-04T15:00:00.000Z"),
        Option.some("2026-11-04T15:10:00.000Z"),
        Option.some("succeeded"),
      ]),
    ),
    hangGuard("in-memory"),
  )

  test("a start's event is on the run its step names; its child's row names no run, which would let the row's end move the unit", () => {
    const { writes } = writesOf({ repo: "world", host: "mac" }, call("c1", "2026-11-04T15:00:00.000Z", { child: "ses_i" }), Option.none())
    expect(writes.map((write) => [write._tag, "run" in write && write.run, write._tag === "SessionReport" && "run" in write.fields])).toEqual([
      ["EventRecord", "pc", false],
      ["SessionReport", false, false],
    ])
  })

  const background: ReadonlyArray<CallLine> = [
    call("c1", "2026-11-04T15:00:00.000Z", { background: true }),
    { kind: "done", at: "2026-11-04T15:00:01.000Z", sessionID: "root", callID: "c1", child: "ses_i", status: "running" },
    call("c2", "2026-11-04T15:20:00.000Z", { child: "ses_i", reason: "continued" }),
  ]

  effectTest(
    "a background start runs on after its call answers; a follow-up starts it again",
    Effect.map(rows(background), ([running]) =>
      expect([running?.started, running?.firstStart, running?.ended]).toEqual([Option.some("2026-11-04T15:20:00.000Z"), Option.some("2026-11-04T15:00:00.000Z"), Option.none()]),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "its hand-back ends it with its verdict",
    Effect.map(
      rows(
        background,
        Effect.flatMap(LedgerStore, (store) =>
          store.write([handedBack(WHERE, "ses_i", Date.parse("2026-11-04T15:30:00.000Z"), { role: "implementor", unit: "auth", round: 2, verdict: "ready", file: Option.some("/run/auth/r2-ready.md") })]),
        ),
      ),
      (ended) => expect(ended.map((row) => [row.verdict, row.ended, row.outcome])).toEqual([[Option.some("ready"), Option.some("2026-11-04T15:30:00.000Z"), Option.some("succeeded")]]),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a kernel cell's starts share one call id: each answer names the child of the next start waiting",
    Effect.map(
      rows([
        call("cell", "2026-11-04T15:00:00.000Z", { step: { role: "implementor", run: "pc", unit: "a", round: 1 } }),
        call("cell", "2026-11-04T15:00:01.000Z", { step: { role: "implementor", run: "pc", unit: "b", round: 1 } }),
        { kind: "done", at: "2026-11-04T15:00:02.000Z", sessionID: "root", callID: "cell", child: "ses_a", status: "running" },
        { kind: "done", at: "2026-11-04T15:00:03.000Z", sessionID: "root", callID: "cell", child: "ses_b", status: "running" },
      ]),
      (found) =>
        expect(found.map((row) => [row.id, row.unit])).toEqual([
          ["ses_a", Option.some("a")],
          ["ses_b", Option.some("b")],
        ]),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a latched start is its child's row before it runs; a refusal is no session",
    Effect.map(
      rows([
        { ...call("c1", "2026-11-04T15:00:00.000Z"), kind: "latched", child: "ses_l", hold: "pace", why: "over the pace", opens: "2026-11-04T16:00:00.000Z" },
        { kind: "denied", at: "2026-11-04T15:01:00.000Z", sessionID: "root", callID: "c2", tool: "subagent", why: "held" },
      ]),
      (found) => expect(found.map((row) => [row.id, row.agent, row.started])).toEqual([["ses_l", Option.some("implementor"), Option.none()]]),
    ),
    hangGuard("in-memory"),
  )
})
