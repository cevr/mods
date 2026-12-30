// What every implementation of a contract in service.ts owes, as shared test
// suites. Each implementation's test beside it runs the suite over its Layer.
import { EVIDENCE_ROOT } from "./reasons.ts"
import { describe, expect, test } from "bun:test"
import { Array as Arr, Effect, Layer, Option, type Scope } from "effect"
import type { CallLine } from "./call-line.ts"
import { findingsName, PLAN, requestName, SPEC } from "./run-docs.ts"
import { type ModelRef, type Pace, paceOfReply } from "./pace.ts"
import * as Ledger from "./ledger-store.ts"
import * as UnitMoves from "./unit-moves.ts"
import type { LedgerWrite, SessionRow } from "./ledger-store.ts"
import { type Holds, NO_HOLDS, type Run } from "./idle.ts"
import { Execution, executionWrites } from "./session-ends.ts"
import { handedBack, writesOf } from "./session-reports.ts"
import { type Actor, type Command, Command as Commands, EMPTY, fold, type RecordEvent } from "./record.ts"
import {
  CallLog,
  CodexAdmission,
  CommitmentRecord,
  type LatchRequest,
  Latches,
  type LatchStart,
  LedgerStore,
  type LedgerUnavailable,
  MainLine,
  Models,
  type Offered,
  PoolPace,
  RootHolds,
  type DocKey,
  RunDocs,
  Runs,
  Sessions,
  Steer,
  StepLog,
} from "./service.ts"

const check = <A, E, R>(layer: Layer.Layer<R>, body: Effect.Effect<A, E, R>) =>
  Effect.runPromise(body.pipe(Effect.provide(layer)))

/** A law over a probe `make` gives within the test's scope, its body on the probe's layer. */
const scenario = <P, S, E>(make: Effect.Effect<P, never, Scope.Scope>, layerOf: (probe: P) => Layer.Layer<S>, body: (probe: P) => Effect.Effect<void, E, S>) =>
  Effect.runPromise(Effect.scoped(Effect.flatMap(make, (probe) => body(probe).pipe(Effect.provide(layerOf(probe))))))

// ── LedgerStore ──

const KEY = { repo: "law-repo", run: "law-run", unit: "law-unit" }
const WHERE = { repo: "law-repo", host: "law-host" }

/** A unit's move, as the plugin makes one (unit-moves.ts `Transition`), and the phase it plans. */
type Move = Pick<UnitMoves.Transition, "to" | "round">
const TOS: ReadonlyArray<Move["to"]> = ["implement", "verify", "blocked"]
const PHASE: Readonly<Record<Move["to"], Ledger.Phase>> = { implement: "implement", verify: "verify", blocked: "stuck" }
const sameMove = (a: Move, b: Move) => a.to === b.to && a.round === b.round
const SEQUENCES = 8

