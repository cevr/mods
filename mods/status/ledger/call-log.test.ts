// The status pane's calls read from the host's ledger: each child session of a root as its call and its return.
import { describe, expect } from "bun:test"
import { Clock, DateTime, Effect, Layer, Option } from "effect"
import { sessionReport } from "@dotfiles/opencode-orchestrate/ledger-store"
import * as MemoryLedgerStore from "@dotfiles/opencode-orchestrate/memory/ledger-store"
import { LedgerStore, LedgerUnavailable } from "@dotfiles/opencode-orchestrate/service"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { CallLog } from "../service.ts"
import * as LedgerCallLog from "./call-log.ts"

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms))

/** The events the status reads after `writes`, on a memory ledger, with the clock at `now`. */
const eventsAfter = (writes: (now: number) => Parameters<LedgerStore["Service"]["write"]>[0]) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    yield* (yield* LedgerStore).write(writes(now))
    return yield* (yield* CallLog).events
  }).pipe(Effect.provide(LedgerCallLog.layer.pipe(Layer.provideMerge(MemoryLedgerStore.layer))), Effect.orDie)

describe("the status's calls from the ledger", () => {
  effectTest(
    "a running child is called and running; one ended after its newest start returned; a failed one an error; a root no call",
    Effect.map(
      eventsAfter((now) => [
        sessionReport("ses_a", 1, "call", { parent: "ses_root", agent: "implementor", role: "implementor", unit: "pane", round: 2, started: iso(now) }),
        sessionReport("ses_b", 1, "call", { parent: "ses_root", agent: "worker", started: iso(now - 2000), ended: iso(now - 1000), outcome: "succeeded" }),
        sessionReport("ses_c", 1, "call", { parent: "ses_root", agent: "worker", started: iso(now - 2000), ended: iso(now - 1000), outcome: "failed" }),
        sessionReport("ses_d", 1, "call", { parent: "ses_root", agent: "worker", started: iso(now), ended: iso(now - 1000), outcome: "succeeded" }),
        sessionReport("ses_root", 1, "created", { agent: "orchestrator", started: iso(now) }),
      ]),
      (events) =>
        expect(events.filter((event) => event._tag === "AgentReturned").map((event) => [event.child, event.status])).toEqual([
          ["ses_b", "completed"],
          ["ses_c", "error"],
          ["ses_a", "running"],
          ["ses_d", "running"],
        ]),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a step's call is described as its role, unit and round",
    Effect.map(
      eventsAfter((now) => [sessionReport("ses_a", 1, "call", { parent: "ses_root", agent: "implementor", role: "implementor", unit: "pane", round: 2, started: iso(now) })]),
      (events) => expect(events.flatMap((event) => Option.toArray(Option.map(Option.liftPredicate(event, (each) => each._tag === "AgentCalled"), (called) => "description" in called && called.description)))).toEqual(["implementor pane r2"]),
    ),
    hangGuard("in-memory"),
  )

  effectTest(
    "a ledger that does not answer is CallLogUnreadable, saying why",
    Effect.flip(Effect.flatMap(CallLog, (log) => log.events)).pipe(
      Effect.map((failure) => expect([failure._tag, failure.message]).toEqual(["CallLogUnreadable", "the ledger does not answer: no orchestrate binary runs at /nonexistent/loop-probe-x"])),
      Effect.provide(LedgerCallLog.layer.pipe(Layer.provide(Layer.succeed(
        LedgerStore,
        LedgerStore.of({
          write: () => Effect.void,
          settled: Effect.void,
          sessions: () => Effect.fail(new LedgerUnavailable({ reason: "no orchestrate binary runs at /nonexistent/loop-probe-x" })),
          units: () => Effect.succeed([]),
          plans: () => Effect.succeed([]),
          down: Effect.succeedSome("no orchestrate binary runs at /nonexistent/loop-probe-x"),
          hostSessions: () => Effect.fail(new LedgerUnavailable({ reason: "no orchestrate binary runs at /nonexistent/loop-probe-x" })),
          stepRoots: Effect.fail(new LedgerUnavailable({ reason: "no orchestrate binary runs at /nonexistent/loop-probe-x" })),
          lead: Effect.void,
          costs: Effect.succeed(""),
        }),
      )))),
    ),
    hangGuard("in-memory"),
  )
})
