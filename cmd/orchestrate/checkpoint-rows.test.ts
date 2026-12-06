// The rows a derived checkpoint reads: every source under one shared budget, a source not read standing as a named
// UNREAD row in its own section, and each source's answer mapped to the rows checkpointOf prints.
import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Option } from "effect"
import { TestClock } from "effect/testing"
import { checkpointOf, HEADINGS } from "@dotfiles/opencode-orchestrate/checkpoint"
import type { Commitment } from "@dotfiles/opencode-orchestrate/record"
import {
  askRowsOf,
  BUDGET_MS,
  commitmentRowsOf,
  derive,
  gather,
  handBackRowsOf,
  queueRowsOf,
  rangeOf,
  ruleRowsOf,
  seqOf,
  type Source,
  unitRowsOf,
} from "./checkpoint-rows.ts"

const row = (id: string, kind: Source["kind"]) => ({ id, kind, state: "open" as const, words: id, refs: [], waitsOn: [], askedAt: Option.none(), replaces: [] })
const source = (name: string, kind: Source["kind"], read: Source["read"]): Source => ({ name, kind, how: `read ${name}`, read })
const run = <A>(effect: Effect.Effect<A>) => Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())))

describe("gather", () => {
  test("one budget for all: a source that never answers is UNREAD in its section at exactly the budget, the rest kept", async () => {
    const [before, after, rows] = await run(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          gather([
            source("questions", "ask", Effect.never),
            source("queue", "work", Effect.as(Effect.sleep(BUDGET_MS - 1_000), [row("queue:a", "work")])),
            source("ledger", "rule", Effect.fail("the ledger is missing")),
            source("record", "directive", Effect.succeed([row("d1", "directive")])),
          ]),
        )
        yield* TestClock.adjust(BUDGET_MS - 1)
        const before = fiber.pollUnsafe() !== undefined
        yield* TestClock.adjust(1)
        const after = fiber.pollUnsafe() !== undefined
        return [before, after, yield* Fiber.join(fiber)] as const
      }),
    )
    expect([before, after]).toEqual([false, true])
    expect(rows.map((each) => [each.id, each.kind])).toEqual([
      ["UNREAD-questions", "ask"],
      ["queue:a", "work"],
      ["UNREAD-ledger", "rule"],
      ["d1", "directive"],
    ])
    expect(rows[0]!.words).toContain("UNREAD: questions not read (no answer in 5 s)")
    expect(rows[2]!.words).toContain("(the ledger is missing)")
    expect(rows[2]!.words).toContain("read ledger")
  })

  test("a source that dies is UNREAD too, and the gather never fails", async () => {
    const rows = await run(gather([source("queue", "work", Effect.die("boom"))]))
    expect(rows.map((each) => each.id)).toEqual(["UNREAD-queue"])
  })

  test("an UNREAD source fills its own section: the checkpoint never shows that section as empty", async () => {
    const rows = await run(gather([source("questions", "ask", Effect.fail("down"))]))
    const text = checkpointOf({ rows: Option.some(rows), turns: [], cursor: rangeOf([], "ses_r", 0).cursor }, 40_000)
    const owed = text.slice(text.indexOf(HEADINGS.owed), text.indexOf(HEADINGS.directives))
    expect(owed).toContain("UNREAD-questions")
    expect(owed).not.toContain("- none")
  })
})

describe("derive", () => {
  test("nothing answers: done at exactly the budget, each source UNREAD in its own section and his turns UNREAD in theirs", async () => {
    const [before, text] = await run(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          derive({
            sessionID: "ses_r",
            messages: Effect.never,
            seq: Effect.never,
            sources: (since) => [source("questions", "ask", Effect.never), source("record", "directive", Effect.flatMap(since, () => Effect.never))],
          }),
        )
        yield* TestClock.adjust(BUDGET_MS - 1)
        const before = fiber.pollUnsafe() !== undefined
        yield* TestClock.adjust(1)
        return [before, yield* Fiber.join(fiber)] as const
      }),
    )
    expect(before).toBe(false)
    const between = (from: string, to: string) => text.slice(text.indexOf(from), text.indexOf(to))
    expect(between(HEADINGS.owed, HEADINGS.directives)).toContain("UNREAD-questions")
    expect(between(HEADINGS.directives, HEADINGS.rules)).toContain("UNREAD-record")
    expect(between(HEADINGS.turns, HEADINGS.never)).toContain("[UNREAD-turns] UNREAD: his turns were not read (no answer in 5 s)")
  })

  test("all read: his uncited turn verbatim, a cited one only by its row, and ended commitments only since the range began", async () => {
    const commitments = new Map([
      ["a", commitment("a", { sourceRef: "ses_r/m1", quote: Option.some("ship it") })],
      ["old", commitment("old", { state: "landed", updatedAt: "2026-01-01T00:00:00.000Z" })],
      ["new", commitment("new", { state: "landed", updatedAt: "2026-01-03T00:00:00.000Z" })],
    ])
    const text = await run(
      derive({
        sessionID: "ses_r",
        messages: Effect.succeed([{ id: "m1", type: "user", text: "ship it", at: Date.UTC(2026, 0, 2) }, { id: "m2", type: "user", text: "and keep the tail", at: Date.UTC(2026, 0, 2, 1) }]),
        seq: Effect.succeed(12),
        sources: (since) => [source("record", "directive", Effect.map(since, (from) => commitmentRowsOf({ commitments }, from)))],
      }),
    )
    expect(text).toStartWith("Checkpoint of ses_r: messages m1 to m2 (2) replaced, rows read at ledger seq 12.")
    expect(text).toContain("- a [ses_r/m1]: ship it")
    expect(text).toContain("- [ses_r/m2] and keep the tail")
    expect(text).not.toContain("- [ses_r/m1]")
    expect(text).toContain("- new directive done")
    expect(text).not.toContain("- old ")
  })
})