/** A seeded generator's numbers in [0, 1) (mulberry32): the law's sequences are the same on every run. */
const seeded = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), state | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** `make` gives a ledger on a fresh, empty store within the test's scope. */
export const ledgerStoreLaws = (name: string, make: Effect.Effect<Layer.Layer<LedgerStore>, never, Scope.Scope>) =>
  describe(`${name} keeps the LedgerStore laws`, () => {
    const law = (body: Effect.Effect<void, LedgerUnavailable, LedgerStore>) => scenario(make, (layer) => layer, () => body)
    const written = (writes: ReadonlyArray<LedgerWrite>) => Effect.flatMap(LedgerStore, (store) => Effect.andThen(store.write(writes), store.settled))

    test("a session's reports merge by rev, in any order and however often they come", () =>
      law(
        Effect.gen(function* () {
          const late = Ledger.sessionReport("ses_law", 2000, "handback", { verdict: "accepted", ended: "2026-11-04T15:05:00.000Z", outcome: "succeeded" })
          const start = Ledger.sessionReport("ses_law", 1000, "call", { repo: "law-repo", parent: "ses_root", agent: "verifier", role: "verifier", unit: "batch-law", round: 1, model: "sim/sim", started: "2026-11-04T15:00:00.000Z" })
          const older = Ledger.sessionReport("ses_law", 1500, "stale", { verdict: "changes" })
          yield* written([late, start, start, older, late])
          const rows = yield* (yield* LedgerStore).sessions(Ledger.sessionsWhere({ parent: "ses_root" }))
          expect(rows.map((row) => [row.id, row.agent, row.role, row.unit, row.round, row.verdict, row.outcome, row.started, row.firstStart])).toEqual([
            ["ses_law", Option.some("verifier"), Option.some("verifier"), Option.some("batch-law"), Option.some(1), Option.some("accepted"), Option.some("succeeded"), Option.some("2026-11-04T15:00:00.000Z"), Option.some("2026-11-04T15:00:00.000Z")],
          ])
        }),
      ))

    test("a read takes the sessions its filter names, oldest first start first", () =>
      law(
        Effect.gen(function* () {
          const at = (minute: number) => `2026-11-04T15:0${minute}:00.000Z`
          yield* written([
            Ledger.sessionReport("ses_b", 1, "call", { repo: "law-repo", parent: "ses_root", agent: "implementor", started: at(2) }),
            Ledger.sessionReport("ses_a", 1, "call", { repo: "law-repo", parent: "ses_root", agent: "worker", started: at(1) }),
            Ledger.sessionReport("ses_c", 1, "call", { repo: "law-repo", parent: "ses_other", agent: "implementor", started: at(3) }),
          ])
          const store = yield* LedgerStore
          const ids = (rows: ReadonlyArray<SessionRow>) => rows.map((row) => row.id)
          expect(ids(yield* store.sessions(Ledger.sessionsWhere({ parent: "ses_root" })))).toEqual(["ses_a", "ses_b"])
          expect(ids(yield* store.sessions(Ledger.sessionsWhere({ agents: ["implementor"] })))).toEqual(["ses_b", "ses_c"])
          expect(ids(yield* store.sessions(Ledger.sessionsWhere({ since: at(2) })))).toEqual(["ses_b", "ses_c"])
          expect(ids(yield* store.sessions(Ledger.sessionsWhere({ repo: "law-repo", agents: ["implementor", "verifier"] })))).toEqual(["ses_b", "ses_c"])
          expect(ids(yield* store.sessions(Ledger.sessionsWhere({ agents: [] })))).toEqual([])
        }),
      ))

    test("the step roots are every parent of a child that names a unit, with its newest start, once each", () =>
      law(
        Effect.gen(function* () {
          const at = (minute: number) => `2026-11-04T15:0${minute}:00.000Z`
          yield* written([
            Ledger.sessionReport("ses_s1", 1, "call", { repo: "law-repo", parent: "ses_step", agent: "implementor", role: "implementor", unit: "alpha", round: 1, started: at(1) }),
            Ledger.sessionReport("ses_s2", 1, "call", { repo: "law-repo", parent: "ses_step", agent: "verifier", role: "verifier", unit: "batch-1", round: 1, started: at(3) }),
            Ledger.sessionReport("ses_w", 1, "call", { repo: "law-repo", parent: "ses_plain", agent: "worker", started: at(2) }),
          ])
          expect(yield* (yield* LedgerStore).stepRoots).toEqual([{ sessionID: "ses_step", at: Date.parse(at(3)) }])
        }),
      ))

    test("a read takes a host's open sessions (started, no end) and one session by id; a row says its host", () =>
      law(
        Effect.gen(function* () {
          const at = (minute: number) => `2026-11-04T15:0${minute}:00.000Z`
          yield* written([
            Ledger.sessionReport("ses_open", 1, "call", { host: "mac", parent: "ses_root", agent: "worker", started: at(1) }),
            Ledger.sessionReport("ses_held", 1, "created", { host: "mac", parent: "ses_root", agent: "implementor" }),
            Ledger.sessionReport("ses_done", 1, "call", { host: "mac", parent: "ses_root", agent: "worker", started: at(2), ended: at(3), outcome: "stopped" }),
            Ledger.sessionReport("ses_away", 1, "call", { host: "workbox", parent: "ses_root", agent: "worker", started: at(4) }),
          ])
          const store = yield* LedgerStore
          const ids = (rows: ReadonlyArray<SessionRow>) => rows.map((row) => row.id)
          expect(ids(yield* store.sessions(Ledger.sessionsWhere({ host: "mac", open: true })))).toEqual(["ses_open"])
          expect((yield* store.sessions(Ledger.sessionsWhere({ id: "ses_done" }))).map((row) => [row.id, row.host, row.outcome])).toEqual([["ses_done", Option.some("mac"), Option.some("stopped")]])
        }),
      ))

    test("a read of the live sessions takes the ones not ended or started again since, and the ones it names", () =>
      law(
        Effect.gen(function* () {
          const at = (minute: number) => `2026-11-04T15:0${minute}:00.000Z`
          const child = (id: string, fields: Ledger.SessionFields) => Ledger.sessionReport(id, 1, "call", { repo: "law-repo", parent: "ses_root", agent: "implementor", ...fields })
          yield* written([
            child("ses_held", {}),
            child("ses_runs", { started: at(1) }),
            child("ses_done", { started: at(2), ended: at(3), outcome: "succeeded" }),
            child("ses_named", { started: at(2), ended: at(3), outcome: "succeeded" }),
            child("ses_again", { started: at(3), ended: at(4), outcome: "succeeded" }),
            Ledger.sessionReport("ses_again", 2, "run", { started: at(5) }),
            Ledger.sessionReport("ses_other", 1, "call", { repo: "law-repo", parent: "ses_else", agent: "worker", started: at(1) }),
          ])
          const live = (liveOr: ReadonlyArray<string>) => Effect.map(LedgerStore.use((store) => store.sessions(Ledger.sessionsWhere({ parent: "ses_root", liveOr }))), (rows) => rows.map((row) => row.id).toSorted())
          expect(yield* live([])).toEqual(["ses_again", "ses_held", "ses_runs"])
          expect(yield* live(["ses_named", "ses_other"])).toEqual(["ses_again", "ses_held", "ses_named", "ses_runs"])
        }),
      ))

    test("a unit goes open, implement, verify, accepted and landed, each write again a no-op", () =>
      law(
        Effect.gen(function* () {
          const steps = [
            Ledger.unitOpen(KEY, Option.some("/w/law-unit"), Option.some("feat/law-unit")),
            Ledger.unitPlan(KEY, "implement", 1),
            Ledger.unitPlan(KEY, "verify", 1),
            Ledger.verifyReceipt(KEY, { batch: "batch-law", round: 1, head: "h1", verdict: "changes" }),
            Ledger.unitPlan(KEY, "implement", 2),
            Ledger.unitPlan(KEY, "verify", 2),
            Ledger.verifyReceipt(KEY, { batch: "batch-law-2", round: 2, head: "h2", verdict: "accepted" }),
            Ledger.unitAccept(KEY, "h2"),
            Ledger.unitLanded(KEY, "h2", Option.some("c9")),
          ]
          yield* written([...steps, ...steps])
          const units = yield* (yield* LedgerStore).units("law-repo")
          expect(units.map((unit) => [unit.run, unit.id, unit.status, unit.phase, unit.round, unit.head, unit.landed, unit.lane])).toEqual([
            ["law-run", "law-unit", "landed", "verify", 2, Option.some("h2"), Option.some("c9"), Option.some("/w/law-unit")],
          ])
        }),
      ))

    // A unit's moves as its plans: the plan after the ones recorded (unit-moves.ts moveWrites), over generated move
    // sequences. A move again right after itself (a retried decision) and the same writes again (a journal replay, a
    // restart) record nothing more; a move back into a phase and round after another is a plan of its own. Half the
    // sequences start on plans in the form main wrote (phase and round alone), read as before.
    test("a unit's recorded plans are the moves made, each run of one move once: no re-entry lost, no replay doubled", () =>
      law(
        Effect.gen(function* () {
          const store = yield* LedgerStore
          const next = seeded(20261206)
          const pick = <A>(of: ReadonlyArray<A>): A => of[Math.floor(next() * of.length)] ?? of[0]!
          const moves = Arr.makeBy(SEQUENCES, (n) => {
            const fresh = (): Move => ({ to: pick(TOS), round: 1 + Math.floor(next() * 3) })
            const old = Arr.dedupeWith(Arr.makeBy((n % 2) * Math.floor(next() * 4), fresh), sameMove)
            const made = Arr.makeBy(1 + Math.floor(next() * 6), fresh)
            const repeated = made.flatMap((move) => Arr.makeBy(1 + Number(next() < 0.4), () => move))
            return { old, made: [...old.slice(-1), ...repeated] }
          })
          for (const [n, sequence] of moves.entries()) {
            const key = { ...KEY, unit: `law-seq-${n}` }
            yield* written([Ledger.unitOpen(key, Option.none(), Option.none()), ...sequence.old.map((move) => Ledger.unitPlan(key, PHASE[move.to], move.round))])
            for (const move of sequence.made) {
              const writes = UnitMoves.moveWrites(WHERE, key.run, { unit: key.unit, note: "law", ...move }, Option.none(), yield* store.plans(key))
              yield* written(writes)
              if (next() < 0.3) yield* written(writes)
            }
            const recorded = yield* store.plans(key)
            expect([n, recorded.map((plan) => [Option.getOrNull(plan.phase), Option.getOrNull(plan.round)])]).toEqual([
              n,
              Arr.dedupeAdjacentWith([...sequence.old, ...sequence.made], sameMove).map((move) => [PHASE[move.to], move.round]),
            ])
          }
        }),
      ),
      // A read and a write or two per move, each a call of the binary's: a few hundred calls, given a loaded host's time.
      15_000,
    )

    // Two writers deciding from the same history (two plugins on one store, between one's read and its write): the same
    // move is one plan; two different moves are two, in the order the ledger takes them.
    test("two writers deciding from one history: the same move is one plan, two moves are two", () =>
      law(
        Effect.gen(function* () {
          const store = yield* LedgerStore
          const same = { ...KEY, unit: "law-race-same" }
          const apart = { ...KEY, unit: "law-race-apart" }
          yield* written([Ledger.unitOpen(same, Option.none(), Option.none()), Ledger.unitOpen(apart, Option.none(), Option.none())])
          const decide = (key: typeof KEY, history: ReadonlyArray<Ledger.PlanStep>, to: Move["to"]) => UnitMoves.moveWrites(WHERE, key.run, { unit: key.unit, note: "law", to, round: 1 }, Option.none(), history)
          const sameHistory = yield* store.plans(same)
          yield* written([...decide(same, sameHistory, "implement"), ...decide(same, sameHistory, "implement")])
          const apartHistory = yield* store.plans(apart)
          yield* written([...decide(apart, apartHistory, "implement"), ...decide(apart, apartHistory, "verify")])
          const phases = (rows: ReadonlyArray<Ledger.PlanStep>) => rows.map((plan) => Option.getOrNull(plan.phase))
          expect([phases(yield* store.plans(same)), phases(yield* store.plans(apart))]).toEqual([["implement"], ["implement", "verify"]])
        }),
      ))

    // The binary's own rule (probed on the installed one): the first end of a session whose row names a run moves its unit.
    test("a session whose row names a run moves its unit at its first end: ready to verify, changes to implement, else to waiting", () =>
      law(
        Effect.gen(function* () {
          const ends = [
            { from: "implement", verdict: Option.none<string>(), to: "waiting" },
            { from: "implement", verdict: Option.some("ready"), to: "verify" },
            { from: "implement", verdict: Option.some("blocked"), to: "waiting" },
            { from: "verify", verdict: Option.none<string>(), to: "waiting" },
            { from: "verify", verdict: Option.some("accepted"), to: "waiting" },
            { from: "verify", verdict: Option.some("changes"), to: "implement" },
          ] as const
          for (const [n, { from, verdict }] of ends.entries()) {
            const key = { ...KEY, unit: `law-end-${n}` }
            const session = `ses_end_${n}`
            const said = Option.match(verdict, { onNone: () => ({}), onSome: (word) => ({ verdict: word }) })
            yield* written([
              Ledger.unitOpen(key, Option.none(), Option.none()),
              Ledger.unitPlan(key, from, 1),
              Ledger.sessionReport(session, 1, "call", { ...key, round: 1, started: "2026-11-04T15:01:00.000Z" }),
              Ledger.sessionReport(session, 2, "end", { ...said, ended: "2026-11-04T15:02:00.000Z" }),
            ])
          }
          const phases = (rows: ReadonlyArray<Ledger.UnitRow>) => rows.map((row) => [row.id, row.phase, row.round])
          const store = yield* LedgerStore
          expect(phases(yield* store.units(KEY.repo))).toEqual(ends.map(({ to }, n) => [`law-end-${n}`, to, 1]))
          // Only the first end moves it: a unit planned again stays where its plan put it, whatever ends next.
          const again = { ...KEY, unit: "law-end-0" }
          yield* written([Ledger.unitPlan(again, "implement", 2), Ledger.sessionReport("ses_end_0", 3, "end", { verdict: "ready", ended: "2026-11-04T15:03:00.000Z" })])
          expect(phases(yield* store.units(KEY.repo))[0]).toEqual(["law-end-0", "implement", 2])
        }),
      ))

    // What the plugin writes never sets that rule off: a role's turn may end with its work not done.
    test("a role's end, as the plugin writes it, leaves its unit where it was; a ready hand-back moves it to verify", () =>
      law(
        Effect.gen(function* () {
          const store = yield* LedgerStore
          const at = Date.parse("2026-11-04T15:05:00.000Z")
          const start = (unit: string, role: "implementor" | "verifier"): CallLine => ({
            kind: "call", at: "2026-11-04T15:01:00.000Z", sessionID: "ses_root", callID: `call_${unit}`, agent: role, child: `ses_${unit}`, reason: "kept", from: "orchestrator",
            step: { role, run: KEY.run, unit, round: 1 },
          })
          const ended = (unit: string) => executionWrites(WHERE, `ses_${unit}`, "ses_root", at, Execution.cases.Succeeded.make({}))
          const said = (unit: string, role: string, verdict: string) => handedBack(WHERE, `ses_${unit}`, at, { role, unit, round: 1, verdict, file: Option.none() })
          const opened = (unit: string, phase: Ledger.Phase) => [Ledger.unitOpen({ ...KEY, unit }, Option.none(), Option.none()), Ledger.unitPlan({ ...KEY, unit }, phase, 1)]
          yield* written([
            ...opened("law-silent-i", "implement"), ...writesOf(WHERE, start("law-silent-i", "implementor"), Option.none()).writes, ...ended("law-silent-i"),
            ...opened("law-silent-v", "verify"), ...writesOf(WHERE, start("law-silent-v", "verifier"), Option.none()).writes, ...ended("law-silent-v"),
            ...opened("law-spoken-i", "implement"), ...writesOf(WHERE, start("law-spoken-i", "implementor"), Option.none()).writes, said("law-spoken-i", "implementor", "ready"),
            ...opened("law-spoken-v", "verify"), ...writesOf(WHERE, start("law-spoken-v", "verifier"), Option.none()).writes, said("law-spoken-v", "verifier", "accepted"),
          ])
          const ready = { ...KEY, unit: "law-spoken-i" }
          yield* written(UnitMoves.moveWrites(WHERE, KEY.run, { unit: ready.unit, to: "verify", round: 1, note: "ready" }, Option.none(), yield* store.plans(ready)))
          expect((yield* store.units(KEY.repo)).map((row) => [row.id, row.phase])).toEqual([
            ["law-silent-i", "implement"],
            ["law-silent-v", "verify"],
            ["law-spoken-i", "verify"],
            ["law-spoken-v", "verify"],
          ])
        }),
      ))

    test("an accept with no passing verify at its head is refused, and fails nothing", () =>
      law(
        Effect.gen(function* () {
          yield* written([Ledger.unitOpen(KEY, Option.none(), Option.none()), Ledger.verifyReceipt(KEY, { batch: "batch-law", round: 1, head: "h1", verdict: "changes" }), Ledger.unitAccept(KEY, "h1")])
          const units = yield* (yield* LedgerStore).units("law-repo")
          expect(units.map((unit) => [unit.status, unit.head])).toEqual([["open", Option.none()]])
        }),
      ))

    test("a write for a unit never opened fails nothing, and the ledger still answers", () =>
      law(
        Effect.gen(function* () {
          yield* written([Ledger.unitPlan(KEY, "verify", 3), Ledger.unitLanded(KEY, "h1", Option.none()), Ledger.eventRecord({ repo: "law-repo", run: "law-run", kind: "denied", unit: Option.none(), summary: "tool=subagent", sourceKey: "law:1" })])
          yield* written([Ledger.eventRecord({ repo: "law-repo", run: "law-run", kind: "denied", unit: Option.none(), summary: "tool=subagent", sourceKey: "law:1" })])
          expect(yield* (yield* LedgerStore).units("law-repo")).toEqual([])
          expect(yield* (yield* LedgerStore).down).toEqual(Option.none())
        }),
      ))
  })

