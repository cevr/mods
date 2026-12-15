// The `commitments` and `follow_up` tools' pure parts: which fields each action takes, each call's command, the words
// of the answers, and the record's section (counts, at most ten ids a standing, owner-sourced first, the call that
// lists the rest), said again only when its ids change. The handlers over a store, refusals included, run on the
// simulated host (cmd/orchestrate/commitments.sim.test.ts).
import { describe, expect, test } from "bun:test"
import { Array as Arr, Hash, Match, Option, Result, Schema, SchemaAST } from "effect"
import {
  CUT,
  dropOf,
  type MessageSeen,
  userTurnOf,
  questionRefOf,
  quoteOf,
  reasonOfInput,
  type Turn,
  type Word,
  withWords,
  beforeStart,
  type CommitmentsInput,
  commandOf,
  CommitmentsInput as CommitmentsSchema,
  doneAnswer,
  followUpCommandOf,
  FollowUpInput,
  historyAnswer,
  inputRefusal,
  landClaimsOf,
  laneLine,
  listAnswer,
  listedOf,
  sectionKeys as printedKeys,
  sectionOf as printedSection,
  workLandedOf,
} from "./commitments-tool.ts"

/** The section and its keys, read as the text they print. */
const sectionOf = (listed: Parameters<typeof printedSection>[0]): ReadonlyArray<string> => printedSection(listed)
const sectionKeys = (listed: Parameters<typeof printedKeys>[0]): ReadonlyArray<string> => printedKeys(listed)
import { type Actor, Command, type Context, contextForFiling, EMPTY, fold, type RecordEvent, type Snapshot, type StoredEvent } from "./record.ts"
import { decideCommand as decideBounded, type Facts } from "./standing.ts"
import { printable } from "./printable.ts"
import { TEXT_MAX } from "./record.ts"
import { REASON_CLASSES } from "./reasons.ts"

const decideCommand = (snapshot: Snapshot, command: Command, context: Context) =>
  decideBounded(snapshot, command, contextForFiling(context, command, (text) => (Hash.string(text) >>> 0).toString(16).padStart(64, "0")))

const T0 = Date.parse("2026-11-22T10:00:00.000Z")
const ROOT: Actor = { id: "ses_root", role: "root" }
const WORKER: Actor = { id: "ses_worker", role: "worker" }
const facts: Facts = { now: T0, onMain: new Set(), gone: new Set() }
/** The record with the invariant its decisions rest on declared, and a decision's guarantee on it. */
const DECLARED = fold(EMPTY, Result.getOrThrow(decideCommand(EMPTY, Command.cases.invariant.make({ id: "one-writer", anchor: "one-writer", observed: { path: "docs/record.md", blob: "b".repeat(40), commit: "c".repeat(40) } }), { actor: ROOT, now: T0 })))
const GUARANTEED = { reason_class: "guarantee", referent: { kind: "invariant", id: "one-writer" } } as const

type Writing = Parameters<typeof commandOf>[1]
/** The command a call makes; a test's call always makes one. */
const commandIn = (input: CommitmentsInput & { readonly action: Writing }): Command => Result.getOrThrow(commandOf(input, input.action))

interface Played {
  readonly snapshot: Snapshot
  readonly events: ReadonlyArray<RecordEvent>
}
/** The record after `commands`, each by `actor` at `T0` plus its index in seconds; every one is taken. */
const played = (commands: ReadonlyArray<Command>, actor: Actor = ROOT): Played =>
  commands.reduce(
    (held: Played, command, at) => {
      const events = Result.getOrThrow(decideCommand(held.snapshot, command, { actor, now: T0 + at * 1000 }))
      return { snapshot: fold(held.snapshot, events), events: [...held.events, ...events] }
    },
    { snapshot: DECLARED, events: [] },
  )
const stored = (events: ReadonlyArray<RecordEvent>): ReadonlyArray<StoredEvent> => events.map((event, at) => ({ ...event, seq: at + 1 }))

const parts = (ids: ReadonlyArray<string>) => ids.map((id) => ({ id, title: `the ${id} part` }))
const add = (ids: ReadonlyArray<string>, source_kind: "plan-part" | "owner-answer" = "plan-part") =>
  commandIn({ action: "add", source_kind, source_ref: "plan.md:1", parts: parts(ids) })
