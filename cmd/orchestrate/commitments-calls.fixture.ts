// The record states and calls the commitments laws run over (refusal-examples.test.ts, installed-model.test.ts): a
// seeded generator, the setups, every action's full call, and the owner's questions the questions plugin holds, some
// answered about this commitment and some about another.
import { Array as Arr, Effect, Option, type Schema } from "effect"
import { ACTIONS, type AnsweredSeen, type MessageSeen, type Reads, REQUIRED, userTurnOf } from "@dotfiles/opencode-orchestrate/commitments-tool"
import { type DocumentRead, evidenceOf, REASON_CLASSES, REFERENT_KINDS, type QuestionSeen, type ReceiptSeen, type ReferentInput, EVIDENCE_ROOT } from "@dotfiles/opencode-orchestrate/reasons"
import { printable } from "@dotfiles/opencode-orchestrate/printable"

export const T0 = Date.parse("2026-12-15T10:00:00.000Z")
export const ROOT = { id: "ses_root", role: "root" } as const
export const RECEIPT = `${EVIDENCE_ROOT}/r1/receipt.json`
/** The committed documents: docs/record.md states the guarantees (its headings), README.md only its title. */
export const DOC = "docs/record.md"
export const HEADING = "the-guarantee"
const document = (path: string, anchors: ReadonlyArray<string>) => [path, { path, blob: "d".repeat(40), commit: "e".repeat(40), anchors }] as const
export const RECEIPTS: ReadonlyMap<string, ReceiptSeen> = new Map([[RECEIPT, { path: RECEIPT, receiptSha: "a".repeat(64), outputSha: "b".repeat(64), exit: 0, run: "r1", checkout: "c".repeat(40) }]])
export const DOCUMENTS: ReadonlyMap<string, DocumentRead> = new Map([document(DOC, ["one-writer", "inv-2", HEADING]), document("README.md", ["scratch-project"])])
export const EVIDENCE = evidenceOf(RECEIPTS, DOCUMENTS)

/** What he is asked: the question's words, and the commitment its closing option closes (none: a question that closes nothing). */
export interface About {
  readonly question: string
  readonly commitment: Option.Option<string>
}
/** The question that asks to drop `id`, naming it as its field. */
export const dropAsk = (id: string, title: string): About => ({ question: `May I drop ${id}: ${title}?`, commitment: Option.some(id) })
/** A question that closes nothing, whatever its words name. */
export const plainAsk = (question: string): About => ({ question, commitment: Option.none() })

/** His answer: its text, and whether it is his pick of the option that closes the question's commitment. */
export interface Said {
  readonly answer: string
  readonly closes: boolean
}
/** His pick of the closing option of a drop ask of `id`. */
export const picks = (id: string): Said => ({ answer: `Yes, drop ${id}`, closes: true })
/** His pick of the option that keeps `id`. */
export const keeps = (id: string): Said => ({ answer: `No, keep ${id}`, closes: false })
/** Words he typed, whatever they say. */
export const types = (answer: string): Said => ({ answer, closes: false })

type Held = QuestionSeen & About
/** The owner's questions as the questions plugin holds them now: what a decide reads, and what a refusal's help lists. */
export const world = { questions: new Map<string, Held>() }
const heldOf = (ref: string, about: About, said: Option.Option<Said & { readonly at: number }>): Held => ({
  ...about,
  ref,
  answered: Option.map(said, ({ answer, closes, at }) => ({ answer, at, closes: Option.filter(about.commitment, () => closes) })),
})
/** He answers `about`, asked as `ref`, at `at`. */
export const answer = (ref: string, about: About, at: number, said: Said) => world.questions.set(ref, heldOf(ref, about, Option.some({ ...said, at })))
const asks = (id: string, about: About, said: Option.Option<Said>): readonly [string, Held] => [`ses_root:${id}`, heldOf(`ses_root:${id}`, about, Option.map(said, (each) => ({ ...each, at: T0 + 60_000 })))]
/**
 * The questions a run starts with: none, or a draw of q1 (about the owner's o1), q5 (about the owner's o2) and q3
 * (about the plan's p3), answered, and q2, open.
 */