// ── CallLog ──

/** A call log under test: its Layer, and the lines it holds now, read back. */
export interface CallLogProbe {
  readonly layer: Layer.Layer<CallLog>
  readonly written: Effect.Effect<ReadonlyArray<unknown>>
}

const lines: ReadonlyArray<CallLine> = [
  {
    kind: "call",
    at: "2026-11-04T15:00:00.000Z",
    sessionID: "ses_law",
    callID: "call-1",
    from: "build",
    asked: "general",
    agent: "worker",
    reason: "general",
    model: "anthropic/claude-haiku#high",
    background: true,
    description: "law",
    pace: { ok: true, measured: true, reason: "room" },
    codex: { failOpen: "no admission line (exit 2)" },
  },
  { kind: "done", at: "2026-11-04T15:01:00.000Z", sessionID: "ses_law", callID: "call-1", child: "ses_child", status: "running" },
  { kind: "denied", at: "2026-11-04T15:02:00.000Z", sessionID: "ses_law", callID: "call-2", tool: "subagent", why: "held" },
]

/** `make` gives a fresh, empty call log within the test's scope. */
export const callLogLaws = (name: string, make: Effect.Effect<CallLogProbe, never, Scope.Scope>) =>
  describe(`${name} keeps the CallLog laws`, () => {
    test("holds every appended line, in order", () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const probe = yield* make
            yield* Effect.gen(function* () {
              const log = yield* CallLog
              for (const line of lines) yield* log.append(line)
            }).pipe(Effect.provide(probe.layer))
            expect(yield* probe.written).toEqual([...lines])
          }),
        ),
      ))

    test("a fresh log holds nothing", () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            expect(yield* (yield* make).written).toEqual([])
          }),
        ),
      ))
  })

// ── Sessions ──

/** The sessions a host knows, by id; any other cannot be read. */
export type SessionsWorld = Readonly<
  Record<
    string,
    {
      readonly parentID?: string
      readonly agent?: string
      readonly started?: boolean
      readonly stopped?: boolean
      readonly latch?: unknown
      readonly directory?: string
      /** The text its last answer wrote. */
      readonly lastWords?: string
      /** When its last turn ended, while no turn runs. */
      readonly idleSince?: number
    }
  >
>

export const sessionsLaws = (name: string, layer: (world: SessionsWorld) => Layer.Layer<Sessions>) =>
  describe(`${name} keeps the Sessions laws`, () => {
    const world: SessionsWorld = {
      root: { agent: "build", directory: "/work" },
      child: { parentID: "root", agent: "verifier", lastWords: "verifier auth r1: accepted findings-1" },
      blank: { parentID: "", agent: "" },
      ran: { parentID: "root", agent: "worker", started: true, idleSince: 5_000 },
      stopped: { parentID: "root", agent: "implementor", started: true, stopped: true },
      latched: { parentID: "root", agent: "worker", latch: { hold: "pace", reason: "held", opensAt: 9_000, at: 1_000 } },
      cancelled: { parentID: "root", agent: "worker", latch: { hold: "pace", reason: "held", opensAt: 9_000, at: 1_000, cancelledAt: 2_000 } },
      failed: { parentID: "root", agent: "worker", latch: { hold: "sabbath", reason: "rest", opensAt: 9_000, at: 1_000, failed: "gone" } },
      marred: { parentID: "root", agent: "worker", latch: { opensAt: "soon" } },
    }

    test("a session's parent and agent are what the host knows", () =>
      check(
        layer(world),
        Effect.gen(function* () {
          const sessions = yield* Sessions
          expect(yield* sessions.parentOf("child")).toBe("root")
          expect(yield* sessions.agentOf("child")).toBe("verifier")
          expect(yield* sessions.parentOf("root")).toBeUndefined()
          expect(yield* sessions.agentOf("root")).toBe("build")
        }),
      ))

    test("an empty parent or agent is none", () =>
      check(
        layer(world),
        Effect.gen(function* () {
          const sessions = yield* Sessions
          expect(yield* sessions.parentOf("blank")).toBeUndefined()
          expect(yield* sessions.agentOf("blank")).toBeUndefined()
        }),
      ))

    test("a session that ran a turn has started; one made and never prompted has not", () =>
      check(
        layer(world),
        Effect.gen(function* () {
          const sessions = yield* Sessions
          expect(yield* sessions.startedOf("ran")).toBe(true)
          expect(yield* sessions.startedOf("latched")).toBe(false)
        }),
      ))

    test("a session whose last turn was stopped is stopped; one that ran to its end, never ran or cannot be read is not", () =>
      check(
        layer(world),
        Effect.gen(function* () {
          const sessions = yield* Sessions
          expect(yield* sessions.stoppedOf("stopped")).toBe(true)
          for (const id of ["ran", "latched", "missing"]) expect(yield* sessions.stoppedOf(id)).toBe(false)
        }),
      ))

    test("a latched child opens when its mark says; cancelled, failed, unmarked or a mark that does not read is none", () =>
      check(
        layer(world),
        Effect.gen(function* () {
          const sessions = yield* Sessions
          expect(yield* sessions.latchOf("latched")).toBe(9_000)
          for (const id of ["cancelled", "failed", "ran", "marred"]) expect(yield* sessions.latchOf(id)).toBeUndefined()
        }),
      ))

    test("a session the host cannot read answers none, without failing", () =>
      check(
        layer(world),
        Effect.gen(function* () {
          const sessions = yield* Sessions
          expect(yield* sessions.parentOf("missing")).toBeUndefined()
          expect(yield* sessions.agentOf("missing")).toBeUndefined()
          expect(yield* sessions.startedOf("missing")).toBe(false)
          expect(yield* sessions.latchOf("missing")).toBeUndefined()
          expect(yield* sessions.directoryOf("missing")).toBeUndefined()
          expect(yield* sessions.lastWordsOf("missing")).toBeUndefined()
          expect(yield* sessions.idleSinceOf("missing")).toEqual(Option.none())
        }),
      ))

    test("a session idle since its last turn ended says when; one never run says none", () =>
      check(
        layer(world),
        Effect.gen(function* () {
          const sessions = yield* Sessions
          expect(yield* sessions.idleSinceOf("ran")).toEqual(Option.some(5_000))
          expect(yield* sessions.idleSinceOf("latched")).toEqual(Option.none())
        }),
      ))

    test("a session's directory and last words are what the host knows; none when it has none", () =>
      check(
        layer(world),
        Effect.gen(function* () {
          const sessions = yield* Sessions
          expect(yield* sessions.directoryOf("root")).toBe("/work")
          expect(yield* sessions.lastWordsOf("child")).toBe("verifier auth r1: accepted findings-1")
          expect(yield* sessions.directoryOf("child")).toBeUndefined()
          expect(yield* sessions.lastWordsOf("root")).toBeUndefined()
        }),
      ))
  })

// ── Models ──

/** A host whose sessions run on `model`, offered at `variants`, no model at all when absent; `others` it offers too. */
export interface ModelsWorld {
  readonly model?: ModelRef
  readonly variants: ReadonlyArray<string>
  readonly others?: ReadonlyArray<Offered>
}