const assign = (id: string, owner_lane: string, after: CommitmentsInput["after"] = []) => commandIn({ action: "assign", id, owner_lane, after })

describe("inputRefusal", () => {
  test("a field the action does not use is no refusal (the call ignores it); a field it needs is", () => {
    expect(inputRefusal({ action: "release", id: "a", why: "x" })).toEqual(Option.none())
    expect(inputRefusal({ action: "decide", id: "a" })).toEqual(Option.some("commitments: decide needs why."))
    expect(inputRefusal({ action: "list" })).toEqual(Option.none())
    expect(inputRefusal({ action: "seen", ids: ["o1"] })).toEqual(Option.none())
    expect(inputRefusal({ action: "seen" })).toEqual(Option.some("commitments: seen needs ids."))
  })
})

describe("decodeRefusal", () => {
  // A GitHub token's shape, from parts, its body invented.
  const token = ["gh", "p_", "Cn4ry7Xq2Wv9Lm3Bt8Zs1Kd6Hf0Jp5Rg4Ty2"].join("")
  const refusalOf = <A>(input: A) =>
    Result.match(Schema.decodeUnknownResult(CommitmentsSchema)(input), { onFailure: (error) => error.message, onSuccess: () => "decoded" })
  test("names a stray key by its position, a declared field by its name, and repeats no key or value the caller wrote", () => {
    // The root's call ignores a key its top level does not know (never read); the worker's follow_up still refuses one.
    expect(refusalOf({ action: "release", id: "a", validated: true, [token]: 1 })).toBe("decoded")
    const followUpRefusal = Result.match(Schema.decodeUnknownResult(FollowUpInput)({ id: "a", title: "t", reason_class: "dependency", referent: { kind: "commitment", id: "b" }, validated: true, [token]: 1 }), { onFailure: (error) => error.message, onSuccess: () => "decoded" })
    expect(followUpRefusal).toBe("the call takes no key at position 5, 6 of its 6 (2 refused); a key's text is not repeated")
    expect(refusalOf({ action: "add", source_kind: "plan-part", source_ref: "p", parts: [{ id: "x", [token]: 1 }] })).toBe(
      "the call's parts[0] takes no key at position 2 of its 2 (1 refused); a key's text is not repeated; the call's parts[0].title is missing",
    )
    expect(refusalOf({ action: "list", standing: token })).toBe("the call's standing is not a value it takes; the value is not repeated")
    expect(refusalOf({ action: token })).toBe("the call's action is not a value it takes; the value is not repeated")
  })

  // Why a path names its keys as they are: every key on it is one the struct declares. No field is a record of free
  // keys (an index signature), so a key the caller chose is only ever a stray, named by its position.
  test("neither input has a field of free keys: a refusal's path holds only declared names", () => {
    const freeKeys = (ast: SchemaAST.AST): number =>
      Match.value(ast).pipe(
        Match.tag("Objects", (objects) => objects.indexSignatures.length + Arr.reduce(objects.propertySignatures, 0, (sum, each) => sum + freeKeys(each.type))),
        Match.tag("Union", (union) => Arr.reduce(union.types, 0, (sum, each) => sum + freeKeys(each))),
        Match.tag("Arrays", (arrays) => Arr.reduce([...arrays.elements, ...arrays.rest], 0, (sum, each) => sum + freeKeys(each))),
        Match.tag("Declaration", (declaration) => Arr.reduce(declaration.typeParameters, 0, (sum, each) => sum + freeKeys(each))),
        Match.orElse(() => 0),
      )
    expect([freeKeys(CommitmentsSchema.ast), freeKeys(FollowUpInput.ast)]).toEqual([0, 0])
    // The walk sees one: a record of free keys counts.
    expect(freeKeys(Schema.Struct({ a: Schema.Record(Schema.String, Schema.Number) }).ast)).toBe(1)
  })
})

