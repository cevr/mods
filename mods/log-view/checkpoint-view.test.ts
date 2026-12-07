// Checkpoint from the log: the laws of the view itself (mods/log-view/SPEC.md, section "Checkpoint from the log").
//
// The product's checkpointOfLog (checkpoint-laws.ts names where it is expected) runs here over generated logs of one
// session: his turns, the model's, and the LogRecord v1 entries the plugins write (queue, questions, units, subagents,
// jobs), with compactions between. The oracle of every law is what the existing folds say the log holds open
// (checkpoint-laws.ts expectedOf); the text is read by its grammar (the headings, the label, the bounds) stated there.
//
// - L1 view: the same log gives the same bytes; the folded sections do not change with what any store answered; a
//   section with no fold stands under its label.
// - L2 nothing false: every line cites a turn of the log whose record names its row; a section lists exactly the rows
//   no later record ended; appending the record that ends a row takes its line away.
// - L3 nothing lost that is the owner's: his turns and his answers since the checkpoint before, word for word, one
//   sequence; past the bound the oldest go first, counted and cited; each checkpoint names the one before it.
// - L4 cursor: the first line says how to read the turns replaced and that the text does not hold them.
// - L5 never fails (the view's half): records, turns or a store that did not read stand UNREAD in their own sections.
// - L6 size: bounded, and two cuts with nothing between them do not grow.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Boolean as Bool, Option, Result } from "effect"
import {
  ABSENT,
  BOUNDS,
  CHAIN,
  citedIn,
  droppedLine,
  expectedOf,
  generatedLog,
  generatedStored,
  headingsOf,
  inputOf,
  lineOf,
  linesUnder,
  LOG_SECTIONS,
  logPart,
  type LogTurn,
  makeLog,
  NONE,
  OPENING,
  questionAnswer,
  questionAsk,
  queueAnswer,
  queueSet,
  saidUnder,
  SECTIONS,
  seededNext,
  seenOf,
  SMALL,
  storedBlock,
  storedHeading,
  STORE_LABEL,
  subagentEnd,
  UNREAD,
  viewOf,
  type Word,
  wordsOf,
  answerWords,
  quote,
  unquote,
} from "./checkpoint-laws.ts"
import { rowsRecord } from "./lv3-laws.ts"

const SEEDS = Arr.makeBy(40, (at) => at + 1)

/** Long rows and long turns: more than the bounds hold. */
const LONG = { steps: 70, rowWords: 220, turnWords: 420, compactions: false }

/** The first seed whose two sides differ, as [said, wanted]; the last seed's when none does. */
const firstDiffering = <A>(sides: (seed: number) => readonly [A, A]): readonly [A, A] => {
  const all = SEEDS.map(sides)
  const differing = Arr.findFirst(all, ([said, wanted]) => !Bun.deepEquals(said, wanted))
  return Option.getOrElse(differing, () => Arr.lastNonEmpty(Arr.match(all, { onEmpty: () => [sides(1)], onNonEmpty: (some) => some })))
}

const idsOf = (turns: ReadonlyArray<LogTurn>) => new Set(turns.map((turn) => turn.id))

describe("L4 cursor", () => {
  test("the text opens with how to read the turns it replaced and that it does not hold them, then names the checkpoint before it", () => {
    const [said, wanted] = firstDiffering((seed) => {
      const { log } = generatedLog(seed)
      const lines = viewOf(inputOf(log.session, log.turns())).split("\n")
      const first = Option.getOrElse(Arr.get(lines, 0), () => "")
      const second = Option.getOrElse(Arr.get(lines, 1), () => "")
      const previous = expectedOf(log.session, log.turns()).previous
      return [
        { seed, first, opens: [first.startsWith("Checkpoint of " + log.session), ...OPENING.map((part) => first.includes(part))], chain: second.startsWith(CHAIN), before: Option.match(previous, { onNone: () => [second], onSome: () => citedIn(second, log.session) }) },
        { seed, first, opens: [true, true, true], chain: true, before: Option.match(previous, { onNone: () => [CHAIN + "none"], onSome: (turn) => [turn] }) },
      ]
    })
    expect(said).toEqual(wanted)
  })
})