export const modelsLaws = (name: string, layer: (world: ModelsWorld) => Layer.Layer<Models>) =>
  describe(`${name} keeps the Models laws`, () => {
    const model = { providerID: "anthropic", id: "claude-haiku" }

    test("a new subagent runs on the session's model, at a variant the model offers", () =>
      check(
        layer({ model, variants: ["high", "low"] }),
        Effect.gen(function* () {
          const models = yield* Models
          expect(yield* models.base("ses_law", "implementor")).toEqual(model)
          expect(yield* models.variant("ses_law", "implementor", "high")).toBe("anthropic/claude-haiku#high")
        }),
      ))

    test("a session's model at a variant keeps it: a new worker would run at that variant", () =>
      check(
        layer({ model: { ...model, variant: "max" }, variants: ["high", "max"] }),
        Effect.gen(function* () {
          expect(yield* (yield* Models).base("ses_law", "worker")).toEqual({ ...model, variant: "max" })
        }),
      ))

    test("a variant the model does not offer is none", () =>
      check(
        layer({ model, variants: ["low"] }),
        Effect.gen(function* () {
          expect(yield* (yield* Models).variant("ses_law", "implementor", "high")).toBeUndefined()
        }),
      ))

    test("at any effort a model runs at the variant named, else the effort, else bare: whichever it offers first", () =>
      check(
        layer({ model: { ...model, variant: "max" }, variants: ["low", "high", "max"] }),
        Effect.gen(function* () {
          const models = yield* Models
          const ref = "anthropic/claude-haiku"
          for (const [effort, role] of [["low", `${ref}#low`], ["high", `${ref}#high`], ["max", `${ref}#max`], ["medium", ref]] as const) {
            for (const named of ["low", "high", "max"]) expect(yield* models.at("ses_law", `${ref}#${named}`, Option.some(effort))).toEqual(Option.some(`${ref}#${named}`))
            for (const unnamed of [ref, `${ref}#default`]) expect(yield* models.at("ses_law", unnamed, Option.some(effort))).toEqual(Option.some(role))
          }
          expect(yield* models.at("ses_law", "anthropic/claude-none", Option.some("high"))).toEqual(Option.none())
        }),
      ))

    test("no model is none, for the base and every variant", () =>
      check(
        layer({ variants: ["high"] }),
        Effect.gen(function* () {
          const models = yield* Models
          expect(yield* models.base("ses_law", "implementor")).toBeUndefined()
          expect(yield* models.variant("ses_law", "implementor", "high")).toBeUndefined()
        }),
      ))

    const sol = (id: string, released: number, fields: Partial<Offered> = {}): Offered => ({
      providerID: "openai",
      id,
      family: "gpt-sol",
      time: { released },
      variants: [{ id: "high" }, { id: "medium" }],
      ...fields,
    })

    test("the newest of a family is the latest release on the providers asked, never a deprecated one", () =>
      check(
        layer({
          model,
          variants: [],
          others: [
            sol("gpt-6-sol", 1),
            sol("gpt-6.1-sol", 2),
            sol("gpt-7-sol", 3, { status: "deprecated" }),
            sol("gpt-8-sol", 4, { providerID: "other" }),
            sol("gpt-6-luna", 5, { family: "gpt-luna" }),
          ],
        }),
        Effect.gen(function* () {
          const models = yield* Models
          expect(yield* models.newest("ses_law", ["openai"], "gpt-sol", "high")).toBe("openai/gpt-6.1-sol#high")
          expect(yield* models.newest("ses_law", ["openai", "other"], "gpt-sol", "high")).toBe("other/gpt-8-sol#high")
        }),
      ))

    // The catalog makes `<id>-fast` a model of its own that asks `<id>`, of the same family and release.
    const fast = (base: string, released: number) => sol(`${base}-fast`, released, { modelID: base })

    const newestSol = Effect.gen(function* () {
      return yield* (yield* Models).newest("ses_law", ["openai"], "gpt-sol", "high")
    })

    test("the newest of a family is never a fast mode of the same release", () =>
      check(
        layer({ model, variants: [], others: [sol("gpt-6.2-sol", 5), fast("gpt-6.2-sol", 5)] }),
        Effect.map(newestSol, (newest) => expect(newest).toBe("openai/gpt-6.2-sol#high")),
      ))

    test("the newest of a family is never a fast mode newer than its newest standard model", () =>
      check(
        layer({ model, variants: [], others: [sol("gpt-6.2-sol", 5), fast("gpt-6.2-sol", 5), fast("gpt-6.3-sol", 9)] }),
        Effect.map(newestSol, (newest) => expect(newest).toBe("openai/gpt-6.2-sol#high")),
      ))

    test("a family offered only in fast modes has no newest", () =>
      check(
        layer({ model, variants: [], others: [fast("gpt-6.2-sol", 5)] }),
        Effect.map(newestSol, (newest) => expect(newest).toBeUndefined()),
      ))

    // Fast is asked per start (owner, 2026-11-24: "they can spawn a worker that's fast or not"): `fast` finds the mode.
    const fastOf = (model: string) => Models.use((models) => models.fast("ses_law", model))
    const standardOf = (model: string) => Models.use((models) => models.standardOf("ses_law", model))

    test("a model's fast mode is its `-fast` mode at the same variant, and a fast mode is its own", () =>
      check(
        layer({ model, variants: [], others: [sol("gpt-6.2-sol", 5), fast("gpt-6.2-sol", 5)] }),
        Effect.gen(function* () {
          expect(yield* fastOf("openai/gpt-6.2-sol#high")).toEqual(Option.some("openai/gpt-6.2-sol-fast#high"))
          expect(yield* fastOf("openai/gpt-6.2-sol")).toEqual(Option.some("openai/gpt-6.2-sol-fast"))
          expect(yield* fastOf("openai/gpt-6.2-sol-fast#high")).toEqual(Option.some("openai/gpt-6.2-sol-fast#high"))
          // Off a variant the mode does not offer, the mode runs bare.
          expect(yield* fastOf("openai/gpt-6.2-sol#max")).toEqual(Option.some("openai/gpt-6.2-sol-fast"))
        }),
      ))

    test("a model with no fast mode has none, nor has a model not offered; another mode is no fast one", () =>
      check(
        layer({ model, variants: [], others: [sol("gpt-6.2-sol", 5), sol("gpt-6.2-sol-ultrafast", 5, { modelID: "gpt-6.2-sol" }), fast("gpt-6.3-sol", 9)] }),
        Effect.gen(function* () {
          expect(yield* fastOf("openai/gpt-6.2-sol#high")).toEqual(Option.none())
          expect(yield* fastOf("openai/gpt-6.2-sol-ultrafast#high")).toEqual(Option.none())
          expect(yield* fastOf("openai/gpt-9-sol#high")).toEqual(Option.none())
          expect(yield* fastOf("no-provider")).toEqual(Option.none())
        }),
      ))

    // Fast is Codex Sol's only (owner, 2026-11-28: "I don't want Opus in fast mode").
    test("a Claude model has no fast mode, though the catalog offers one, nor is its fast mode its own; that mode's standard model is still read", () =>
      check(
        layer({
          model,
          variants: [],
          others: [
            { providerID: "anthropic", id: "claude-opus-5-5", family: "claude-opus", variants: [{ id: "high" }] },
            { providerID: "anthropic", id: "claude-opus-5-5-fast", modelID: "claude-opus-5-5", family: "claude-opus", variants: [{ id: "high" }] },
          ],
        }),
        Effect.gen(function* () {
          expect(yield* fastOf("anthropic/claude-opus-5-5#high")).toEqual(Option.none())
          expect(yield* fastOf("anthropic/claude-opus-5-5-fast#high")).toEqual(Option.none())
          expect(yield* standardOf("anthropic/claude-opus-5-5-fast#high")).toEqual(Option.some("anthropic/claude-opus-5-5#high"))
        }),
      ))

    test("a fast mode's standard model is the model it asks, at the same variant; any other model has none", () =>
      check(
        layer({ model, variants: [], others: [sol("gpt-6.2-sol", 5), fast("gpt-6.2-sol", 5), sol("gpt-6.2-sol-ultrafast", 5, { modelID: "gpt-6.2-sol" })] }),
        Effect.gen(function* () {
          expect(yield* standardOf("openai/gpt-6.2-sol-fast#high")).toEqual(Option.some("openai/gpt-6.2-sol#high"))
          expect(yield* standardOf("openai/gpt-6.2-sol-fast")).toEqual(Option.some("openai/gpt-6.2-sol"))
          expect(yield* standardOf("openai/gpt-6.2-sol#high")).toEqual(Option.none())
          expect(yield* standardOf("openai/gpt-6.2-sol-ultrafast#high")).toEqual(Option.none())
        }),
      ))

    test("the newest at a variant it does not offer is the bare model; a family not offered is none", () =>
      check(
        layer({ model, variants: [], others: [sol("gpt-6-sol", 1)] }),
        Effect.gen(function* () {
          const models = yield* Models
          expect(yield* models.newest("ses_law", ["openai"], "gpt-sol", "max")).toBe("openai/gpt-6-sol")
          expect(yield* models.newest("ses_law", ["openai"], "gpt-luna", "max")).toBeUndefined()
        }),
      ))

    test("a model by name is at the variant it offers, bare at one it does not, and none when not offered", () =>
      check(
        layer({ model, variants: [], others: [{ providerID: "anthropic", id: "claude-fable", variants: [{ id: "high" }] }] }),
        Effect.gen(function* () {
          const models = yield* Models
          const high = Option.some("high")
          expect(yield* models.at("ses_law", "anthropic/claude-fable", high)).toEqual(Option.some("anthropic/claude-fable#high"))
          expect(yield* models.at("ses_law", "anthropic/claude-fable", Option.some("max"))).toEqual(Option.some("anthropic/claude-fable"))
          expect(yield* models.at("ses_law", "anthropic/claude-fable", Option.none())).toEqual(Option.some("anthropic/claude-fable"))
          expect(yield* models.at("ses_law", "anthropic/claude-sage", high)).toEqual(Option.none())
          expect(yield* models.at("ses_law", "no-provider", high)).toEqual(Option.none())
        }),
      ))
  })

// ── PoolPace ──

/** The pool's answer by provider; a provider it has none for is unpaced. */
export type PoolPaceWorld = Readonly<Record<string, Pace>>

export const poolPaceLaws = (name: string, layer: (world: PoolPaceWorld) => Layer.Layer<PoolPace>) =>
  describe(`${name} keeps the PoolPace laws`, () => {
    const held: Pace = { ok: false, measured: true, reason: "all pool accounts are held", retryAt: 9_000 }
    const open: Pace = { ok: true, measured: false, reason: "room" }

    test("answers the pool's pace for each provider", () =>
      check(
        layer({ anthropic: held, openai: open }),
        Effect.gen(function* () {
          const pool = yield* PoolPace
          expect(yield* pool.pace("anthropic")).toEqual({ _tag: "Answered", pace: held })
          expect(yield* pool.pace("openai")).toEqual({ _tag: "Answered", pace: open })
        }),
      ))

    test("a provider the pool has no answer for is not held, without failing", () =>
      check(
        layer({ anthropic: held }),
        Effect.gen(function* () {
          expect(paceOfReply(yield* (yield* PoolPace).pace("google"))?.ok).not.toBe(false)
        }),
      ))

    test("telling it of a new agent never fails, for a provider it has no answer for too", () =>
      check(
        layer({ anthropic: held }),
        Effect.gen(function* () {
          const pool = yield* PoolPace
          yield* pool.started("anthropic")
          yield* pool.started("google")
        }),
      ))
  })

// ── CodexAdmission ──

/**
 * The admission script's answers by model and role, as the script can say
 * them: measured, and a hold's time to the minute. A model and role not
 * listed has no answer.
 */
export type CodexWorld = ReadonlyArray<{ readonly model: string; readonly role: string; readonly answer: Pace | undefined }>