describe("commandOf", () => {
  test("a review_by that is not an ISO time makes no command, and says which", () => {
    const refused = commandOf({ action: "assign", id: "p1", owner_lane: "u1", review_by: "next week" }, "assign")
    expect(Result.match(refused, { onFailure: (why) => why, onSuccess: () => "made" })).toBe("commitments: the review_by is not an ISO time; the value is not repeated")
  })

  // 76 of 206 commitments calls failed in a day, most a decide or defer with its why and no reason_class, each retried
  // after a docs read. The class follows from the referent's kind where only one class takes it (and a decide takes
  // only a guarantee); every other shape is refused with one line that names each class and what it needs.
  test("a decide or defer with no reason_class takes the one class its referent allows, else one line says each class's need", () => {
    const REFERENTS = [
      { kind: "invariant", id: "one-writer" },
      { kind: "commitment", id: "p1" },
      { kind: "owner-question", id: "q1" },
      { kind: "receipt", path: "tmp/orchestrate/r/receipt.json" },
    ] as const
    for (const action of ["decide", "defer"] as const)
      for (const referent of REFERENTS) {
        const bare = reasonOfInput("commitments", action, { referent }, Option.some("ses_root"))
        const allowed = REASON_CLASSES.filter((reasonClass) => Result.isSuccess(reasonOfInput("commitments", action, { reason_class: reasonClass, referent }, Option.some("ses_root"))))
        const derivable = allowed.filter((each) => action === "defer" || each === "guarantee")
        Result.match(bare, {
          // A derived class is the only one the explicit call could have named and been taken: nothing weaker passes.
          onSuccess: (reason) => {
            expect(derivable).toEqual([reason.reasonClass])
            expect(reasonOfInput("commitments", action, { reason_class: reason.reasonClass, referent }, Option.some("ses_root"))).toEqual(bare)
          },
          onFailure: (why) => {
            expect(derivable.length === 1 && referent.kind !== "owner-question").toBe(false)
            expect(why.includes("\n")).toBe(false)
            for (const need of ["guarantee", "dependency", "measured", "invariant", "commitment", "receipt", "owner-question"]) expect(why).toContain(need)
          },
        })
      }
    expect(Result.map(reasonOfInput("commitments", "decide", { referent: { kind: "invariant", id: "one-writer" } }), (reason) => reason.reasonClass)).toEqual(Result.succeed("guarantee"))
    expect(Result.map(reasonOfInput("commitments", "defer", { referent: { kind: "commitment", id: "p1" } }), (reason) => reason.reasonClass)).toEqual(Result.succeed("dependency"))
    expect(Result.isFailure(reasonOfInput("commitments", "decide", {}))).toBe(true)
  })

  test("a worker's follow-up is one unowned follow-up commitment, sourced to its call, with the owner it suggests", () => {
    const input = { id: "f1", title: "a missing test", suggest_owner: "u2", reason_class: "dependency", referent: { kind: "commitment", id: "p1" } } as const
    const command = followUpCommandOf(input, "ses_worker", "call_9", { reason: { reasonClass: "dependency", referent: "commitment/p1" }, observed: Option.none() })
    const before = played([add(["p1"])])
    const events = Result.getOrThrow(decideCommand(before.snapshot, command, { actor: WORKER, now: T0 }))
    const snapshot = fold(before.snapshot, events)
    const row = Option.fromUndefinedOr(snapshot.commitments.get("f1"))
    expect(Option.map(row, (each) => [each.sourceKind, each.sourceRef, each.ownerLane, each.state])).toEqual(Option.some(["follow-up", "ses_worker:call_9", Option.none(), "open"]))
    // The suggestion is the promise's own field: the event keeps it; the row (Ergo's columns) has none.
    expect(Arr.map(events, (event) => event.happening)).toEqual([expect.objectContaining({ suggestOwner: Option.some("u2") })])
  })
})