describe("L1 view", () => {
  test("the same log gives the same text byte for byte, with the folded sections, his turns and what is never carried in their order, and no ledger position", () => {
    const [said, wanted] = firstDiffering((seed) => {
      const once = generatedLog(seed)
      const again = generatedLog(seed)
      const text = viewOf(inputOf(once.log.session, once.log.turns()))
      return [
        { seed, same: text === viewOf(inputOf(again.log.session, again.log.turns())), absent: text === ABSENT, headings: headingsOf(text), ledger: text.includes("ledger seq") },
        { seed, same: true, absent: false, headings: [...LOG_SECTIONS, SECTIONS.turns, SECTIONS.never], ledger: false },
      ]
    })
    expect(said).toEqual(wanted)
  })

  test("the turns before the checkpoint before are not on the path: with them left out of the turns, the records whole, the text is the same byte for byte", () => {
    const [said, wanted] = firstDiffering((seed) => {
      const { log } = generatedLog(seed)
      const turns = log.turns()
      const whole = inputOf(log.session, turns)
      const cut = turns.findLastIndex((turn) => turn.type === "compaction")
      const text = viewOf({ ...whole, turns: Result.succeed(seenOf(turns.slice(Math.max(0, cut)))) })
      return [
        { seed, absent: text === ABSENT, same: text === viewOf(whole) },
        { seed, absent: false, same: true },
      ]
    })
    expect(said).toEqual(wanted)
    // Not vacuous: some log has a checkpoint before, with turns before it.
    expect(SEEDS.some((seed) => generatedLog(seed).log.turns().findLastIndex((turn) => turn.type === "compaction") > 0)).toBe(true)
  })

  test("the folded sections do not change with what the stores answered: no store is on their path", () => {
    const [said, wanted] = firstDiffering((seed) => {
      const { log } = generatedLog(seed)
      const stored = generatedStored(seed)
      const alone = viewOf(inputOf(log.session, log.turns()))
      const withStores = viewOf(inputOf(log.session, log.turns(), stored))
      return [
        { seed, absent: withStores === ABSENT, log: logPart(withStores), headings: headingsOf(withStores) },
        { seed, absent: false, log: alone, headings: [...LOG_SECTIONS, ...stored.map((section) => storedHeading(section.name)), SECTIONS.turns, SECTIONS.never] },
      ]
    })
    expect(said).toEqual(wanted)
  })

  test("a section with no fold stands under its label: each row its store answered, none, or UNREAD with why and the read to make", () => {
    const [said, wanted] = firstDiffering((seed) => {
      const { log } = generatedLog(seed)
      const stored = generatedStored(seed)
      const text = viewOf(inputOf(log.session, log.turns(), stored))
      const blocks = stored.map((section) => {
        const lines = linesUnder(text, storedHeading(section.name))
        return Result.match(section.rows, {
          onFailure: (why) => ({ name: section.name, rows: lines.length, holds: lines.every((line) => line.startsWith(UNREAD) && line.includes(why) && line.includes(section.how)) }),
          onSuccess: (rows) => ({ name: section.name, rows: Math.max(1, rows.length), holds: Arr.match(rows, { onEmpty: () => Bun.deepEquals(lines, [NONE]), onNonEmpty: (some) => some.every((row) => lines.some((line) => line.startsWith("- " + row.id + " ") && line.includes(row.words))) }) }),
        })
      })
      return [
        { seed, labelled: headingsOf(text).filter((heading) => heading.endsWith(STORE_LABEL)).length, blocks },
        { seed, labelled: stored.length, blocks: stored.map((section) => ({ name: section.name, rows: Result.match(section.rows, { onFailure: () => 1, onSuccess: (rows) => Math.max(1, rows.length) }), holds: true })) },
      ]
    })
    expect(said).toEqual(wanted)
  })
})