export const codexAdmissionLaws = (name: string, layer: (world: CodexWorld) => Layer.Layer<CodexAdmission>) =>
  describe(`${name} keeps the CodexAdmission laws`, () => {
    const world: CodexWorld = [
      { model: "gpt-5", role: "implementor", answer: { ok: true, measured: true, reason: "room for 3" } },
      {
        model: "gpt-5",
        role: "none",
        answer: { ok: false, measured: true, reason: "weekly pace", retryAt: Date.parse("2026-11-04T18:30:00Z") },
      },
      { model: "gpt-5-mini", role: "worker", answer: { ok: false, measured: true, reason: "no room" } },
      { model: "gpt-5-nano", role: "worker", answer: undefined },
    ]

    test("answers the script's admission for each model and role", () =>
      check(
        layer(world),
        Effect.gen(function* () {
          const codex = yield* CodexAdmission
          for (const { model, role, answer } of world) {
            const reply = yield* codex.admit(model, role)
            if (answer === undefined) expect(reply._tag).toBe("FailedOpen")
            else expect(reply).toEqual({ _tag: "Answered", pace: answer })
          }
        }),
      ))

    test("a model and role the script has no answer for fails open, saying why", () =>
      check(
        layer(world),
        Effect.gen(function* () {
          const reply = yield* (yield* CodexAdmission).admit("gpt-5-unlisted", "implementor")
          expect(reply._tag).toBe("FailedOpen")
          expect(reply._tag === "FailedOpen" ? reply.why : "").not.toBe("")
        }),
      ))
  })

// ── Latches ──

/** Latches under test: wakes that keep each latch, or refuse with `refuse`; a start that runs, or fails with `fail`. */
export interface LatchesWorld {
  readonly refuse?: string
  readonly fail?: string
}

const request: LatchRequest = {
  parent: "ses_parent",
  from: "build",
  messageID: "msg_1",
  callID: "call-1",
  agent: "implementor",
  description: "Add the export",
  prompt: "Add the CSV export.",
  model: "anthropic/claude-opus#high",
  hold: "pace",
  why: "anthropic's 5h window is at 92% used of 100%",
  opensAt: 9_000,
  recheckAt: 5_000,
  context: { reason: "kept" },
}

const opening = (child: string): LatchStart => ({
  parent: "ses_parent",
  from: "build",
  messageID: "msg_1",
  callID: "call-1",
  child,
  agent: "implementor",
  description: "Add the export",
  prompt: "Add the CSV export.",
  model: "anthropic/claude-opus#high",
})

export const latchesLaws = (name: string, layer: (world: LatchesWorld) => Layer.Layer<Latches>) =>
  describe(`${name} keeps the Latches laws`, () => {
    test("each latch kept has its own id and child", () =>
      check(
        layer({}),
        Effect.gen(function* () {
          const latches = yield* Latches
          const first = yield* latches.latch(request)
          const second = yield* latches.latch({ ...request, callID: "call-2" })
          expect(first.id).not.toBe(second.id)
          expect(first.child).not.toBe(second.child)
        }),
      ))

    test("a latch the wakes will not keep is refused, with their reason", () =>
      check(
        layer({ refuse: "this session has no room" }),
        Effect.gen(function* () {
          const refused = yield* Effect.flip((yield* Latches).latch(request))
          expect(refused._tag).toBe("LatchRefused")
          expect(refused.reason).toBe("this session has no room")
        }),
      ))

    test("a latched child starts; a start that fails says why", async () => {
      await check(
        layer({}),
        Effect.gen(function* () {
          yield* (yield* Latches).start(opening("ses_child"))
        }),
      )
      await check(
        layer({ fail: "Unknown agent: implementor" }),
        Effect.gen(function* () {
          const failed = yield* Effect.flip((yield* Latches).start(opening("ses_child")))
          expect(failed._tag).toBe("StartFailed")
          expect(failed.message).toContain("Unknown agent: implementor")
        }),
      )
    })
  })

// ── StepLog ──

/** The units each session started a step of, in order, repeats included. */
export type StepWorld = Readonly<Record<string, ReadonlyArray<string>>>

export const stepLogLaws = (name: string, layer: (world: StepWorld) => Layer.Layer<StepLog>) =>
  describe(`${name} keeps the StepLog laws`, () => {
    test("a session's units are the ones it started steps of, once each, in the order first started", () =>
      check(
        layer({ root: ["alpha", "beta", "alpha", "gamma"], other: ["delta"] }),
        Effect.gen(function* () {
          const log = yield* StepLog
          expect(yield* log.units("root")).toEqual(["alpha", "beta", "gamma"])
          expect(yield* log.units("other")).toEqual(["delta"])
        }),
      ))

    test("a session that started no step has none", () =>
      check(
        layer({}),
        Effect.gen(function* () {
          expect(yield* (yield* StepLog).units("root")).toEqual([])
        }),
      ))
  })

// ── Runs ──

/** What the runs' source answers: runs of units with their states, or nothing it can give. */
export type RunsWorld = ReadonlyArray<Run> | "unreadable"

export const runsLaws = (name: string, layer: (world: RunsWorld) => Layer.Layer<Runs>) =>
  describe(`${name} keeps the Runs laws`, () => {
    const runs: ReadonlyArray<Run> = [
      {
        name: "p1",
        dir: "/repo/runs/p1",
        units: [
          { unit: "alpha", state: "implement" },
          { unit: "beta", state: "merged 1234567" },
          { unit: "gamma", state: "ready", since: "2026-11-06T10:00Z", round: "2", verdict: "changes r1" },
        ],
      },
      { name: "p2", units: [] },
    ]
    test("the runs, each with its dir when given, its units' states (legacy ready read as verify), the time each entered it, its round and verdict, in order", () =>
      check(
        layer(runs),
        Effect.gen(function* () {
          expect(yield* (yield* Runs).list).toEqual([
            {
              name: "p1",
              dir: "/repo/runs/p1",
              units: [
                { unit: "alpha", state: "implement" },
                { unit: "beta", state: "merged 1234567" },
                { unit: "gamma", state: "verify", since: "2026-11-06T10:00Z", round: "2", verdict: "changes r1" },
              ],
            },
            { name: "p2", units: [] },
          ])
        }),
      ))

    test("runs that cannot be read are none, without failing", () =>
      check(
        layer("unreadable"),
        Effect.gen(function* () {
          expect(yield* (yield* Runs).list).toEqual([])
        }),
      ))
  })

// ── RootHolds ──

/** What the other plugins hold, by session; `unreadable` when none of them can be asked. */
export type HoldsWorld = Readonly<Record<string, Holds>> | "unreadable"

export const rootHoldsLaws = (name: string, layer: (world: HoldsWorld) => Layer.Layer<RootHolds>) =>
  describe(`${name} keeps the RootHolds laws`, () => {
    const held: Holds = { wakes: 2, questions: 1, needsYou: ["Pick the export format"], waits: ["CI on the PR (pr 12)"] }
    test("a session's wakes, questions, needs and waits; another session's are not its", () =>
      check(
        layer({ root: held, other: { ...NO_HOLDS, wakes: 5 } }),
        Effect.gen(function* () {
          const holds = yield* RootHolds
          expect(yield* holds.of("root")).toEqual(held)
          expect(yield* holds.of("quiet")).toEqual(NO_HOLDS)
        }),
      ))

    test("plugins that cannot be asked hold nothing", () =>
      check(
        layer("unreadable"),
        Effect.gen(function* () {
          expect(yield* (yield* RootHolds).of("root")).toEqual(NO_HOLDS)
        }),
      ))
  })

// ── Steer ──

/** A host whose sessions take messages, recording each in `sent`, or refuse with `refuse`. */
export interface SteerWorld {
  readonly refuse?: string
}

/** `make` gives the Steer on `world` and the lines it delivered, by session. */
export const steerLaws = (
  name: string,
  make: (world: SteerWorld) => { readonly layer: Layer.Layer<Steer>; readonly sent: () => ReadonlyArray<{ readonly sessionID: string; readonly line: string }> },
) =>
  describe(`${name} keeps the Steer laws`, () => {
    test("a nudge reaches its session with its line", async () => {
      const probe = make({})
      await check(
        probe.layer,
        Effect.gen(function* () {
          yield* (yield* Steer).nudge("root", "idle with units in implement or verify: alpha; start them or name what you wait on.")
        }),
      )
      expect(probe.sent()).toEqual([{ sessionID: "root", line: "idle with units in implement or verify: alpha; start them or name what you wait on." }])
    })

    test("a nudge the host refuses fails, saying why", () =>
      check(
        make({ refuse: "session not found" }).layer,
        Effect.gen(function* () {
          const refused = yield* Effect.flip((yield* Steer).nudge("root", "line"))
          expect(refused._tag).toBe("NudgeRefused")
          expect(refused.message).toContain("session not found")
        }),
      ))
  })

// ── MainLine ──

/** A history a MainLine probe made: its checkout, its first-parent line (oldest first) and the tips its merges took in. */
export interface MainLineHistory {
  readonly checkout: string
  readonly line: ReadonlyArray<string>
  readonly tips: ReadonlyArray<string>
}

/** A default branch under test: repositories made as git would hold them, origin's default branch moved, and a path that is no repository. */
export interface MainLineProbe {
  readonly layer: Layer.Layer<MainLine>
  /** A checkout named `name` on `branch`: a root commit, then `merges` merges of one branch commit each. */
  readonly repository: (name: string, branch: string, merges: number) => Effect.Effect<MainLineHistory>
  /** Point the checkout's `origin/HEAD` at `sha`, a commit of its line. */
  readonly origin: (checkout: string, sha: string) => Effect.Effect<void>
  /** A directory that is no repository. */
  readonly plain: Effect.Effect<string>
}

const at = (list: ReadonlyArray<string>, index: number) => Option.getOrElse(Arr.get(list, index), () => "")