describe("the answers", () => {
  test("add with three parts answers their ids, unowned; list shows each with its standing", () => {
    const command = add(["p1", "p2", "p3"])
    const { snapshot, events } = played([command])
    expect<string>(doneAnswer(command, events, snapshot)).toBe("commitments: added p1, p2, p3. Unowned until assigned: p1, p2, p3.")
    expect(listAnswer({ action: "list" }, snapshot, facts).split("\n")).toEqual([
      "commitments: 3",
      ...["p1", "p2", "p3"].map((id) => `${id} [unowned] -: the ${id} part (plan-part plan.md:1; default)`),
    ])
    expect<string>(listAnswer({ action: "list", standing: "held" }, snapshot, facts)).toBe("commitments: none match.")
  })

  test("an order answers every open commitment of its owner, started or not", () => {
    const order = commandIn({ action: "order", owner_lane: "u1", ids: ["p1"] })
    const before = played([add(["p1", "p2", "p3"]), assign("p1", "u1"), assign("p2", "u1")])
    const events = Result.getOrThrow(decideCommand(before.snapshot, order, { actor: ROOT, now: T0 + 9000 }))
    expect<string>(doneAnswer(order, events, fold(before.snapshot, events))).toBe("commitments: started p1. u1's open commitments, each placed by this order: p1, p2.")
  })

  test("a root's decision on what the owner approved says the owner is told; history lists each event", () => {
    const decide = commandIn({ action: "decide", id: "o1", why: "not needed", ...GUARANTEED })
    const { snapshot, events } = played([add(["o1"], "owner-answer"), decide])
    expect<string>(doneAnswer(decide, events.slice(1), snapshot)).toBe("commitments: o1 closed by decision, guarantee invariant/one-writer. The owner approved it: they are told, and can have it reopened.")
    const history = historyAnswer("o1", stored(events)).split("\n")
    expect(history.slice(1).map((line) => line.split(" ").slice(2, 7).join(" "))).toEqual(["promised by root ses_root", "decided open → decided by"])
    expect<string>(historyAnswer("nope", [])).toBe("commitments: nope has no history: no such commitment.")
  })
})

