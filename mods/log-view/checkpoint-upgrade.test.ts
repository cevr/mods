// Checkpoint from the log over a log the installed pair began: the upgrade laws (the orchestrator's ruling on issue 2
// of verify-1207w: "a derived checkpoint never states a row the log cannot vouch for").
//
// A session the installed pair a60a3276 wrote left one record per kernel cell and tool, and question records without
// the sheet (checkpoint-upgrade-laws.ts models both writers and the stores). Whatever such a log holds, then 0..n
// writes of this pair:
// - U1 every row the checkpoint lists open in the questions or the queue section is open in its store at the cut, and
//   every row open in the store is listed;
// - U2 a section its log can vouch for (no old record of it, or a new writer's record of it since the last) is the
//   log's own, unlabelled, and no store answer changes it; one it cannot vouch for stands under the store label with
//   the store's rows, or UNREAD when the store did not answer: never the log's stale rows;
// - the PB case of verify-1207w, word for word.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Boolean as Bool, Option, Result } from "effect"
import { checkpointOfLog, type LogCheckpointInput } from "./checkpoint.ts"
import { inputOf, linesUnder, NONE, rowOf, SECTIONS, storedHeading, UNREAD } from "./checkpoint-laws.ts"
import { generatedHistory, type History, historyOf, openInStore, storeRows, Write } from "./checkpoint-upgrade-laws.ts"

const SEEDS = Arr.makeBy(200, (at) => at + 1)

/** The heading a section stands under when its store, not the log, says what is open. */
const labelled = (heading: string) => storedHeading(heading.slice("## ".length))

/** The rows a section lists, under its own heading or the store's label. */
const listed = (text: string, heading: string): ReadonlyArray<string> =>
  [...linesUnder(text, heading), ...linesUnder(text, labelled(heading))].flatMap((line) => Arr.filter([rowOf(line)], () => line.startsWith("- ") && line !== NONE && !line.startsWith(UNREAD))).toSorted()

/** The checkpoint of a history, the hook answering each store with what the store holds (or with why it did not read). */
const checkpointOf = (history: History, answered: boolean): string => {
  const rows = storeRows(history)
  const answer = (section: "queue" | "questions", held: ReadonlyArray<{ readonly id: string; readonly words: string }>) => ({
    section,
    rows: Option.match(Option.liftPredicate(held, () => answered), { onNone: () => Result.fail("the store did not answer"), onSome: Result.succeed }),
  })
  const input: LogCheckpointInput = { ...inputOf(history.session, history.turns), fromStore: [answer("queue", rows.queue), answer("questions", rows.questions)] }
  return checkpointOfLog(input)
}

describe("U1 a log the installed pair began: what the checkpoint lists open is what the store holds open", () => {
  test("over generated histories of the old writers then 0..n writes of the new, every row listed open in the questions or the queue is open in its store at the cut, and every row open there is listed", () => {
    const wrong = SEEDS.flatMap((seed) => {
      const history = generatedHistory(seed)
      const text = checkpointOf(history, true)
      const store = openInStore(history)
      const seen = { queue: listed(text, SECTIONS.queue), questions: listed(text, SECTIONS.questions) }
      return Arr.filter([{ seed, seen, store }], () => seen.queue.join() !== store.queue.join() || seen.questions.join() !== store.questions.join())
    })
    expect(wrong.slice(0, 3)).toEqual([])
    // The histories hold both kinds: a store the new pair wrote since, and one it never did.
    const histories = SEEDS.map(generatedHistory)
    expect([histories.some((each) => each.old.queue && !each.healed.queue), histories.some((each) => each.old.queue && each.healed.queue)]).toEqual([true, true])
    expect([histories.some((each) => each.old.questions && !each.healed.questions), histories.some((each) => each.old.questions && each.healed.questions)]).toEqual([true, true])
  })
})

describe("U2 a section the log cannot vouch for is the store's, labelled; one it can is the log's", () => {
  test("a section its log vouches for stands under its own heading whatever the store answered; one it cannot stands under the store label with the store's rows, or UNREAD with why when the store did not answer", () => {
    const wrong = SEEDS.flatMap((seed) => {
      const history = generatedHistory(seed)
      const answered = checkpointOf(history, true)
      const unanswered = checkpointOf(history, false)
      const sections = [
        { key: "queue", heading: SECTIONS.queue },
        { key: "questions", heading: SECTIONS.questions },
      ] as const
      return sections.flatMap(({ key, heading }) => {
        const vouched = !history.old[key] || history.healed[key]
        const own = () =>
          answered.split("\n").includes(heading) && !answered.includes(labelled(heading)) && linesUnder(answered, heading).join() === linesUnder(unanswered, heading).join()
        const store = () =>
          !answered.split("\n").includes(heading) &&
          answered.split("\n").includes(labelled(heading)) &&
          linesUnder(unanswered, labelled(heading)).length === 1 &&
          Option.exists(Arr.head(linesUnder(unanswered, labelled(heading))), (line) => line.startsWith(UNREAD) && line.includes("the store did not answer"))
        const holds = Bool.match(vouched, { onTrue: own, onFalse: store })
        return Arr.filter([{ seed, heading, vouched }], () => !holds)
      })
    })
    expect(wrong.slice(0, 3)).toEqual([])
  })
})

describe("the PB case of verify-1207w", () => {
  // One kernel cell of the installed pair set old-done and old-open running, then old-done done, and asked q1 and q2;
  // the owner answered q2 by letter; then the upgrade and a compaction. The store holds old-done done (revision 2).
  const pb = historyOf("ses_pb", [
    { writer: "old", writes: [Write.item({ id: "old-done", state: "running" }), Write.item({ id: "old-open", state: "running" }), Write.item({ id: "old-done", state: "done" }), Write.ask(), Write.ask()] },
    { writer: "old", writes: [Write.answer({ id: "q2" })] },
  ])

  test("the done item is not listed as running: the queue stands under the store label with the store's one open item, and the questions likewise with q1 alone", () => {
    const text = checkpointOf(pb, true)
    expect(text.split("\n")).not.toContain(SECTIONS.queue)
    expect(linesUnder(text, labelled(SECTIONS.queue))).toEqual(["- queue:old-open [running] Build old-open"])
    expect(listed(text, SECTIONS.questions)).toEqual(["question:q1"])
    expect(text).not.toContain("old-done")
  })

  test("one write of the new pair after it heals the queue: the log's own section again, every row cited", () => {
    const healed = historyOf("ses_pb_healed", [
      { writer: "old", writes: [Write.item({ id: "old-done", state: "running" }), Write.item({ id: "old-open", state: "running" }), Write.item({ id: "old-done", state: "done" })] },
      { writer: "new", writes: [Write.item({ id: "new-one", state: "running" })] },
    ])
    const text = checkpointOf(healed, false)
    expect(listed(text, SECTIONS.queue)).toEqual(["queue:new-one", "queue:old-open"])
    expect(linesUnder(text, SECTIONS.queue).every((line) => line.includes("[ses_pb_healed/msg_"))).toBe(true)
  })
})