/** `make` gives a fresh probe within the test's scope. */
export const mainLineLaws = (name: string, make: Effect.Effect<MainLineProbe, never, Scope.Scope>) =>
  describe(`${name} keeps the MainLine laws`, () => {
    test("one history answers its tip, first-parent merges, a range's commits and commits", () =>
      scenario(make, (probe) => probe.layer, (probe) =>
        Effect.gen(function* () {
          const main = yield* MainLine
          const { checkout, line, tips } = yield* probe.repository("same", "main", 7)
          const head = at(line, line.length - 1)
          expect(yield* main.tip(checkout, Option.none())).toEqual(Option.some({ branch: "main", head }))
          expect(yield* main.tip(checkout, Option.some(at(line, 3)))).toEqual(Option.some({ branch: "main", head: at(line, 3) }))
          const all = yield* main.merges(checkout, head, Option.none(), 100)
          expect(all.map((merge) => merge.sha)).toEqual(line.slice(1).toReversed())
          expect(all.map((merge) => merge.parent)).toEqual(line.slice(0, -1).toReversed())
          expect(Option.map(Arr.head(all), (merge) => merge.subject)).toEqual(Option.some("Merge branch 'feat/u6'"))
          expect(yield* main.merges(checkout, head, Option.none(), 6)).toHaveLength(6)
          expect((yield* main.merges(checkout, head, Option.some(at(line, 4)), 100)).map((merge) => merge.sha)).toEqual(line.slice(5).toReversed())
          // A range's commits: the first-parent ones (a fast-forward land's own) and each merge's side tip, none of the base's.
          const sorted = (shas: ReadonlyArray<string>) => shas.toSorted()
          expect(sorted(yield* main.between(checkout, at(line, 3), head))).toEqual(sorted([...line.slice(4), ...tips.slice(3)]))
          expect([yield* main.between(checkout, head, head), yield* main.between(checkout, "f".repeat(40), head)]).toEqual([[], []])
          expect(yield* main.commitOf(checkout, head)).toEqual(Option.some(head))
        }),
      ))

    test("the default branch is origin's, else main, else master; none with neither, at a commit it lacks, or outside a repository", () =>
      scenario(make, (probe) => probe.layer, (probe) =>
        Effect.gen(function* () {
          const main = yield* MainLine
          const master = yield* probe.repository("master", "master", 1)
          expect(yield* main.tip(master.checkout, Option.none())).toEqual(Option.some({ branch: "master", head: at(master.line, 1) }))
          const trunk = yield* probe.repository("trunk", "trunk", 1)
          expect(yield* main.tip(trunk.checkout, Option.none())).toEqual(Option.none())
          // origin's default branch, as the checkout last fetched it, wins over a local main that moved on.
          const both = yield* probe.repository("origin", "main", 3)
          yield* probe.origin(both.checkout, at(both.line, 1))
          expect(yield* main.tip(both.checkout, Option.none())).toEqual(Option.some({ branch: "main", head: at(both.line, 1) }))
          expect(yield* main.tip(both.checkout, Option.some("f".repeat(40)))).toEqual(Option.none())
          const plain = yield* probe.plain
          expect([yield* main.tip(plain, Option.none()), yield* main.merges(plain, "HEAD", Option.none(), 5), yield* main.between(plain, "a", "b")]).toEqual([Option.none(), [], []])
        }),
      ))

    test("a commit is on the default branch as git's ancestry says: a merged tip and a first-parent commit are; one past origin's head is not", () =>
      scenario(make, (probe) => probe.layer, (probe) =>
        Effect.gen(function* () {
          const main = yield* MainLine
          const { checkout, line, tips } = yield* probe.repository("ancestry", "main", 6)
          // What the commitment record asks (commitments-tool.ts `factsOf`): the commit resolves and nothing of it is outside the tip.
          const onMain = (commit: string) =>
            Effect.gen(function* () {
              const tip = Option.map(yield* main.tip(checkout, Option.none()), (each) => each.head)
              const known = yield* main.commitOf(checkout, commit)
              if (Option.isNone(tip) || Option.isNone(known)) return false
              return (yield* main.between(checkout, tip.value, known.value)).length === 0
            })
          expect(yield* Effect.forEach([at(tips, 2), at(line, 4), at(tips, 5), at(line, 6)], onMain)).toEqual([true, true, true, true])
          yield* probe.origin(checkout, at(line, 3))
          expect(yield* Effect.forEach([at(tips, 1), at(line, 3), at(tips, 4), at(line, 6)], onMain)).toEqual([true, true, false, false])
        }),
      ))
  })

// ── RunDocs ──

/** The runs' documents under test: a RunDocs on a fresh, empty ledger, one on a ledger that does not answer, and a wait. */
export interface RunDocsProbe {
  readonly layer: Layer.Layer<RunDocs>
  /** A RunDocs whose ledger does not answer. */
  readonly down: Layer.Layer<RunDocs>
  /** Lets at least a whole second pass for the ledger's clock: what is written after is recorded later. */
  readonly later: Effect.Effect<void>
}

const docSha = (n: number) => n.toString(16).padStart(40, "0")
const unitDoc = (run: string, unit: string, name: string): DocKey => ({ run, unit: Option.some(unit), name })
const runDoc = (run: string, name: string): DocKey => ({ run, unit: Option.none(), name })
/** A brief as a run writes it: its base and candidate, and each unit's verified head. */
const briefOf = (base: string, head: string, units: ReadonlyArray<readonly [string, string]>) =>
  [`# brief`, "", `Base: ${base}`, `Head: ${head}`, "", ...units.map(([unit, at]) => `- ${unit} r1: head ${at}`), ""].join("\n")
const batchOf = (run: string, id: string, base: string, head: string, units: ReadonlyArray<readonly [string, string]>) => ({
  run,
  id,
  round: 1,
  heads: units.map(([unit, at]) => ({ unit, head: at })),
  text: briefOf(base, head, units),
})