describe("the section", () => {
  test("counts by standing, ten ids a standing with owner-sourced first, the rest by the list call; quiet when only held", () => {
    const plan = Arr.makeBy(11, (at) => `p${String(at + 1).padStart(2, "0")}`)
    const listed = played([add(plan), add(["o1"], "owner-answer")])
    expect(sectionOf(listedOf(listed.snapshot, facts))).toEqual([
      'Commitments: 12 open (12 unowned, 0 orphaned, 0 overdue, 0 due, 0 held). Only held is quiet: own (commitments({ action: "assign" })), order or decide each listed one.',
      '- unowned: o1, p01, p02, p03, p04, p05, p06, p07, p08, p09, and 2 more: commitments({ action: "list", standing: "unowned" })',
    ])
    const held = played([add(plan), add(["o1"], "owner-answer"), ...[...plan, "o1"].map((id) => assign(id, "root", [{ kind: "manual", ref: "later" }]))])
    expect(sectionOf(listedOf(held.snapshot, facts))).toEqual([])
  })

  test("a close by a session with no earlier event in the run is allowed, flagged in its history and the notice, and listed first", () => {
    const [rootA, otherC]: ReadonlyArray<Actor> = [{ id: "ses_a", role: "root" }, { id: "ses_c", role: "root" }]
    const steps: ReadonlyArray<readonly [Command, Actor]> = [
      [add(["own-1", "own-2"], "owner-answer"), rootA],
      [commandIn({ action: "decide", id: "own-2", why: "done another way", ...GUARANTEED }), otherC],
      [commandIn({ action: "decide", id: "own-1", why: "folded into own-2", ...GUARANTEED }), rootA],
    ]
    const after = steps.reduce(
      (held: Played, [command, actor], at) => {
        const events = Result.getOrThrow(decideCommand(held.snapshot, command, { actor, now: T0 + at * 1000 }))
        return { snapshot: fold(held.snapshot, events), events: [...held.events, ...events] }
      },
      { snapshot: DECLARED, events: [] },
    )
    const flags = after.events.flatMap((event) => Match.value(event.happening).pipe(Match.tag("decided", (happened) => [[event.subjectId, event.actor.id, happened.outsideRun]]), Match.orElse(() => [])))
    expect(flags).toEqual([
      ["own-2", "ses_c", Option.some(true)],
      ["own-1", "ses_a", Option.some(false)],
    ])
    expect(sectionOf(listedOf(after.snapshot, facts)).at(-1)).toBe(
      '- closed by decision, not yet seen by the owner: own-2 (run default, by ses_c, outside its run), own-1 (run default, by ses_a). Once the owner has seen them, record it: commitments({ action: "seen", ids: ["own-2","own-1"] })',
    )
    // C has acted in the run since (its close of own-2): its reopen is not flagged.
    const reopened = Result.getOrThrow(decideCommand(after.snapshot, commandIn({ action: "reopen", id: "own-1" }), { actor: otherC, now: T0 + 9000 }))
    expect(reopened.flatMap((event) => Match.value(event.happening).pipe(Match.tag("reopened", (happened) => [happened.outsideRun]), Match.orElse(() => [])))).toEqual([Option.some(false)])
    // History is append-only: C reopens own-2 and decides it again, unflagged now (it has acted in the run); the first,
    // flagged close stays in the history as written.
    const again = [commandIn({ action: "reopen", id: "own-2" }), commandIn({ action: "decide", id: "own-2", why: "done another way, again", ...GUARANTEED })].reduce(
      (held: Played, command, at) => {
        const events = Result.getOrThrow(decideCommand(held.snapshot, command, { actor: otherC, now: T0 + 10_000 + at * 1000 }))
        return { snapshot: fold(held.snapshot, events), events: [...held.events, ...events] }
      },
      after,
    )
    const own2 = again.events.filter((event) => event.subjectId === "own-2").flatMap((event) => Match.value(event.happening).pipe(Match.tag("decided", (happened) => [[event.happening._tag, happened.outsideRun]]), Match.tag("reopened", (happened) => [[event.happening._tag, happened.outsideRun]]), Match.orElse(() => [])))
    expect(own2).toEqual([
      ["decided", Option.some(true)],
      ["reopened", Option.some(false)],
      ["decided", Option.some(false)],
    ])
    expect(historyAnswer("own-2", stored(again.events.filter((event) => event.subjectId === "own-2"))).split("\n").filter((line) => line.includes(" decided open → decided by "))).toHaveLength(2)
  })

  test("the notices line lists at most ten, then how many more and the call that lists them", () => {
    const ids = Arr.makeBy(25, (at) => `n${String(at + 1).padStart(2, "0")}`)
    const closed = played([add(ids, "owner-answer"), ...ids.map((id) => commandIn({ action: "decide", id, why: "not needed", ...GUARANTEED }))])
    const lines = sectionOf(listedOf(closed.snapshot, facts))
    expect(lines.at(-1)).toBe(
      `- closed by decision, not yet seen by the owner: ${ids
        .slice(0, 10)
        .map((id) => `${id} (run default, by ses_root)`)
        .join(", ")}, and 15 more: commitments({ action: "list", all: true }). Once the owner has seen them, record it: commitments({ action: "seen", ids: [${ids.slice(0, 10).map((id) => `"${id}"`).join(",")}] })`,
    )
  })

  test("at 5,000 commitments, unrouted hand-backs and unseen notices among them, the section stays a few short lines", () => {
    const total = 5000
    const ids = Arr.makeBy(total, (at) => `c${at}`)
    const plugin: Actor = { id: "orchestrate-status", role: "plugin" }
    const steps: ReadonlyArray<readonly [Command, Actor]> = [
      ...Arr.chunksOf(ids, 50).map((chunk, at): readonly [Command, Actor] => [add(chunk, Match.value(at % 2).pipe(Match.when(0, () => "owner-answer" as const), Match.orElse(() => "plan-part" as const))), ROOT]),
      ...ids.filter((_, at) => at % 3 === 0).map((id, at): readonly [Command, Actor] => [assign(id, `L${at % 7}`), ROOT]),
      ...Arr.makeBy(40, (at): readonly [Command, Actor] => [
        Command.cases.hand_back.make({ run: "default", ownerLane: `L${at % 7}`, role: "implementor", session: "ses_worker", verdict: "ready", claims: [] }),
        plugin,
      ]),
      ...ids.filter((_, at) => at % 100 === 1).map((id): readonly [Command, Actor] => [commandIn({ action: "decide", id, why: "not needed", ...GUARANTEED }), ROOT]),
    ]
    const after = steps.reduce((held, [command, actor], at) => fold(held, Result.getOrThrow(decideCommand(held, command, { actor, now: T0 + at }))), DECLARED)
    const lines = sectionOf(listedOf(after, { ...facts, gone: new Set(["L1", "L2"]) }))
    expect(lines.length).toBeLessThanOrEqual(8)
    expect(lines.filter((line) => line.length > 800)).toEqual([])
  })

  test("its keys change only when its set of ids changes", () => {
    const first = sectionKeys(listedOf(played([add(["a", "b"])]).snapshot, facts))
    const second = sectionKeys(listedOf(played([add(["a", "b"]), assign("a", "root")]).snapshot, facts))
    expect(first).toEqual(["commitment:unowned:a", "commitment:unowned:b"])
    expect(second).toEqual(["commitment:unowned:b", "commitment:due:a"])
  })
})