export const asked = (pick: (below: number) => number) => {
  const answering = pick(2) === 0
  world.questions = new Map(
    Arr.filter(
      [
        asks("q1", dropAsk("o1", "the dock row"), Option.some(picks("o1"))),
        asks("q5", dropAsk("o2", "the badge"), Option.some(picks("o2"))),
        asks("q3", dropAsk("p3", "three"), Option.some(picks("p3"))),
        asks("q2", plainAsk("Which port?"), Option.none()),
      ],
      () => answering && pick(3) !== 0,
    ),
  )
}
export const MESSAGES: ReadonlyArray<MessageSeen> = [{ id: "msg_1", type: "user", text: "ship the dock row", at: T0 - 1000 }]
export const READS: Reads = {
  facts: () => Effect.succeed({ now: T0, onMain: new Set(), gone: new Set() }),
  register: () => Effect.fail(printable("the register is not a readable SQLite file")),
  checkout: "/nonexistent/refusal-examples",
  question: (ref) => Effect.sync(() => Option.fromUndefinedOr(world.questions.get(ref))),
  turn: (ref) => Effect.succeed(userTurnOf(MESSAGES, ROOT.id, ref)),
  answered: Effect.sync(() => [...world.questions.values()].flatMap((each): ReadonlyArray<AnsweredSeen> => Option.match(each.answered, { onNone: () => [], onSome: ({ at }) => [{ ref: each.ref, commitment: each.commitment, at }] }))),
}

/** mulberry32: a seeded generator. */
export const random = (seed: number) => {
  let state = seed >>> 0
  return (below: number) => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below
  }
}
export type Pick = ReturnType<typeof random>
export const oneOf = <A>(pick: Pick, items: ReadonlyArray<A>): A => Option.getOrThrow(Arr.get(items, pick(items.length)))

/** The titles of the rows SETUP adds, by id. */
export const TITLES: ReadonlyMap<string, string> = new Map([["p1", "one"], ["p2", "two"], ["p3", "three"], ["o1", "the dock row"], ["o2", "the badge"]])

/** The record states the calls run over: three plan rows and an owner's row; some of them owned, decided or deferred; a declared invariant or none. */
export const SETUP = (pick: Pick): ReadonlyArray<Schema.Json> => {
  const declared = pick(3) !== 0
  return [
    ...Arr.filter([{ action: "invariant", id: "one-writer", doc_path: "docs/record.md", anchor: "one-writer" }], () => declared),
    { action: "add", source_kind: "plan-part", source_ref: "plan.md:1", parts: [{ id: "p1", title: "one" }, { id: "p2", title: "two" }, { id: "p3", title: "three" }] },
    { action: "add", source_kind: "owner-ask", source_ref: "ses_root/msg_1", parts: [{ id: "o1", title: "the dock row" }, { id: "o2", title: "the badge" }] },
    ...Arr.filter([{ action: "assign", id: "p1", owner_lane: "lane-a" }], () => pick(2) === 0),
    ...Arr.filter([{ action: "decide", id: "p2", why: "held by the invariant", reason_class: "guarantee", referent: { kind: "invariant", id: "one-writer" } }], () => declared && pick(2) === 0),
    ...Arr.filter([{ action: "defer", id: "p3", reason_class: "dependency", referent: { kind: "commitment", id: "p1" } }], () => pick(3) === 0),
  ]
}