/** `make` gives a fresh probe within the test's scope. */
export const runDocsLaws = (name: string, make: Effect.Effect<RunDocsProbe, never, Scope.Scope>) =>
  describe(`${name} keeps the RunDocs laws`, () => {
    const law = (body: (probe: RunDocsProbe) => Effect.Effect<void, LedgerUnavailable, RunDocs>) => scenario(make, (probe) => probe.layer, body)

    test("a document reads back by its run, unit and name byte-equal with what was put; the same body again puts nothing", () =>
      law((probe) =>
        Effect.gen(function* () {
          const docs = yield* RunDocs
          const body = "Law: `bun test x` — ünïcode, a tab\there\n\n  indented\n"
          yield* docs.put(unitDoc("r1", "auth", SPEC), body)
          yield* docs.put(runDoc("r1", PLAN), "Departs from: nothing\n")
          expect(yield* docs.get(unitDoc("r1", "auth", SPEC))).toEqual(Option.some(body))
          expect(yield* docs.get(runDoc("r1", PLAN))).toEqual(Option.some("Departs from: nothing\n"))
          // Another run, unit or name holds nothing; the run's own document is not its units'.
          expect(yield* docs.get(unitDoc("r2", "auth", SPEC))).toEqual(Option.none())
          expect(yield* docs.get(unitDoc("r1", "web", SPEC))).toEqual(Option.none())
          expect(yield* docs.get(runDoc("r1", SPEC))).toEqual(Option.none())
          expect(yield* docs.get(unitDoc("r1", "auth", PLAN))).toEqual(Option.none())
          // The same body again keeps the first revision's time; a new body is the newest.
          yield* docs.put(unitDoc("r1", "auth", requestName(1)), `Head: ${docSha(1)}\n`)
          const first = yield* docs.unit("r1", "auth")
          yield* probe.later
          yield* docs.put(unitDoc("r1", "auth", requestName(1)), `Head: ${docSha(1)}\n`)
          expect(yield* docs.unit("r1", "auth")).toEqual(first)
          yield* docs.put(unitDoc("r1", "auth", requestName(1)), `Head: ${docSha(2)}\n`)
          const second = yield* docs.unit("r1", "auth")
          expect(Option.map(second.request, (request) => request.head)).toEqual(Option.some(Option.some(docSha(2))))
          expect(Option.getOrThrow(second.request).at).toBeGreaterThan(Option.getOrThrow(first.request).at)
        }),
      ))

    test("a unit's newest request and findings are its highest round's documents", () =>
      law(() =>
        Effect.gen(function* () {
          const docs = yield* RunDocs
          expect(yield* docs.unit("r1", "auth")).toEqual({ run: "r1", unit: "auth", request: Option.none(), findings: Option.none() })
          yield* docs.put(unitDoc("r1", "auth", requestName(1)), `Head: ${docSha(1)}\n`)
          yield* docs.put(unitDoc("r1", "auth", requestName(2)), `Range 1234567..${docSha(2).slice(0, 9)}\n`)
          yield* docs.put(unitDoc("r1", "auth", requestName(10)), "no head named\n")
          yield* docs.put(unitDoc("r1", "auth", findingsName(1)), "verifier batch-1 r1: changes\n")
          yield* docs.put(unitDoc("r1", "auth", SPEC), "Law: x\n")
          // Another run's documents of a unit of the same name are not this one's.
          yield* docs.put(unitDoc("r2", "auth", findingsName(3)), "Verdict: accepted\n")
          const read = yield* docs.unit("r1", "auth")
          expect([read.run, read.unit]).toEqual(["r1", "auth"])
          expect(Option.map(read.request, ({ round, name, head }) => ({ round, name, head }))).toEqual(Option.some({ round: 10, name: requestName(10), head: Option.none() }))
          expect(Option.map(read.findings, ({ round, name, verdict }) => ({ round, name, verdict }))).toEqual(Option.some({ round: 1, name: findingsName(1), verdict: Option.some("changes") }))
        }),
      ))

    test("verified is the newest batch with a verdict, by when its verdict was recorded, with its heads", () =>
      law((probe) =>
        Effect.gen(function* () {
          const docs = yield* RunDocs
          expect(yield* docs.verified).toEqual(Option.none())
          yield* docs.open(batchOf("r1", "batch-old", docSha(5), docSha(6), [["a", docSha(1)]]))
          yield* docs.open(batchOf("r1", "batch-new", docSha(5), docSha(7), [["b", docSha(2)], ["c", docSha(3)]]))
          yield* docs.open(batchOf("r2", "batch-open", docSha(5), docSha(8), [["d", docSha(4)]]))
          expect(yield* docs.verified).toEqual(Option.none())
          yield* docs.decide({ run: "r1", id: "batch-new", verdict: "changes", findings: "verifier batch-new r1: changes\n" })
          yield* probe.later
          yield* docs.decide({ run: "r1", id: "batch-old", verdict: "accepted", findings: "Verdict: accepted\n" })
          const found = yield* docs.verified
          expect(Option.map(found, ({ run, batch, heads }) => ({ run, batch, heads }))).toEqual(Option.some({ run: "r1", batch: "batch-old", heads: [{ unit: "a", head: docSha(1) }] }))
          // A batch's first verdict stands; its brief is the run's document named for it.
          yield* docs.decide({ run: "r1", id: "batch-old", verdict: "changes", findings: "x" })
          expect(Option.map(yield* docs.batch("batch-old"), (batch) => batch.verdict)).toEqual(Option.some(Option.some("accepted")))
          expect(yield* docs.get(runDoc("r1", "batch-old"))).toEqual(Option.some(briefOf(docSha(5), docSha(6), [["a", docSha(1)]])))
          expect(yield* docs.batch("batch-none")).toEqual(Option.none())
        }),
      ))

    test("an undecided batch opened again is the last one opened: its candidate and its units; a decided one keeps its verdict", () =>
      law(() =>
        Effect.gen(function* () {
          const docs = yield* RunDocs
          yield* docs.open(batchOf("r1", "batch-1", docSha(5), docSha(6), [["a", docSha(1)], ["b", docSha(2)]]))
          yield* docs.open(batchOf("r1", "batch-1", docSha(7), docSha(8), [["b", docSha(2)]]))
          const read = Effect.map(docs.batch("batch-1"), Option.map((batch) => ({ heads: batch.heads, verdict: batch.verdict })))
          expect(yield* read).toEqual(Option.some({ heads: [{ unit: "b", head: docSha(2) }], verdict: Option.none() }))
          expect(yield* docs.get(runDoc("r1", "batch-1"))).toEqual(Option.some(briefOf(docSha(7), docSha(8), [["b", docSha(2)]])))
          yield* docs.decide({ run: "r1", id: "batch-1", verdict: "accepted", findings: "x" })
          expect(Option.map(yield* read, (batch) => batch.verdict)).toEqual(Option.some(Option.some("accepted")))
        }),
      ))

    test("verdictAt is the accepted verdict at that exact head (or its candidate) unless a newer one on the unit says changes", () =>
      law((probe) =>
        Effect.gen(function* () {
          const docs = yield* RunDocs
          const base = docSha(9)
          const candidate = docSha(10)
          yield* docs.open(batchOf("r1", "batch-1", base, candidate, [["a", docSha(1)], ["b", docSha(2)]]))
          expect(yield* docs.verdictAt("a", docSha(1))).toEqual(Option.none())
          // A batch opened and not decided is read by its units, and gives them no verdict.
          expect((yield* docs.batchesOf("a")).map(({ id, verdict }) => ({ id, verdict }))).toEqual([{ id: "batch-1", verdict: Option.none() }])
          expect(yield* docs.batchesOf("ab")).toEqual([])
          // The batch's verdict is each unit's, whatever words its findings hold.
          yield* docs.decide({ run: "r1", id: "batch-1", verdict: "accepted", findings: "No issues, no changes left.\n\n| load | 5 | stuck |\n" })
          expect((yield* docs.batchesOf("b")).map(({ id, verdict }) => ({ id, verdict }))).toEqual([{ id: "batch-1", verdict: Option.some("accepted") }])
          const accepted = yield* docs.verdictAt("a", docSha(1))
          expect(Option.map(accepted, ({ batch, run, unit, head, candidate: at }) => ({ batch, run, unit, head, at }))).toEqual(
            Option.some({ batch: "batch-1", run: "r1", unit: "a", head: docSha(1), at: Option.some({ base, head: candidate, units: ["a", "b"] }) }),
          )
          // A prefix of the head is the head; another head is none; the candidate's head holds too.
          expect(Option.isSome(yield* docs.verdictAt("a", docSha(1).slice(0, 7)))).toBe(true)
          expect(yield* docs.verdictAt("a", docSha(3))).toEqual(Option.none())
          expect(Option.map(yield* docs.verdictAt("a", candidate), (found) => found.head)).toEqual(Option.some(candidate))
          expect(Option.map(yield* docs.verdictAt("b", docSha(2)), (found) => found.head)).toEqual(Option.some(docSha(2)))
          // A newer batch at the same head that says changes supersedes the accepted one.
          yield* probe.later
          yield* docs.open(batchOf("r1", "batch-2", base, docSha(11), [["a", docSha(1)]]))
          yield* docs.decide({ run: "r1", id: "batch-2", verdict: "changes", findings: "verifier batch-2 r1: changes\n" })
          expect(yield* docs.verdictAt("a", docSha(1))).toEqual(Option.none())
          // So does the unit's own newer findings document.
          yield* docs.open(batchOf("r1", "batch-3", base, docSha(12), [["c", docSha(3)]]))
          yield* docs.decide({ run: "r1", id: "batch-3", verdict: "accepted", findings: "Verdict: accepted\n" })
          expect(Option.isSome(yield* docs.verdictAt("c", docSha(3)))).toBe(true)
          yield* probe.later
          yield* docs.put(unitDoc("r1", "c", findingsName(2)), "verifier c r2: changes\n")
          expect(yield* docs.verdictAt("c", docSha(3))).toEqual(Option.none())
        }),
      ))

    test("a ledger that does not answer fails every read and write, never answers none", () =>
      scenario(make, (probe) => probe.down, () =>
        Effect.gen(function* () {
          const docs = yield* RunDocs
          const failed = [
            yield* Effect.flip(docs.put(unitDoc("r1", "a", SPEC), "x")),
            yield* Effect.flip(docs.get(unitDoc("r1", "a", SPEC))),
            yield* Effect.flip(docs.unit("r1", "a")),
            yield* Effect.flip(docs.open(batchOf("r1", "batch-1", docSha(1), docSha(2), [["a", docSha(3)]]))),
            yield* Effect.flip(docs.batch("batch-1")),
            yield* Effect.flip(docs.decide({ run: "r1", id: "batch-1", verdict: "accepted", findings: "" })),
            yield* Effect.flip(docs.verified),
            yield* Effect.flip(docs.verdictAt("a", docSha(3))),
            yield* Effect.flip(docs.note("r1", "a line")),
          ]
          expect(failed.map((each) => each._tag)).toEqual(Array.from({ length: 9 }, () => "LedgerUnavailable"))
        }),
      ))
  })

// ── CommitmentRecord ──

const T0 = 1_800_000_000_000
const HOUR = 3_600_000
const ROOT_ACTOR: Actor = { id: "ses_root", role: "root" }
const WORKER_ACTOR: Actor = { id: "ses_worker", role: "worker" }
/** The guarantee the script's decisions rest on: an invariant the root declares first, its document as git held it. */
export const GUARANTEE = { reasonClass: "guarantee" as const, referent: "invariant/one-writer" }
const DOCUMENT = { path: "docs/record.md", blob: "b".repeat(40), commit: "c".repeat(40) }

/** Every kind of command once, in an order that moves each kind of row: what the replay law replays. */
export const RECORD_SCRIPT: ReadonlyArray<readonly [Command, Actor, number]> = [
  [
    Commands.cases.add.make({
      run: "r1",
      sourceKind: "owner-answer",
      sourceRef: "ses_root:q1",
      quote: Option.some("yes, all three parts"),
      plan: Option.some("plan-x"),
      parts: [
        { id: "part-a", title: "Part A", ownerLane: Option.some("lane-a"), after: Option.some([{ kind: "manual", ref: "go" }]) },
        { id: "part-b", title: "Part B", part: Option.some("2"), rank: Option.some("B") },
        { id: "part-c", title: "Part C" },
      ],
    }),
    ROOT_ACTOR,
    T0,
  ],
  [Commands.cases.word.make({ run: "r1", word: "go" }), ROOT_ACTOR, T0 + HOUR],
  [Commands.cases.invariant.make({ id: "one-writer", anchor: "one-writer", observed: DOCUMENT }), ROOT_ACTOR, T0 + HOUR],
  [Commands.cases.assign.make({ id: "part-b", ownerLane: "lane-b", ownerSession: Option.some("ses_b"), after: [{ kind: "commit-on-main", ref: "c1c1c1c" }], reviewBy: Option.some(T0 + 48 * HOUR ) }), ROOT_ACTOR, T0 + 2 * HOUR],
  [Commands.cases.order.make({ ownerLane: "lane-b", ids: ["part-b"] }), ROOT_ACTOR, T0 + 3 * HOUR],
  [Commands.cases.hand_back.make({ run: "r1", ownerLane: "lane-b", role: "implementor", round: Option.some(1), session: "ses_b", verdict: "ready", head: Option.some("c1c1c1c"), claims: ["part-b"] }), WORKER_ACTOR, T0 + 4 * HOUR],
  [Commands.cases.route.make({ handBack: 1, as: "routed" }), ROOT_ACTOR, T0 + 5 * HOUR],
  [Commands.cases.pass.make({ onMain: ["c1c1c1c"], gone: [], root: Option.some("ses_root") }), { id: "plugin", role: "plugin" }, T0 + 6 * HOUR],
  [Commands.cases.decide.make({ id: "part-c", why: "folded into part B", reason: GUARANTEE }), ROOT_ACTOR, T0 + 7 * HOUR],
  [Commands.cases.seen.make({ id: "part-c" }), { id: "owner", role: "owner" }, T0 + 8 * HOUR],
  [Commands.cases.reopen.make({ id: "part-c" }), ROOT_ACTOR, T0 + 9 * HOUR],
  [
    Commands.cases.add.make({ run: "r1", sourceKind: "follow-up", sourceRef: "ses_worker:call-1", suggestOwner: Option.some("lane-a"), parts: [{ id: "follow-d", title: "A test for D" }], reason: Option.some({ reasonClass: "dependency", referent: "commitment/part-a" }) }),
    WORKER_ACTOR,
    T0 + 10 * HOUR,
  ],
  [Commands.cases.defer.make({ id: "part-c", reason: { reasonClass: "dependency", referent: "commitment/part-a" } }), ROOT_ACTOR, T0 + 10 * HOUR],
  [Commands.cases.decide.make({ id: "follow-d", why: "covered by part A", reason: GUARANTEE }), ROOT_ACTOR, T0 + 11 * HOUR],
  [Commands.cases.add.make({ run: "r1", sourceKind: "owner-answer", sourceRef: "ses_root:q3", parts: [{ id: "answer-q3", title: "Their answer to q3" }] }), ROOT_ACTOR, T0 + 11 * HOUR],
  [Commands.cases.add.make({ run: "r1", sourceKind: "plan-part", sourceRef: "plan.md:3", plan: Option.some("answer-q3"), parts: [{ id: "q3-a", title: "Its part A" }] }), ROOT_ACTOR, T0 + 11 * HOUR],
  [Commands.cases.release.make({ id: "part-a" }), ROOT_ACTOR, T0 + 12 * HOUR],
  [Commands.cases.lane.make({ run: "r1", unit: "unit-e" }), ROOT_ACTOR, T0 + 13 * HOUR],
  [
    Commands.cases.import.make({
      run: "wf9",
      rows: [
        {
          id: "IMP-1",
          row: {
            title: "An imported part",
            sourceKind: "plan-part",
            sourceRef: "plan.md:12",
            ownerLane: Option.some("lane-z"),
            state: "open",
            reviewBy: Option.some("2027-01-01T00:00:00.000Z"),
            createdAt: "2026-11-01T00:00:00.000Z",
            updatedAt: "2026-11-02T00:00:00.000Z",
            after: [{ kind: "date", ref: "2026-12-01T00:00:00.000Z" }],
          },
          history: [{ at: "2026-11-01T00:00:00.000Z", actor: "ORCH", toState: Option.some("open"), note: "filed" }],
        },
      ],
    }),
    { id: "ergo-register", role: "import" },
    T0 + 14 * HOUR,
  ],
]