describe("L2 nothing false", () => {
  test("every line cites a turn of the log whose record names its row, with the row's words, and a section lists exactly the rows no later record ended", () => {
    const [said, wanted] = firstDiffering((seed) => {
      const { log } = generatedLog(seed)
      const turns = log.turns()
      const text = viewOf(inputOf(log.session, turns))
      const expected = expectedOf(log.session, turns)
      const known = idsOf(turns)
      const read = LOG_SECTIONS.map((heading) => {
        const held = Option.getOrElse(Option.fromUndefinedOr(expected.sections[heading]), () => [])
        const lines = saidUnder(text, heading, log.session)
        return {
          heading,
          rows: lines.map((line) => line.row),
          none: linesUnder(text, heading).includes(NONE),
          opens: lines.every((line) => line.cites.length > 0 && line.cites.every((turn) => known.has(turn))),
          cited: held.every((row) => citedIn(lineOf(text, heading, row.row), log.session).some((turn) => row.cites.includes(turn))),
          words: held.every((row) => row.words.every((word) => lineOf(text, heading, row.row).includes(word))),
        }
      })
      const want = LOG_SECTIONS.map((heading) => {
        const held = Option.getOrElse(Option.fromUndefinedOr(expected.sections[heading]), () => [])
        return { heading, rows: held.map((row) => row.row), none: held.length === 0, opens: true, cited: true, words: true }
      })
      return [
        { seed, read },
        { seed, read: want },
      ]
    })
    expect(said).toEqual(wanted)
  })

  test("appending the record that ends a row takes its line away and leaves every other", () => {
    /** One open row of heading ended by one more turn: the section's rows before, after, and the row ended. */
    const ended = (seed: number, heading: string, end: (written: ReturnType<typeof generatedLog>, row: string) => void) => {
      const written = generatedLog(seed, { ...SMALL, compactions: false })
      const session = written.log.session
      const before = saidUnder(viewOf(inputOf(session, written.log.turns())), heading, session).map((line) => line.row)
      const open = Option.getOrElse(Option.fromUndefinedOr(expectedOf(session, written.log.turns()).sections[heading]), () => []).map((held) => held.row)
      const row = Option.getOrElse(Arr.head(open), () => "")
      if (row !== "") end(written, row)
      const after = saidUnder(viewOf(inputOf(session, written.log.turns())), heading, session).map((line) => line.row)
      return { before, after, row, open }
    }
    const bare = (row: string) => row.slice(row.indexOf(":") + 1)
    const cases = [
      { heading: SECTIONS.questions, end: (written: ReturnType<typeof generatedLog>, row: string) => void written.log.letter((head) => questionAnswer(head, bare(row), "yes, land it")) },
      { heading: SECTIONS.queue, end: (written: ReturnType<typeof generatedLog>, row: string) => void written.log.call((head) => queueSet(head, written.revision + 1, written.items.map((item) => ({ ...item, state: [item.state, "done"][Number(item.id === bare(row))] ?? "done" })))) },
      { heading: SECTIONS.units, end: (written: ReturnType<typeof generatedLog>, row: string) => void written.log.call((head) => rowsRecord(head, row.slice(row.indexOf("/") + 1), "landed", "landed", 99)) },
      { heading: SECTIONS.running, end: (written: ReturnType<typeof generatedLog>, row: string) => void written.log.letter((head) => subagentEnd(head, bare(row), "completed")) },
    ]
    const [said, wanted] = firstDiffering((seed) => {
      const runs = cases.map((each) => ({ heading: each.heading, ...ended(seed, each.heading, each.end) }))
      return [
        { seed, runs: runs.map((run) => ({ heading: run.heading, row: run.row, before: run.before, after: run.after })) },
        { seed, runs: runs.map((run) => ({ heading: run.heading, row: run.row, before: run.open, after: run.open.filter((row) => row !== run.row) })) },
      ]
    })
    expect(said).toEqual(wanted)
    // The control: across the seeds each kind of row was open, and so ended, at least once.
    expect(cases.map((each) => SEEDS.some((seed) => ended(seed, each.heading, each.end).row !== ""))).toEqual([true, true, true, true])
  })

  test("a subagent that handed back leaves the running section for the handed-back one, citing the turn its end came in", () => {
    const [said, wanted] = firstDiffering((seed) => {
      const log = makeLog("ses_ckpt_handed_" + seed)
      log.user("start the look")
      log.call((head) => ({ ...head, t: "subagent.start", childID: "child-a-" + seed, agent: "explorer", description: "look at the dock" }))
      const end = log.letter((head) => subagentEnd(head, "child-a-" + seed, "completed"))
      const text = viewOf(inputOf(log.session, log.turns()))
      return [
        { seed, running: saidUnder(text, SECTIONS.running, log.session), handed: saidUnder(text, SECTIONS.handed, log.session) },
        { seed, running: [], handed: [{ row: "subagent:child-a-" + seed, cites: [end] }] },
      ]
    })
    expect(said).toEqual(wanted)
  })
})