describe("the lane's answer", () => {
  test("the record's line goes before the implementor's start, which stays last", () => {
    const answer = ["Lane u1 made at /w/u1.", "Start its implementor:", "agent({ … })"].join("\n")
    expect(beforeStart(answer, laneLine("u1", ["u1", "f1"])).split("\n")).toEqual([
      "Lane u1 made at /w/u1.",
      'Commitments of u1: u1, f1. A land of its lane (orchestrate land, the work tool\'s) claims the head it merges; commitments({ action: "list", owner: "u1" }) lists them.',
      "Start its implementor:",
      "agent({ … })",
    ])
    expect(beforeStart("one\ntwo", printable("x"))).toBe("one\nx\ntwo")
  })
})

describe("a land event", () => {
  const PUSHED = { action: "land", source: "/code/app", path: "/code/.work/app/integrate", rifts: ["/code/.work/app/u1"], pushed: "abc1234", landed: [{ path: "/code/.work/app/u1", head: "def5678" }] }

  test("a pushed work land's metadata is the event; a land that did not push, another action or an older plugin's metadata is none", () => {
    expect(workLandedOf(PUSHED)).toEqual(Option.some([{ path: "/code/.work/app/u1", head: "def5678" }]))
    const { pushed: _pushed, landed: _landed, ...checked } = PUSHED
    expect([workLandedOf(checked), workLandedOf({ ...PUSHED, action: "list" }), workLandedOf({ ...PUSHED, landed: "u1" }), workLandedOf({}), workLandedOf("Landed 1 workspace(s)")]).toEqual(
      Array.from({ length: 5 }, () => Option.none()),
    )
  })

  test("claims for the open commitment whose lane the workspace is, owned by its unit, once a head", () => {
    const laned = played([
      Command.cases.lane.make({ run: "default", unit: "u1", path: Option.some("/w/u1") }),
      Command.cases.lane.make({ run: "default", unit: "u2", path: Option.some("/w/u2") }),
      add(["loose"]),
    ])
    expect(landClaimsOf(laned.snapshot, [{ path: "/w/u1", head: "aaaaaaa" }, { path: "/w/u1", head: "aaaaaaa" }, { path: "/w/none", head: "bbbbbbb" }])).toEqual([{ id: "u1", run: "default", owner: "u1", head: "aaaaaaa" }])
    const reowned = played([Command.cases.lane.make({ run: "default", unit: "u1", path: Option.some("/w/u1") }), assign("u1", "u9")])
    expect(landClaimsOf(reowned.snapshot, [{ path: "/w/u1", head: "aaaaaaa" }])).toEqual([])
  })

  test("an orphaned commitment's line names the calls that resolve it", () => {
    const laned = played([Command.cases.lane.make({ run: "default", unit: "u1", path: Option.some("/w/u1") })])
    expect(sectionOf(listedOf(laned.snapshot, { ...facts, gone: new Set(["u1"]) })).at(1)).toBe(
      '- orphaned: u1. Each lane is gone and no land named its commit: commitments({ action: "landed", id: "<id>", head: "<commit>" }) when its work is on the default branch, else decide it with why, or assign it to re-own (commitments({ action: "list", standing: "orphaned" }) shows each one\'s lane, start and claim).',
    )
  })
})

