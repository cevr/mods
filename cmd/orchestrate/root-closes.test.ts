// The law of the root's close (the owner's ruling, 2026-12-20: the orchestrator drops what it can drop, no question
// to the owner first). The root closes any commitment, the owner's included, with decide, a why of a few words and a
// referent that is evidence: another commitment, a receipt the reader reads, a unit of the run, a commit git has on the
// default branch, or an owner question on which he picked the option that closes it. No ask of the owner is demanded.
// A decide with no why, a one-word why or no evidence is refused naming the field, before any write. Each close of an
// owner's commitment is recorded (who, when, why, evidence) and shown on the notices line, and a reopen puts it back as
// it was, its history kept. What stays: when the owner was asked about that commitment and his latest answer is not his
// pick of an option that closes it, the root's decide is refused until he picks one. Also here: a defer takes review_by, an assign that names no
// waits keeps the ones it had, and a unit of the run is a referent.
import { describe, expect } from "bun:test"
import { Effect, Exit, Layer, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import { answerOf, CommitmentsInput, listedOf, type Reads, sectionOf } from "@dotfiles/opencode-orchestrate/commitments-tool"
import * as MemoryRecord from "@dotfiles/opencode-orchestrate/memory/record"
import { CommitmentRecord, Evidence } from "@dotfiles/opencode-orchestrate/service"
import { isoOf } from "@dotfiles/opencode-orchestrate/record"
import { standingOf } from "@dotfiles/opencode-orchestrate/standing"
import { answer, dropAsk, EVIDENCE, picks, plainAsk, READS, RECEIPT, ROOT, T0, types, world } from "./commitments-calls.fixture.ts"

const RECORD = Layer.merge(MemoryRecord.layer, Layer.succeed(Evidence, EVIDENCE))
const decode = Schema.decodeUnknownSync(CommitmentsInput)
const ON_MAIN = "a".repeat(40)
const REWRITTEN = "b".repeat(40)
const reads: Reads = { ...READS, landed: (commit) => Effect.succeed(commit === ON_MAIN) }
const HOUR = 3_600_000
const DAY = 24 * HOUR

const call = (input: Schema.Json, now: number = T0 + HOUR) =>
  Effect.map(Effect.exit(Effect.suspend(() => answerOf(decode(input), ROOT, now, reads))), (exit) =>
    Exit.match(exit, { onSuccess: (text) => ({ ok: true, text: String(text) }), onFailure: () => ({ ok: false, text: String(Option.getOrElse(Exit.findErrorOption(exit), () => "")) }) }),
  )
const snapshotNow = Effect.gen(function* () {
  return yield* (yield* CommitmentRecord).read
})
const passes = (input: Schema.Json, now?: number) =>
  Effect.tap(call(input, now), (seen) => Effect.sync(() => expect([seen.ok, seen.text]).toEqual([true, expect.any(String)])))
const row = (id: string) => Effect.map(snapshotNow, (snapshot) => snapshot.commitments.get(id))

/** The owner's o1 and o2, the plan's p1 owned by lane-a (so lane-a is a unit of the run) and p3. */
const setup = Effect.gen(function* () {
  world.questions = new Map()
  yield* passes({ action: "add", source_kind: "owner-ask", source_ref: "ses_root/msg_1", parts: [{ id: "o1", title: "the dock row" }, { id: "o2", title: "the badge" }] }, T0)
  yield* passes({ action: "add", source_kind: "plan-part", source_ref: "plan.md:1", parts: [{ id: "p1", title: "one" }, { id: "p3", title: "three" }] }, T0)
  yield* passes({ action: "assign", id: "p1", owner_lane: "lane-a" }, T0)
})
const WHY = "the dock row shipped with the last land"

describe("the root closes the owner's commitment on evidence, no question asked", () => {
  it.effect("each kind of evidence closes an owner's commitment, with no owner question asked", () =>
    Effect.provide(
      Effect.gen(function* () {
        yield* setup
        yield* passes({ action: "add", source_kind: "owner-answer", source_ref: "ses_root/msg_1", parts: [{ id: "o3", title: "three" }, { id: "o4", title: "four" }] }, T0)
        const cases = [
          ["o1", { kind: "commitment", id: "p1" }],
          ["o2", { kind: "receipt", path: RECEIPT }],
          ["o3", { kind: "unit", id: "lane-a" }],
          ["o4", { kind: "commit", id: ON_MAIN }],
        ] as const
        for (const [id, referent] of cases) {
          const seen = yield* call({ action: "decide", id, why: WHY, referent })
          expect([id, seen.ok, seen.text]).toEqual([id, true, expect.stringContaining(`${id} closed by decision`)])
          expect(seen.text).not.toContain("ask_user_async")
          expect((yield* row(id))?.state).toBe("decided")
        }
      }),
      RECORD,
    ),
  )

  it.effect("a decide with no why, a one-word why, no referent or evidence that does not hold is refused naming it, and writes nothing", () =>
    Effect.provide(
      Effect.gen(function* () {
        yield* setup
        const refusals = [
          [{ action: "decide", id: "o1", referent: { kind: "commitment", id: "p1" } }, "decide needs why"],
          [{ action: "decide", id: "o1", why: "done", referent: { kind: "commitment", id: "p1" } }, "why"],
          [{ action: "decide", id: "o1", why: WHY }, "decide needs referent"],
          [{ action: "decide", id: "o1", why: WHY, referent: { kind: "commit", id: REWRITTEN } }, `commit ${REWRITTEN} is not on the default branch`],
          [{ action: "decide", id: "o1", why: WHY, referent: { kind: "unit", id: "lane-z" } }, "lane-z is not a unit of run default"],
          [{ action: "decide", id: "o1", why: WHY, referent: { kind: "commitment", id: "o1" } }, "o1 cannot rest on itself"],
          [{ action: "decide", id: "o1", why: WHY, referent: { kind: "commitment", id: "nope" } }, "nope"],
        ] as const
        for (const [input, words] of refusals) {
          const seen = yield* call(input)
          expect([seen.ok, seen.text]).toEqual([false, expect.stringContaining(words)])
          expect((yield* row("o1"))?.state).toBe("open")
        }
        const one = yield* call({ action: "decide", id: "o1", why: "done", referent: { kind: "commitment", id: "p1" } })
        expect(one.text).toContain("Field: why")
      }),
      RECORD,
    ),
  )
})

describe("only the root closes; the owner sees each close of his and can undo it", () => {
  it.effect("a close of the owner's commitment is on the notices line with who, when, why and evidence; reopen puts it back as it was, history kept", () =>
    Effect.provide(
      Effect.gen(function* () {
        yield* setup
        yield* passes({ action: "assign", id: "o1", owner_lane: "lane-a", review_by: isoOf(T0 + 5 * DAY), after: [{ kind: "manual", ref: "go" }] }, T0)
        yield* passes({ action: "defer", id: "o1", reason_class: "dependency", referent: { kind: "commitment", id: "p1" } }, T0)
        const before = yield* row("o1")
        yield* passes({ action: "decide", id: "o1", why: WHY, referent: { kind: "commitment", id: "p1" } }, T0 + HOUR)
        const snapshot = yield* snapshotNow
        const notices = sectionOf(listedOf(snapshot, { now: T0 + 2 * HOUR, onMain: new Set(), gone: new Set() })).map(String).join("\n")
        expect(notices).toContain(`closed by decision, not yet seen by the owner: o1 (run default, by ${ROOT.id})`)
        expect(notices).toContain('Who, when, why and on what: commitments({ action: "list", all: true }); undo one: commitments({ action: "reopen", id: "<id>" })')
        // The list the line names shows each one's who, when, why and evidence.
        const listed = yield* call({ action: "list", all: true }, T0 + 2 * HOUR)
        expect(listed.text).toContain(`o1 [decided] lane-a: the dock row (owner-ask ses_root/msg_1; default) review by ${isoOf(T0 + 5 * DAY)}; closed at ${isoOf(T0 + HOUR)} by ${ROOT.id}, why "${WHY}", on guarantee commitment/p1`)
        const reopened = yield* call({ action: "reopen", id: "o1" }, T0 + 2 * HOUR)
        expect(reopened.ok).toBe(true)
        const after = yield* row("o1")
        expect({ ...after, updatedAt: "" }).toEqual({ ...before, updatedAt: "" })
        const history = yield* call({ action: "history", id: "o1" }, T0 + 2 * HOUR)
        expect(history.text).toMatch(/deferred[\s\S]*decided[\s\S]*reopened/)
      }),
      RECORD,
    ),
  )
})

describe("an answer of his that is no closing pick holds it", () => {
  it.effect("asked about it and his latest answer typed, the decide is refused; his later pick lifts it", () =>
    Effect.provide(
      Effect.gen(function* () {
        yield* setup
        answer("ses_root:q1", dropAsk("o1", "the dock row"), T0 + 60_000, types("yes, drop it"))
        for (const referent of [{ kind: "commitment", id: "p1" }, { kind: "owner-question", id: "q1" }] as const) {
          const seen = yield* call({ action: "decide", id: "o1", why: WHY, referent })
          expect([seen.ok, seen.text]).toEqual([false, expect.stringContaining('his latest answer about o1 (ses_root:q1) is "yes, drop it", not his pick of an option that closes o1')])
          expect((yield* row("o1"))?.state).toBe("open")
        }
        // A question not about it changes nothing; a plan part he was never asked about closes.
        answer("ses_root:q2", plainAsk("Which port?"), T0 + 70_000, types("no"))
        expect((yield* call({ action: "decide", id: "p3", why: WHY, referent: { kind: "commitment", id: "p1" } })).ok).toBe(true)
        // Asked again, his pick of the closing option lifts it.
        answer("ses_root:q3", dropAsk("o1", "the dock row"), T0 + 80_000, picks("o1"))
        const yes = yield* call({ action: "decide", id: "o1", why: WHY, referent: { kind: "owner-question", id: "q3" } })
        expect([yes.ok, yes.text]).toEqual([true, expect.stringContaining("o1 closed by decision")])
      }),
      RECORD,
    ),
  )
})

describe("defer, assign and a unit referent, as the root calls them", () => {
  it.effect("a defer takes review_by: a deferred commitment is not overdue the same day", () =>
    Effect.provide(
      Effect.gen(function* () {
        yield* setup
        yield* passes({ action: "assign", id: "p3", owner_lane: "lane-a", review_by: isoOf(T0 + HOUR) }, T0)
        const now = T0 + 2 * HOUR
        const seen = yield* call({ action: "defer", id: "p3", reason_class: "dependency", referent: { kind: "commitment", id: "p1" }, review_by: isoOf(T0 + 3 * DAY) }, now)
        expect([seen.ok, seen.text]).toEqual([true, expect.not.stringContaining("ignored")])
        const held = yield* row("p3")
        const snapshot = yield* snapshotNow
        expect(held?.reviewBy).toEqual(Option.some(isoOf(T0 + 3 * DAY)))
        expect(held && standingOf(snapshot, held, { now, onMain: new Set(), gone: new Set() })).not.toBe("overdue")
      }),
      RECORD,
    ),
  )

  it.effect("an assign that names only review_by keeps the waits it had", () =>
    Effect.provide(
      Effect.gen(function* () {
        yield* setup
        yield* passes({ action: "assign", id: "p3", owner_lane: "lane-a", after: [{ kind: "manual", ref: "go" }] }, T0)
        const seen = yield* call({ action: "assign", id: "p3", owner_lane: "lane-a", review_by: isoOf(T0 + 3 * DAY) })
        expect([seen.ok, seen.text]).toEqual([true, expect.stringContaining("waits on manual go")])
      }),
      RECORD,
    ),
  )

  it.effect("a defer on a unit of the run passes; one on no unit of the run is refused by name", () =>
    Effect.provide(
      Effect.gen(function* () {
        yield* setup
        const seen = yield* call({ action: "defer", id: "p3", reason_class: "dependency", referent: { kind: "unit", id: "lane-a" } })
        expect([seen.ok, seen.text]).toEqual([true, expect.stringContaining("waiting on dependency unit/lane-a")])
        const none = yield* call({ action: "defer", id: "p3", reason_class: "dependency", referent: { kind: "unit", id: "lane-z" } })
        expect([none.ok, none.text]).toEqual([false, expect.stringContaining("lane-z is not a unit of run default")])
      }),
      RECORD,
    ),
  )
})