describe("L3 nothing lost that is the owner's", () => {
  test("his turns since the checkpoint before are carried word for word, each citing itself, and no turn from before it", () => {
    const [said, wanted] = firstDiffering((seed) => {
      const { log } = generatedLog(seed)
      const turns = log.turns()
      const expected = expectedOf(log.session, turns)
      const text = viewOf(inputOf(log.session, turns))
      const lines = linesUnder(text, SECTIONS.turns)
      const block = lines.join("\n")
      const cut = turns.findLastIndex((turn) => turn.type === "compaction")
      const earlier = turns.slice(0, Math.max(0, cut)).filter((turn) => turn.type === "user")
      return [
        {
          seed,
          verbatim: expected.kept.map((turn) => block.includes("] " + turn.text)),
          cited: expected.kept.map((turn) => lines.some((line) => line.startsWith("- [") && Bun.deepEquals(citedIn(line.slice(0, line.indexOf("] ") + 1), log.session), [turn.id]))),
          earlier: earlier.filter((turn) => block.includes(turn.text)).length,
          none: lines.includes(NONE),
          dropped: expected.dropped.length,
        },
        // "- none" only when he has neither a turn nor an answer since the checkpoint before.
        { seed, verbatim: expected.kept.map(() => true), cited: expected.kept.map(() => true), earlier: 0, none: expected.kept.length + expected.dropped.length === 0, dropped: 0 },
      ]
    })
    expect(said).toEqual(wanted)
  })

  test("past the bound the oldest of his turns go first, whole, with one line that counts them and cites the newest of them", () => {
    const [said, wanted] = firstDiffering((seed) => {
      const { log } = generatedLog(seed, LONG)
      const turns = log.turns()
      const expected = expectedOf(log.session, turns)
      const text = viewOf(inputOf(log.session, turns))
      const lines = linesUnder(text, SECTIONS.turns)
      const block = lines.join("\n")
      const counting = lines.filter((line) => line.startsWith(droppedLine(expected.dropped.length)))
      // A turn's first word is its own (turn-<seed>-<n>); an answer's line is its own whole.
      const marker = (word: Word) => Bool.match(word.kind === "turn", { onTrue: () => Option.getOrElse(Arr.head(word.text.split(" ")), () => word.text) + " ", onFalse: () => "] " + word.text })
      return [
        {
          seed,
          verbatim: expected.kept.filter((turn) => block.includes("] " + turn.text)).length,
          gone: expected.dropped.filter((turn) => !text.includes(marker(turn))).length,
          counted: counting.map((line) => ({ how: line.includes("sessions_read"), cites: citedIn(line, log.session) })),
        },
        {
          seed,
          verbatim: expected.kept.length,
          gone: expected.dropped.length,
          counted: Arr.match(expected.dropped, { onEmpty: () => [], onNonEmpty: (some) => [{ how: true, cites: [Arr.lastNonEmpty(some).id] }] }),
        },
      ]
    })
    expect(said).toEqual(wanted)
    // The control: the generated turns do pass the bound, so the law above dropped some.
    expect(SEEDS.some((seed) => expectedOf("ses_ckpt_" + seed, generatedLog(seed, LONG).log.turns()).dropped.length > 0)).toBe(true)
  })

  test("his answers since the checkpoint before are carried word for word, each citing its turn, in one sequence with his turns by time and in the same bound, the oldest dropped first and counted; none from before the checkpoint before", () => {
    const log = makeLog("ses_ckpt_answers")
    log.user("before the cut")
    log.letter((head) => questionAnswer(head, "q-old", "CKPT_OLD_ANSWER"))
    log.compaction("## Objective\n- the checkpoint before")
    const first = log.user("first turn since")
    const asked = log.letter((head) => questionAnswer(head, "q-a", "yes, ship it\n## not a heading"))
    const second = log.user("second turn since")
    const item = log.letter((head) => queueAnswer(head, "item-b", " Rotate\n it "))
    const text = viewOf(inputOf(log.session, log.turns()))
    const cite = (turn: string) => "- [" + log.session + "/" + turn + "] "
    expect(linesUnder(text, SECTIONS.turns).join("\n")).toBe(
      [
        cite(first) + "first turn since",
        cite(asked) + quote(answerWords("question:q-a", "yes, ship it\n## not a heading")),
        cite(second) + "second turn since",
        cite(item) + quote(answerWords("queue:item-b", " Rotate\n it ")),
      ].join("\n"),
    )
    expect(text).not.toContain("CKPT_OLD_ANSWER")

    // Past the bound the oldest of his words go first, an answer as a turn: counted in one line citing the newest gone.
    const long = makeLog("ses_ckpt_answers_bound")
    const old = long.letter((head) => questionAnswer(head, "q-long", "a ".repeat(1_500)))
    const kept = long.user("b ".repeat(2_800))
    const newest = long.letter((head) => queueAnswer(head, "item-c", "c ".repeat(100)))
    const lines = linesUnder(viewOf(inputOf(long.session, long.turns())), SECTIONS.turns)
    expect(lines.map((line) => citedIn(line, long.session))).toEqual([[old], [kept], [newest]])
    expect(lines[0]).toStartWith(droppedLine(1))
    expect(lines[0]).toContain("sessions_read")
  })

  test("each checkpoint names the one before it, so every turn of his is carried or counted by one checkpoint of the chain", () => {
    const [said, wanted] = firstDiffering((seed) => {
      const next = seededNext(seed)
      const log = makeLog("ses_ckpt_chain_" + seed)
      const cuts = Arr.makeBy(4, (cut) => {
        const said = Arr.makeBy(1 + next(5), (at) => {
          const text = "turn-" + cut + "-" + at + " " + wordsOf(next, 1 + next(600))
          log.user(text)
          return text
        })
        log.call((head) => questionAsk(head, "q-" + seed + "-" + cut, "Land cut " + cut + "?"))
        const text = viewOf(inputOf(log.session, log.turns()))
        const expected = expectedOf(log.session, log.turns())
        const before = expected.previous
        const turn = log.compaction(text)
        const block = linesUnder(text, SECTIONS.turns).join("\n")
        const counted = linesUnder(text, SECTIONS.turns).filter((line) => line.startsWith(droppedLine(expected.dropped.length))).length
        return { turn, before, names: citedIn(Option.getOrElse(Arr.get(text.split("\n"), 1), () => ""), log.session), carried: said.filter((each) => block.includes("] " + each)).length, counted, said: said.length, dropped: expected.dropped.length }
      })
      return [
        { seed, chain: cuts.map((cut) => cut.names), accounted: cuts.map((cut) => cut.carried + cut.dropped * cut.counted) },
        { seed, chain: cuts.map((cut) => Option.toArray(cut.before)), accounted: cuts.map((cut) => cut.said) },
      ]
    })
    expect(said).toEqual(wanted)
  })
})