// ── The owner's words on the record as he said them (memory-compaction M5) ──

/** mulberry32: a seeded generator, so a failing seed walks the same calls again. */
const randomOf = (seed: number) => {
  let state = seed >>> 0
  return (below: number) => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below
  }
}
const WORDS = ["ship", "the", "ledger", "row", "first", "then", "wait", "on", "me", "drop", "it", "yes", "Ü", "日本", "—", "42"]
/** A text of `count` words, a newline between two now and then when `lines`, else a space. */
const wordsOf = (pick: (below: number) => number, count: number, lines: boolean) =>
  Arr.makeBy(count, () => WORDS[pick(WORDS.length)]!).join(["\n", " "][Number(!lines || pick(5) !== 0)])
const whole = (text: string) => text.length <= TEXT_MAX && !text.includes("\n")

type Add = Extract<Command, { readonly _tag: "add" }>
/** An add the call makes, as the record's command. */
const addIn = (input: CommitmentsInput & { readonly action: "add" }): Add => Option.getOrThrow(Option.liftPredicate(commandIn(input), (command): command is Add => command._tag === "add"))
/** A session's user turns, oldest first, a minute apart from T0. */
const turnsOf = (texts: ReadonlyArray<string>): ReadonlyArray<Turn> => texts.map((text, at) => ({ ref: `ses_root/msg_${at + 1}`, text, at: T0 + at * 60_000 }))
/** The owner's commitment `p1` filed at T0 + 10 min, on his first turn of `turns`. */
const ownerRow = (turns: ReadonlyArray<Turn>) => {
  const add = withWords(addIn({ action: "add", source_kind: "owner-ask", source_ref: "chat", parts: parts(["p1"]) }), Option.some(turns[0]!))
  const events = Result.getOrThrow(decideCommand(DECLARED, add, { actor: ROOT, now: T0 + 600_000 }))
  return fold(DECLARED, events).commitments.get("p1")!
}