const commitment = (id: string, change: Partial<Commitment>): Commitment =>
  ({ id, run: "r", title: `title ${id}`, sourceKind: "owner-ask", sourceRef: `ses_r/msg_${id}`, quote: Option.none(), ownerLane: Option.none(), state: "open", updatedAt: "2026-01-02T00:00:00.000Z", after: [], ...change }) as Commitment

describe("the sources' rows", () => {
  test("commitments: the owner's as directives citing his turn; ended ones only since the last checkpoint; the rest open work", () => {
    const commitments = new Map([
      ["a", commitment("a", { quote: Option.some("his words") })],
      ["b", commitment("b", { state: "landed", updatedAt: "2026-01-03T00:00:00.000Z" })],
      ["c", commitment("c", { state: "decided", updatedAt: "2026-01-01T00:00:00.000Z" })],
      ["d", commitment("d", { sourceKind: "plan-part", ownerLane: Option.some("lane-1") })],
      ["e", commitment("e", { sourceKind: "bug", state: "landed" })],
    ])
    const rows = commitmentRowsOf({ commitments }, Option.some("2026-01-02T12:00:00.000Z"))
    expect(rows.map((each) => [each.id, each.kind, each.state, each.words, each.refs])).toEqual([
      ["a", "directive", "open", "his words", ["ses_r/msg_a"]],
      ["b", "directive", "done", "title b", ["ses_r/msg_b"]],
      ["d", "work", "open", "commitment [lane-1] title d", []],
    ])
    expect(commitmentRowsOf({ commitments }, Option.none()).map((each) => each.id)).toEqual(["a", "d"])
  })

  test("questions: only the owner's asks of this session, with when each was put; an incomplete answer is unread", async () => {
    const answer = {
      complete: true,
      held: [],
      questions: [
        { id: "q1", sessionID: "ses_r", question: "ship it?", askedAt: Date.UTC(2026, 0, 2), assume: "" },
        { id: "q2", sessionID: "ses_r", question: "to the orchestrator", askedAt: 0, to: "ses_parent", assume: "" },
        { id: "q3", sessionID: "ses_other", question: "elsewhere", askedAt: 0, assume: "" },
      ],
    }
    const rows = await Effect.runPromise(askRowsOf(answer, "ses_r"))
    expect(rows.map((each) => [each.id, each.kind, each.words, each.refs, Option.getOrNull(each.askedAt)])).toEqual([["q1", "ask", "ship it?", ["ses_r:q1"], "2026-01-02T00:00:00.000Z"]])
    expect(await Effect.runPromise(Effect.flip(askRowsOf({ questions: [], held: [] }, "ses_r")))).toBe("its store did not read")
  })

  test("queue: the items not done, waiting on their ask and the items they follow", async () => {
    const rows = await Effect.runPromise(
      queueRowsOf({ items: [{ id: "a", text: "deploy", state: "needs-you", ask: "ses_r:q1", after: ["b"] }, { id: "b", text: "done one", state: "done" }] }, "ses_r"),
    )
    expect(rows.map((each) => [each.id, each.words, each.waitsOn])).toEqual([["queue:a", "[needs-you] deploy", ["q1", "queue:b"]]])
  })

  test("units: the ones still moving or waiting on their land, as work", () => {
    const unit = (id: string, status: string) => ({ repo: "k", run: "run1", id, status, phase: "build", round: 2, head: Option.none(), landed: Option.none(), lane: Option.some("/lanes/a"), branch: Option.none(), updatedAt: "" })
    expect(unitRowsOf([unit("u1", "open"), unit("u2", "landed"), unit("u3", "accepted")]).map((each) => [each.id, each.words])).toEqual([
      ["unit:run1/u1", "open build r2 in /lanes/a"],
      ["unit:run1/u3", "accepted build r2 in /lanes/a"],
    ])
  })

  test("ledger: unrouted hand-backs, rules and the seq read from query answers", async () => {
    const cell = (value: string) => ({ _tag: "CellText", value })
    const int = (value: number) => ({ _tag: "CellInt", value })
    const answer = (rows: ReadonlyArray<ReadonlyArray<unknown>>) => ({ columns: [], rows, truncated: false })
    const [hands, rules, seq, none] = await Effect.runPromise(
      Effect.all([
        handBackRowsOf(answer([[cell("run1"), cell("u1"), cell("implementor"), int(2), cell("ready"), cell("/tmp/x.md")]])),
        ruleRowsOf(answer([[cell("D1"), cell("never deploy friday"), cell('["ses_r/msg_9"]')]])),
        seqOf(answer([[int(41)]])),
        seqOf(answer([])),
      ]),
    )
    expect(hands.map((each) => [each.id, each.words])).toEqual([["hand-back:run1/u1 implementor r2", "unrouted ready: /tmp/x.md"]])
    expect(rules.map((each) => [each.id, each.kind, each.words, each.refs])).toEqual([["D1", "rule", "never deploy friday", ["ses_r/msg_9"]]])
    expect([seq, none]).toEqual([41, 0])
  })

  test("turns: only user messages are his, cited as <session>/<message>; the cursor spans the range", () => {
    const range = rangeOf([{ id: "m1", type: "user", text: "do x", at: 0 }, { id: "m2", type: "assistant", text: "ok", at: 1 }, { id: "m3", type: "synthetic", text: "wake", at: 2 }], "ses_r", 7)
    expect(range).toEqual({ cursor: { session: "ses_r", first: "m1", last: "m3", count: 3, ledgerSeq: 7 }, turns: [{ ref: "ses_r/m1", text: "do x" }] })
  })
})