describe("L5 never fails: the view's half", () => {
  const why = "the raw read did not answer in 5 s"

  test("records that did not read stand UNREAD, with why and the read to make, in every folded section, never as none; his turns and the checkpoint before are still carried from the turns", () => {
    const [said, wanted] = firstDiffering((seed) => {
      const { log } = generatedLog(seed)
      const stored = generatedStored(seed)
      const whole = viewOf(inputOf(log.session, log.turns(), stored))
      const text = viewOf({ ...inputOf(log.session, log.turns(), stored), records: Result.fail(why) })
      const turnsAlone = viewOf({ ...inputOf(log.session, log.turns(), stored), records: Result.succeed([]) })
      const lines = text.split("\n")
      return [
        {
          seed,
          absent: text === ABSENT,
          first: OPENING.map((part) => Option.getOrElse(Arr.get(lines, 0), () => "").includes(part)),
          chain: Option.getOrElse(Arr.get(lines, 1), () => ""),
          unread: LOG_SECTIONS.map((heading) => linesUnder(text, heading).map((line) => line.startsWith(UNREAD) && line.includes(why) && line.includes("sessions_read"))),
          his: linesUnder(text, SECTIONS.turns).filter((line) => !line.startsWith(UNREAD)),
          answers: linesUnder(text, SECTIONS.turns).filter((line) => line.startsWith(UNREAD)).map((line) => line.includes(why) && line.includes("sessions_read")),
          stored: stored.map((section) => storedBlock(text, section.name)),
        },
        {
          seed,
          absent: false,
          first: [true, true],
          chain: Option.getOrElse(Arr.get(whole.split("\n"), 1), () => ""),
          unread: LOG_SECTIONS.map(() => [true]),
          // His turns byte-equal as the log of his turns alone gives them, and exactly one UNREAD line for his answers.
          his: linesUnder(turnsAlone, SECTIONS.turns).filter((line) => line !== NONE),
          answers: [true],
          stored: stored.map((section) => storedBlock(whole, section.name)),
        },
      ]
    })
    expect(said).toEqual(wanted)
  })

  test("with neither the turns nor the records read, every folded section and his turns stand UNREAD, with why and the read to make, and the stored sections stand as they were answered", () => {
    const stored = generatedStored(3)
    const text = viewOf({ session: "ses_ckpt_unread", turns: Result.fail(why), records: Result.fail(why), stored })
    const sections = [...LOG_SECTIONS, SECTIONS.turns]
    expect({
      first: OPENING.map((part) => Option.getOrElse(Arr.get(text.split("\n"), 0), () => "").includes(part)),
      unread: sections.map((heading) => linesUnder(text, heading).map((line) => line.startsWith(UNREAD) && line.includes(why) && line.includes("sessions_read"))),
      stored: stored.map((section) => storedBlock(text, section.name)),
    }).toEqual({
      first: [true, true],
      unread: sections.map(() => [true]),
      stored: stored.map((section) => storedBlock(viewOf(inputOf("ses_ckpt_unread", [], stored)), section.name)),
    })
    expect(text).not.toBe(ABSENT)
  })
})

