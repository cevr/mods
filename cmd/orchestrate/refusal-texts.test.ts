// A refusal's text is what a model reads: every generated refusal, its "Field:" line included, says word for word what
// refusal-texts-1abc6873.fixture.json holds, written from the texts of that commit (the last that read the field back
// from the sentence). The calls are the law's own (refusal-examples.test.ts: a dropped field, every class against every
// kind, seeded draws) and one of each sentence those do not reach.
import { expect } from "bun:test"
import { Array as Arr, Effect, Exit, Layer, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import { answerOf, CommitmentsInput, type Reads } from "@dotfiles/opencode-orchestrate/commitments-tool"
import * as MemoryRecord from "@dotfiles/opencode-orchestrate/memory/record"
import { Command } from "@dotfiles/opencode-orchestrate/record"
import { printable } from "@dotfiles/opencode-orchestrate/printable"
import { Evidence } from "@dotfiles/opencode-orchestrate/service"
import { answer, asked, drawn, dropAsk, EVIDENCE, missing, type Pick, random, READS, reasons, RECEIPT, ROOT, SETUP, T0, types } from "./commitments-calls.fixture.ts"
import TEXTS from "./refusal-texts-1abc6873.fixture.json" with { type: "json" }

const decode = Schema.decodeUnknownSync(CommitmentsInput)

/** A call's refusal, none when it passes. */
const refusal = (input: Schema.Json, now: number, reads: Reads) =>
  Effect.map(Effect.exit(Effect.suspend(() => answerOf(decode(input), ROOT, now, reads))), (exit) => Option.map(Exit.findErrorOption(exit), String))

const why = "the work is done"
const part = { id: "n1", title: "new" }
const add = { action: "add", source_kind: "plan-part", source_ref: "plan.md:2", parts: [part] }
const assign = { action: "assign", id: "p3", owner_lane: "lane-b" }
const wait = (kind: string, ref: string) => ({ ...assign, after: [{ kind, ref }] })
const LONG = "x".repeat(201)

/** One call of each sentence the law's families do not reach. */
const ONE_EACH: ReadonlyArray<Schema.JsonObject> = [
  { ...add, parts: [] },
  { ...add, run: "two words" },
  { ...add, run: "a/b" },
  { ...add, quote: "his words" },
  { ...add, source_ref: "" },
  { ...add, source_ref: LONG },
  { ...add, plan: "" },
  { ...add, parts: [part, part] },
  { ...add, parts: [{ ...part, id: "two words" }] },
  { ...add, parts: [{ ...part, title: "" }] },
  { ...add, parts: [{ ...part, title: "two\nlines" }] },
  { ...add, parts: [{ ...part, part: "" }] },
  { ...add, parts: [{ ...part, review_by: "soon" }] },
  { ...add, parts: [{ ...part, owner_lane: "two words" }] },
  { ...add, parts: [{ ...part, owner_lane: "a@b" }] },
  { ...add, parts: [{ ...part, owner_lane: "lane-b", review_by: "2020-01-01T00:00:00Z" }] },
  { ...add, parts: [{ ...part, after: [{ kind: "commitment-closed", ref: "two words" }] }] },
  { ...add, parts: [{ ...part, after: [{ kind: "commitment-closed", ref: "nope" }] }] },
  { ...add, source_kind: "owner-answer", source_ref: "q2" },
  { ...add, source_kind: "owner-answer", source_ref: "q9" },
  { ...add, source_kind: "owner-ask", ref: "ses_root/msg_9" },
  { ...assign, owner_session: "two words" },
  { ...assign, owner_session: "a@b" },
  { ...assign, owner_lane: "a@b" },
  { ...assign, review_by: "soon" },
  { ...assign, review_by: "2020-01-01T00:00:00Z" },
  { ...assign, id: "two words" },
  wait("commitment-closed", "two words"),
  wait("commitment-closed", "nope"),
  wait("date", "soon"),
  wait("date", "2027"),
  wait("manual", "two words"),
  wait("manual", "a@b"),
  wait("commit-on-main", "two words"),
  wait("commit-on-main", "not-a-commit"),
  { action: "order", owner_lane: "lane-z", ids: ["p1"] },
  { action: "release", id: "p3" },
  { action: "release", id: "two words" },
  { action: "decide", id: "p3", why: "done", referent: { kind: "commitment", id: "p1" } },
  { action: "decide", id: "p3", why: "x y ".repeat(300), referent: { kind: "commitment", id: "p1" } },
  { action: "decide", id: "two words", why, referent: { kind: "commitment", id: "p1" } },
  { action: "decide", id: "p3", why, referent: { kind: "commitment", id: "p3" } },
  { action: "decide", id: "p3", why, referent: { kind: "commitment", id: "two words" } },
  { action: "decide", id: "p3", why, referent: { kind: "unit", id: "two words" } },
  { action: "decide", id: "p3", why, referent: { kind: "invariant", id: "two words" } },
  { action: "decide", id: "p3", why, referent: { kind: "commit", id: "not-a-commit" } },
  { action: "decide", id: "p3", why, referent: { kind: "owner-question", id: "two words" } },
  { action: "decide", id: "p3", why, referent: { kind: "receipt", path: "docs/r.json" } },
  { action: "decide", id: "p3", why, referent: { kind: "receipt", path: `${RECEIPT}.none` } },
  { action: "decide", id: "p3", why, referent: { kind: "receipt", path: `${RECEIPT}${"x".repeat(600)}` } },
  { action: "defer", id: "p3", referent: { kind: "commitment", id: "p3" } },
  { action: "defer", id: "p1", referent: { kind: "commitment", id: "p3" } },
  { action: "defer", id: "p3", referent: { kind: "commitment", id: "p2" } },
  { action: "defer", id: "p3", referent: { kind: "commitment", id: "p1" }, review_by: "soon" },
  { action: "defer", id: "p3", referent: { kind: "commitment", id: "p1" }, review_by: "2020-01-01T00:00:00Z" },
  { action: "reopen", id: "p3" },
  { action: "reopen", id: "two words" },
  { action: "word", word: "go", run: "two words" },
  { action: "word", word: "a@b" },
  { action: "route", hand_back: 99, as: "routed" },
  { action: "landed", id: "two words", head: "abc1234" },
  { action: "landed", id: "p1", head: "two words" },
  { action: "invariant", id: "two words", doc_path: "docs/record.md", anchor: "one-writer" },
  { action: "invariant", id: "one-writer", doc_path: "docs/record.md", anchor: "the-guarantee" },
  { action: "invariant", id: "three", doc_path: "docs/none.md", anchor: "three" },
  { action: "invariant", id: "three", doc_path: "docs/record.md", anchor: "ghost" },
  { action: "import", from: "register-copy.db", map: "ergo-register" },
]

/** Hosts whose readers answer otherwise: a question or a turn not readable now, git read, a register whose rows the record refuses. */
const imported = (id: string, row: Partial<Extract<Command, { _tag: "import" }>["rows"][number]["row"]>) =>
  Command.cases.import.make({ run: "r9", rows: [{ id, history: [], row: { title: "a row", sourceKind: "plan-part", sourceRef: "register", quote: Option.none(), plan: Option.none(), part: Option.none(), rank: Option.none(), ownerLane: Option.none(), ownerSession: Option.none(), state: "open", startedAt: Option.none(), reviewBy: Option.none(), head: Option.none(), requestPath: Option.none(), landedCommit: Option.none(), decidedWhy: Option.none(), createdAt: "2026-12-15T10:00:00Z", updatedAt: "2026-12-15T10:00:00Z", after: [], ...row } }] })
const HOSTS: ReadonlyArray<readonly [Reads, ReadonlyArray<Schema.JsonObject>]> = [
  [{ ...READS, landed: () => Effect.succeed(false) }, [{ action: "decide", id: "p3", why, referent: { kind: "commit", id: "abc1234" } }]],
  [
    { ...READS, question: (ref) => Effect.succeed(Option.some({ ref, answered: Option.none() })) },
    [{ action: "decide", id: "p3", why, referent: { kind: "owner-question", id: "q1" } }],
  ],
  [
    {
      ...READS,
      question: () => Effect.fail(printable("the questions plugin did not answer, so the owner question cannot be read now; try again")),
      turn: () => Effect.fail(printable("the session's turns could not be read now; try again")),
    },
    [{ action: "decide", id: "p3", why, referent: { kind: "owner-question", id: "q1" } }, { ...add, source_kind: "owner-ask" }, { ...add, source_kind: "owner-answer", source_ref: "q1" }],
  ],
  ...[
    imported("two words", {}),
    imported("r-1", { state: "landed" }),
    imported("r-1", { state: "decided" }),
    imported("r-1", { ownerLane: Option.some("lane-r") }),
    imported("r-1", { head: Option.some("not-a-commit") }),
    imported("r-1", { createdAt: "soon" }),
    imported("r-1", { requestPath: Option.some("") }),
  ].map((command) => [{ ...READS, register: () => Effect.succeed({ command, counts: "1 in" }) }, [{ action: "import", from: "register-copy.db", map: "ergo-register" }]] as const),
]

/** The refusals of `calls` on one fresh record in seed's state, its passing decides reopened. */
const seeded = (seed: number, calls: (pick: Pick) => ReadonlyArray<Schema.Json>, reads: Reads = READS, no = false) =>
  Effect.gen(function* () {
    const pick = random(seed)
    asked(pick)
    for (const [at, setup] of SETUP(pick).entries()) expect(Option.isNone(yield* refusal(setup, T0 + at, READS))).toBe(true)
    if (no) answer("ses_root:q7", dropAsk("p3", "three"), T0 + 60_000, types("no, keep it"))
    return yield* Effect.forEach(calls(pick), (input, at) => {
      const now = T0 + 100_000 + at * 1000
      const made = decode(input)
      return Effect.tap(refusal(input, now, reads), (refused) =>
        Effect.when(refusal({ action: "reopen", id: made.id ?? "" }, now + 500, READS), Effect.succeed(Option.isNone(refused) && made.action === "decide")),
      )
    })
  }).pipe(Effect.provide(Layer.merge(MemoryRecord.layer, Layer.succeed(Evidence, EVIDENCE))))

const over = (seeds: number, calls: (pick: Pick) => ReadonlyArray<Schema.Json>, reads: Reads = READS) => Effect.map(Effect.forEach(Arr.range(1, seeds), (seed) => seeded(seed, calls, reads)), Arr.flatten)

it.effect("every generated refusal says word for word what the fixture holds", () =>
  Effect.gen(function* () {
    const said = yield* Effect.all([
      over(8, () => missing),
      over(8, () => reasons),
      over(40, (pick) => Array.from({ length: 12 }, () => drawn(pick))),
      over(4, () => ONE_EACH),
      seeded(1, () => [{ action: "decide", id: "p3", why, referent: { kind: "commitment", id: "p1" } }], READS, true),
      ...HOSTS.map(([reads, calls]) => over(1, () => calls, reads)),
    ])
    const texts = Arr.dedupe(said.flat().flatMap(Option.toArray)).toSorted()
    expect(texts).toEqual(TEXTS)
  }),
)