describe("an owner's commitment quotes his words, never the model's", () => {
  test("quoteOf: his text when it is one line within TEXT_MAX; else one line ending in the cut mark within TEXT_MAX", () => {
    const pick = randomOf(5)
    for (let at = 0; at < 300; at++) {
      const text = wordsOf(pick, 1 + pick(80), pick(2) === 0)
      const quote = quoteOf(text)
      expect(quote === text).toBe(whole(text))
      expect(quote.length).toBeLessThanOrEqual(TEXT_MAX)
      expect(quote.includes("\n")).toBe(false)
      expect(quote.endsWith(CUT) || whole(text)).toBe(true)
    }
  })

  test("a cut quote is redacted before its cut: no fragment of a secret at the cut survives", () => {
    // A GitHub token's shape, from parts, its body invented, placed across the cut.
    const token = ["gh", "p_", "Cn4ry7Xq2Wv9Lm3Bt8Zs1Kd6Hf0Jp5Rg4Ty2"].join("")
    const quote = quoteOf(`${"word ".repeat(37)}${token} and more words after it`)
    expect(quote.endsWith(CUT)).toBe(true)
    expect(quote).not.toContain("Cn4ry7")
  })

  test("for any model-typed quote, the record keeps quoteOf(his words) and cites where they are; redaction leaves a quote with no secret as it is", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const pick = randomOf(seed)
      const said = wordsOf(pick, 1 + pick(60), pick(3) === 0)
      const words = { ref: `ses_root/msg_${seed}`, text: said }
      const add = addIn({ action: "add", source_kind: (["owner-ask", "owner-answer"] as const)[pick(2)]!, source_ref: "said in chat", quote: wordsOf(pick, 1 + pick(10), false), parts: parts(["p1"]) })
      const row = played([withWords(add, Option.some(words))]).snapshot.commitments.get("p1")!
      expect(row.quote).toEqual(Option.some(quoteOf(said)))
      expect(row.sourceRef).toBe(words.ref)
      expect(Option.contains(row.quote, said)).toBe(whole(said))
    }
  })

  test("with no words read (a host that reads no turns), the add is the call's own, byte for byte", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const pick = randomOf(seed)
      const add = addIn({ action: "add", source_kind: (["owner-ask", "owner-answer"] as const)[pick(2)]!, source_ref: "ses_x:q1", quote: wordsOf(pick, 1 + pick(10), false), parts: parts(["p1"]) })
      expect(withWords(add, Option.none())).toBe(add)
    }
  })

  test("an owner-answer names his answer by the question: q<n> is this session's, <session>:q<n> anyone's; anything else names a turn", () => {
    expect(questionRefOf("q3", "ses_root")).toEqual(Option.some("ses_root:q3"))
    expect(questionRefOf("ses_other:q12", "ses_root")).toEqual(Option.some("ses_other:q12"))
    expect(questionRefOf("plan.md:1", "ses_root")).toEqual(Option.none())
    expect(questionRefOf("said in chat", "ses_root")).toEqual(Option.none())
  })

  test("a drop of his commitment with no word of his, or with one not later than the word it rests on, is refused; his later turn or answer is kept in the why", () => {
    const turns = turnsOf(["do the ledger row", "something else", "drop the ledger row"])
    const row = ownerRow(turns)
    expect(row.sourceRef).toBe(turns[0]!.ref)
    const cited = Option.some(turns[0]!.at)
    const turn = (each: Turn): Word => ({ kind: "turn", ...each })
    const answer = (at: number): Word => ({ kind: "answer", ref: "ses_root:q5", text: "yes, drop it\nfor good", at })
    expect(Result.isFailure(dropOf("he dropped it", row, Option.none(), cited))).toBe(true)
    expect(Result.isFailure(dropOf("he dropped it", row, Option.some(turn(turns[0]!)), cited))).toBe(true)
    expect(dropOf("he dropped it", row, Option.some(turn(turns[2]!)), cited)).toEqual(Result.succeed(`he dropped it (his turn ${turns[2]!.ref})`))
    expect(dropOf("he dropped it", row, Option.some(answer(T0 + 120_000)), cited)).toEqual(Result.succeed(`he dropped it (his answer ses_root:q5: ${quoteOf("yes, drop it\nfor good")})`))
    expect(Result.isFailure(dropOf("he dropped it", row, Option.some(answer(T0)), cited))).toBe(true)
    // A row whose cited word cannot be read: later than the row's making (T0 + 10 min).
    expect(Result.isFailure(dropOf("he dropped it", row, Option.some(turn(turns[2]!)), Option.none()))).toBe(true)
    expect(Result.isSuccess(dropOf("he dropped it", row, Option.some(answer(T0 + 700_000)), Option.none()))).toBe(true)
  })

  test("over generated sessions, a message cited by its ref is his word only when it is a user turn: a synthetic one (a harness note, a wake, a subagent's result, a delivered answer) or an assistant's never is", () => {
    const KINDS = ["user", "assistant", "synthetic", "compaction"] as const
    for (let seed = 1; seed <= 80; seed++) {
      const pick = randomOf(seed)
      const messages: ReadonlyArray<MessageSeen> = Arr.makeBy(1 + pick(12), (at) => ({ id: `msg_${at + 1}`, type: KINDS[pick(KINDS.length)]!, text: wordsOf(pick, 1 + pick(8), false), at: T0 + at * 1000 }))
      for (const message of messages) {
        const seen = userTurnOf(messages, "ses_root", Option.some(`ses_root/${message.id}`))
        expect(Option.isSome(seen)).toBe(message.type === "user")
        expect(Option.isSome(userTurnOf(messages, "ses_root", Option.some(`host:ses_root/${message.id}`)))).toBe(message.type === "user")
        expect(Option.isNone(userTurnOf(messages, "ses_root", Option.some(`ses_other/${message.id}`)))).toBe(true)
      }
      const newest = Arr.findLast(messages, (message) => message.type === "user")
      expect(Option.map(userTurnOf(messages, "ses_root", Option.none()), (each) => each.ref)).toEqual(Option.map(newest, (each) => `ses_root/${each.id}`))
    }
  })
})