describe("L6 size", () => {
  test("the text without its stored sections is at most BOUNDS.log characters and each stored section at most BOUNDS.stored, with every open row's id and citation kept", () => {
    const [said, wanted] = firstDiffering((seed) => {
      const { log } = generatedLog(seed, LONG)
      const turns = log.turns()
      const next = seededNext(seed)
      const stored = [{ name: "commitments", how: "read the commitments", rows: Result.succeed(Arr.makeBy(60, (row) => ({ id: "stored-" + row, words: wordsOf(next, 40) }))) }]
      const text = viewOf(inputOf(log.session, turns, stored))
      const expected = expectedOf(log.session, turns)
      const known = idsOf(turns)
      const block = storedBlock(text, "commitments")
      return [
        {
          seed,
          absent: text === ABSENT,
          log: logPart(text).length <= BOUNDS.log,
          stored: block.length <= BOUNDS.stored,
          storedHow: block.includes("read the commitments"),
          rows: LOG_SECTIONS.map((heading) => saidUnder(text, heading, log.session).map((line) => line.row)),
          cited: LOG_SECTIONS.every((heading) => saidUnder(text, heading, log.session).every((line) => line.cites.length > 0 && line.cites.every((turn) => known.has(turn)))),
        },
        { seed, absent: false, log: true, stored: true, storedHow: true, rows: LOG_SECTIONS.map((heading) => Option.getOrElse(Option.fromUndefinedOr(expected.sections[heading]), () => []).map((row) => row.row)), cited: true },
      ]
    })
    expect(said).toEqual(wanted)
    // The control: uncut, the generated rows and turns pass the bound.
    expect(SEEDS.every((seed) => generatedLog(seed, LONG).log.turns().reduce((sum, turn) => sum + turn.text.length + turn.records.length * 1_000, 0) > BOUNDS.log)).toBe(true)
  })

  test("two cuts with nothing between them: the second holds the same open rows, nothing that ended and no turn of his, and is no longer; a third is the second, byte for byte after its two opening lines", () => {
    const state = [SECTIONS.questions, SECTIONS.queue, SECTIONS.units, SECTIONS.running]
    const since = [SECTIONS.handed, SECTIONS.jobs, SECTIONS.turns]
    /** The text after its two opening lines, which name the cut and the checkpoint before it. */
    const rest = (text: string) => text.split("\n").slice(2).join("\n")
    const [said, wanted] = firstDiffering((seed) => {
      const { log } = generatedLog(seed)
      const first = viewOf(inputOf(log.session, log.turns()))
      log.compaction(first)
      log.say()
      const second = viewOf(inputOf(log.session, log.turns()))
      log.compaction(second)
      const third = viewOf(inputOf(log.session, log.turns()))
      return [
        { seed, absent: first === ABSENT, open: state.map((heading) => linesUnder(second, heading)), since: since.map((heading) => linesUnder(second, heading)), shorter: rest(second).length <= rest(first).length, third: rest(third) },
        { seed, absent: false, open: state.map((heading) => linesUnder(first, heading)), since: since.map(() => [NONE]), shorter: true, third: rest(second) },
      ]
    })
    expect(said).toEqual(wanted)
  })
})