export const FULL: Readonly<Record<(typeof ACTIONS)[number], Schema.JsonObject>> = {
  add: { action: "add", source_kind: "plan-part", source_ref: "plan.md:2", parts: [{ id: "n1", title: "new" }] },
  assign: { action: "assign", id: "p1", owner_lane: "lane-b" },
  order: { action: "order", owner_lane: "lane-a", ids: ["p1"] },
  release: { action: "release", id: "p1" },
  decide: { action: "decide", id: "p3", why: "held by the invariant", referent: { kind: "invariant", id: "one-writer" } },
  defer: { action: "defer", id: "p3", referent: { kind: "commitment", id: "p1" } },
  reopen: { action: "reopen", id: "p2" },
  seen: { action: "seen", ids: ["p2"] },
  word: { action: "word", word: "go" },
  route: { action: "route", hand_back: 1, as: "routed" },
  landed: { action: "landed", id: "p1", head: "abc1234" },
  invariant: { action: "invariant", id: "inv-2", doc_path: "docs/record.md", anchor: "inv-2" },
  list: { action: "list" },
  history: { action: "history", id: "p1" },
  import: { action: "import", from: "register-copy.db", map: "ergo-register" },
}

export const REFERENT: Readonly<Record<(typeof REFERENT_KINDS)[number], ReferentInput>> = {
  invariant: { kind: "invariant", id: "one-writer" },
  "spec-item": { kind: "spec-item", id: "s1" },
  commitment: { kind: "commitment", id: "p1" },
  unit: { kind: "unit", id: "u1" },
  "owner-question": { kind: "owner-question", id: "q1" },
  receipt: { kind: "receipt", path: RECEIPT },
  commit: { kind: "commit", id: "abc1234" },
}

/** Every required field of every action, dropped from its full call. */
export const missing: ReadonlyArray<Schema.Json> = ACTIONS.flatMap((action) => REQUIRED[action].map((field) => Object.fromEntries(Object.entries(FULL[action]).filter(([key]) => key !== field))))
/** Every class against every kind, as a decide and a defer, on a plan's row, an owner's and an id no row has. */
export const reasons: ReadonlyArray<Schema.Json> = ["p3", "o1", "o2", "nope"].flatMap((id) =>
  REASON_CLASSES.flatMap((reason_class) => REFERENT_KINDS.flatMap((kind): ReadonlyArray<Schema.JsonObject> => [{ action: "decide", id, why: "no longer needed here", reason_class, referent: REFERENT[kind] }, { action: "defer", id, reason_class, referent: REFERENT[kind] }])),
)
/** Calls drawn from pools of real and unreal values. */
export const drawn = (pick: Pick): Schema.Json => {
  const id = oneOf(pick, ["p1", "p2", "p3", "o1", "o2", "nope", " p1 "])
  const referent = oneOf<Schema.Json>(pick, [...Object.values(REFERENT), { kind: "invariant", id: "never-declared" }, { kind: "owner-question", id: "q2" }, { kind: "owner-question", id: "q3" }, { kind: "owner-question", id: "q5" }, { kind: "owner-question", id: "q9" }, { kind: "receipt", path: "/nonexistent/elsewhere/r.json" }, { kind: "commitment", id: "nope" }])
  const fields: ReadonlyArray<Schema.JsonObject> = [
    { id },
    { owner_lane: oneOf(pick, ["lane-a", "/nonexistent/.work/mods/lane-c", "two words", "root"]) },
    { reason_class: oneOf(pick, REASON_CLASSES) },
    { referent },
    { why: oneOf(pick, ["the work is done", ""]) },
    { ref: oneOf(pick, ["q1", "q2", "q3", "q5", "ses_root/msg_1", "ses_root/msg_9"]) },
    { head: oneOf(pick, ["abc1234", "not-a-commit"]) },
    { ids: [oneOf(pick, ["p1", "nope"])] },
    { word: oneOf(pick, ["go", "two words"]) },
    { after: [{ kind: oneOf(pick, ["manual", "commitment-closed"]), ref: oneOf(pick, ["go", "nope", "p1"]) }] },
    { source_kind: oneOf(pick, ["plan-part", "owner-ask", "owner-answer"]) },
    { parts: [{ id: oneOf(pick, ["p1", "n2"]), title: "a part" }] },
  ]
  return Object.fromEntries([["action", oneOf(pick, ACTIONS)], ...fields.filter(() => pick(3) === 0).flatMap((each) => Object.entries(each))])
}