/** Runs `script` in order: each command's outcome, refused or done. */
const play = (script: ReadonlyArray<readonly [Command, Actor, number]>) =>
  Effect.gen(function* () {
    const record = yield* CommitmentRecord
    return yield* Effect.forEach(script, ([command, actor, now]) => Effect.result(record.run(command, { actor, now })))
  })

const tagsOf = (events: ReadonlyArray<RecordEvent>) => events.map((event) => event.happening._tag)

/** `make` gives a fresh store, empty, within the test's scope. */
export const commitmentRecordLaws = (name: string, make: Effect.Effect<Layer.Layer<CommitmentRecord>, never, Scope.Scope>) =>
  describe(`${name} keeps the CommitmentRecord laws`, () => {
    test("the replay law: the events folded into an empty record give the rows, for every kind of command", () =>
      scenario(make, (layer) => layer, () =>
        Effect.gen(function* () {
          const outcomes = yield* play(RECORD_SCRIPT)
          expect(outcomes.map((each) => each._tag)).toEqual(RECORD_SCRIPT.map(() => "Success"))
          const record = yield* CommitmentRecord
          const events = yield* record.events
          expect(fold(EMPTY, events)).toEqual(yield* record.read)
          expect(events.map((event) => event.seq)).toEqual(events.map((_, at) => at + 1))
        }),
      ))

    test("a command's events and rows move together: the pass lands only a claimed commit on main and wakes the root once", () =>
      scenario(make, (layer) => layer, () =>
        Effect.gen(function* () {
          yield* play(RECORD_SCRIPT.slice(0, 6))
          const record = yield* CommitmentRecord
          const passed = yield* record.run(Commands.cases.pass.make({ onMain: ["c1c1c1c"], gone: [], root: Option.some("ses_root") }), { actor: { id: "plugin", role: "plugin" }, now: T0 + 6 * HOUR })
          expect(tagsOf(passed.events)).toEqual(["landed", "woke"])
          expect(Option.map(Option.fromUndefinedOr(passed.snapshot.commitments.get("part-b")), (row) => [row.state, row.landedCommit])).toEqual(Option.some(["landed", Option.some("c1c1c1c")]))
          const again = yield* record.run(Commands.cases.pass.make({ onMain: ["c1c1c1c"], gone: [], root: Option.some("ses_root") }), { actor: { id: "plugin", role: "plugin" }, now: T0 + 7 * HOUR })
          expect(again.events).toEqual([])
          expect((yield* record.history("commitment", "part-a")).map((event) => event.happening._tag)).toEqual(["promised", "assigned", "woke"])
        }),
      ))

    test("a refusal writes nothing, and the record says why", () =>
      scenario(make, (layer) => layer, () =>
        Effect.gen(function* () {
          yield* play(RECORD_SCRIPT.slice(0, 1))
          const record = yield* CommitmentRecord
          const before = (yield* record.events).length
          const refused = yield* play([
            [Commands.cases.add.make({ run: "r1", sourceKind: "plan-part", sourceRef: "plan.md", parts: [{ id: "part-a", title: "again" }] }), ROOT_ACTOR, T0],
            [Commands.cases.decide.make({ id: "part-a", why: "not mine", reason: GUARANTEE }), WORKER_ACTOR, T0],
            [Commands.cases.decide.make({ id: "part-b", why: " ", reason: GUARANTEE }), ROOT_ACTOR, T0],
            [Commands.cases.decide.make({ id: "part-b", why: "no invariant", reason: { reasonClass: "guarantee", referent: "invariant/never-declared" } }), ROOT_ACTOR, T0],
            [Commands.cases.decide.make({ id: "part-b", why: "measured", reason: { reasonClass: "measured", referent: `receipt/${EVIDENCE_ROOT}/r/x.json` } }), ROOT_ACTOR, T0],
            [Commands.cases.add.make({ run: "r1", sourceKind: "follow-up", sourceRef: "x", parts: [{ id: "f-1", title: "t" }] }), WORKER_ACTOR, T0],
            [Commands.cases.assign.make({ id: "part-c", ownerLane: "lane-c", after: [], reviewBy: Option.some(T0 - 1) }), ROOT_ACTOR, T0],
            [Commands.cases.assign.make({ id: "part-c", ownerLane: "lane-c", after: [] }), WORKER_ACTOR, T0],
            [Commands.cases.add.make({ run: "r1", sourceKind: "plan-part", sourceRef: "x", parts: [{ id: "has space", title: "t" }] }), ROOT_ACTOR, T0],
            [Commands.cases.add.make({ run: "r1", sourceKind: "follow-up", sourceRef: "x", quote: Option.some("owner words"), parts: [{ id: "q-1", title: "t" }] }), ROOT_ACTOR, T0],
            [Commands.cases.add.make({ run: "r1", sourceKind: "owner-ask", sourceRef: "x", parts: [{ id: "w-1", title: "t" }] }), WORKER_ACTOR, T0],
            [Commands.cases.add.make({ run: "r1", sourceKind: "plan-part", sourceRef: "x", parts: [{ id: "long-1", title: "t".repeat(201) }] }), ROOT_ACTOR, T0],
          ])
          expect(refused.map((each) => each._tag)).toEqual(refused.map(() => "Failure"))
          expect((yield* record.events).length).toBe(before)
        }),
      ))

    test("a root's decision on an owner-sourced commitment leaves a notice until it is seen or reopened; a root's on a follow-up leaves none", () =>
      scenario(make, (layer) => layer, () =>
        Effect.gen(function* () {
          yield* play(RECORD_SCRIPT.slice(0, 3))
          const record = yield* CommitmentRecord
          const decided = yield* record.run(Commands.cases.decide.make({ id: "part-c", why: "folded into part B", reason: GUARANTEE }), { actor: ROOT_ACTOR, now: T0 })
          expect(Option.flatMap(Option.fromUndefinedOr(decided.snapshot.commitments.get("part-c")), (row) => row.noticeUntil)).toEqual(Option.some("2027-01-22T08:00:00.000Z"))
          const seen = yield* record.run(Commands.cases.seen.make({ id: "part-c" }), { actor: { id: "owner", role: "owner" }, now: T0 + HOUR })
          expect(Option.flatMap(Option.fromUndefinedOr(seen.snapshot.commitments.get("part-c")), (row) => row.noticeUntil)).toEqual(Option.none())
          yield* record.run(Commands.cases.add.make({ run: "r1", sourceKind: "follow-up", sourceRef: "ses_worker:call-2", parts: [{ id: "follow-e", title: "E" }], reason: Option.some({ reasonClass: "dependency", referent: "commitment/part-a" }) }), { actor: WORKER_ACTOR, now: T0 })
          const closed = yield* record.run(Commands.cases.decide.make({ id: "follow-e", why: "done by C", reason: GUARANTEE }), { actor: ROOT_ACTOR, now: T0 })
          expect(Option.flatMap(Option.fromUndefinedOr(closed.snapshot.commitments.get("follow-e")), (row) => row.noticeUntil)).toEqual(Option.none())
        }),
      ))

    test("a secret-shaped text is kept redacted", () =>
      scenario(make, (layer) => layer, () =>
        Effect.gen(function* () {
          const record = yield* CommitmentRecord
          const token = `ghp_${"a1B2c3D4e5".repeat(3)}`
          const added = yield* record.run(
            Commands.cases.add.make({ run: "r1", sourceKind: "owner-answer", sourceRef: "ses_root:q2", quote: Option.some(`use ${token}`), parts: [{ id: "sec-1", title: `rotate ${token}` }] }),
            { actor: ROOT_ACTOR, now: T0 },
          )
          const row = Option.fromUndefinedOr(added.snapshot.commitments.get("sec-1"))
          expect(Option.map(row, (each) => [each.title, each.quote])).toEqual(Option.some(["rotate [redacted]", Option.some("use [redacted]")]))
        }),
      ))
  })