describe("open questions (the orchestrator rules on each in the implementor's brief)", () => {
  test.todo("is a hand-back older than the checkpoint before, which no later record of its unit followed, still listed (the ledger's unrouted hand-backs have no record in the log)?")
  test.todo("are jobs still running carried (the log has job.end only, no record of a start), or does 'what runs: list them' stay in Never carried?")
  test("ruling 4: the newest of his turns alone past BOUNDS.turns: its head carried to the bound, then how many characters are cut and where to read it whole; the older counted", () => {
    const log = makeLog("ses_ckpt_r4")
    const older = log.user("older words")
    const long = "start " + "x".repeat(BOUNDS.turns + 994)
    const newest = log.user(long)
    const lines = linesUnder(viewOf(inputOf(log.session, log.turns())), SECTIONS.turns)
    expect(lines.map((line) => citedIn(line, log.session))).toEqual([[older], [newest], [newest]])
    expect(lines[0]).toStartWith(droppedLine(1))
    expect(lines[1]).toBe("- [ses_ckpt_r4/" + newest + "] " + long.slice(0, BOUNDS.turns))
    expect(lines[2]).toStartWith("- " + (long.length - BOUNDS.turns) + " more characters")
    expect(lines[2]).toContain("sessions_read")
  })
  test("ruling 5: open rows past BOUNDS.log: within a section the oldest-opened go first, with one count line (not read as a row) saying how many and how to list them", () => {
    const log = makeLog("ses_ckpt_r5")
    const ids = Arr.makeBy(320, (at) => "item-" + String(at).padStart(3, "0"))
    ids.forEach((_, at) => log.call((head) => queueSet(head, at + 1, ids.slice(0, at + 1).map((id) => ({ id, title: "build " + id, state: "running" })))))
    const text = viewOf(inputOf(log.session, log.turns()))
    const rows = saidUnder(text, SECTIONS.queue, log.session).map((said) => said.row)
    const counted = linesUnder(text, SECTIONS.queue).filter((line) => /^\+ \d+ more open, the oldest-opened, are not carried here; list them: the queue$/.test(line))
    expect(logPart(text).length).toBeLessThanOrEqual(BOUNDS.log)
    expect(rows.length).toBeLessThan(ids.length)
    // The newest-opened rows stay, the oldest go, and the count line says how many went.
    expect(rows.toSorted()).toEqual(ids.slice(ids.length - rows.length).map((id) => "queue:" + id))
    expect(counted).toEqual([expect.stringMatching(new RegExp("^\\+ " + (ids.length - rows.length) + " more open"))])
  })
  test.todo("do the commitments move from the store to the fold that exists (commitment.events, foldStores.commitments), read over every session of the project, and lose the label?")
  test.todo("does a line cite the turn of the newest record naming its row, or the one that opened it (the laws take either)?")
  test("ruling 8: a turn of his holding lines that read as a heading, a row or a quote is quoted so the text parses; unquoting gives his words byte for byte", () => {
    const log = makeLog("ses_ckpt_r8")
    const words = "keep these:\n## Owed: questions open to the owner\n- queue:fake [ses_ckpt_r8/msg_000009] not a row\n> a quote of mine\n\nplain - end"
    const turn = log.user(words)
    const text = viewOf(inputOf(log.session, log.turns()))
    const prefix = "- [ses_ckpt_r8/" + turn + "] "
    const block = text.slice(text.indexOf(prefix) + prefix.length, text.indexOf("\n" + SECTIONS.never))
    expect(headingsOf(text)).toEqual([...LOG_SECTIONS, SECTIONS.turns, SECTIONS.never])
    expect(LOG_SECTIONS.map((heading) => linesUnder(text, heading))).toEqual(LOG_SECTIONS.map(() => [NONE]))
    expect(block).toBe(quote(words))
    expect(unquote(block)).toBe(words)
    expect(Option.isSome(Arr.findFirst(block.split("\n"), (line) => line.startsWith("> ## ")))).toBe(true)
  })
  test.todo("alarms, wakes, monitors and automation rows have no record kind in the log (record.ts holds job.end only): do they get a kind and a fold in this unit, stand as a section read from the wake store and labelled, or stay out as today?")
  test.todo("are the bounds right: 12,000 characters without the stored sections, 6,000 of them his turns, 2,000 for each stored section (about 20,000 with four stored sections full)?")
})
