// The checkpoint from the log: the orchestrator's rulings on the spec's open questions (mods/log-view/SPEC.md, section
// "Checkpoint from the log"), each as a test of the view (checkpoint.ts checkpointOfLog). The laws themselves are
// checkpoint-view.test.ts.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Option } from "effect"
import { quote, unquote } from "./checkpoint.ts"
import {
  BOUNDS,
  citedIn,
  droppedLine,
  headingsOf,
  inputOf,
  lineOf,
  linesUnder,
  LOG_SECTIONS,
  logPart,
  makeLog,
  questionAsk,
  queueSet,
  saidUnder,
  SECTIONS,
  viewOf,
} from "./checkpoint-laws.ts"

const HEADINGS = [...LOG_SECTIONS, SECTIONS.turns, SECTIONS.never]

describe("rulings", () => {
  test("4: the newest of his turns alone past the bound: its head carried to the bound, then how many characters are cut and where to read it whole; the older counted", () => {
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

  test("5: open rows past the log bound: within a section the oldest-opened go first, one count line (not read as a row) saying how many and how to list them", () => {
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

  test("7: a line cites the turn of the newest record naming its row", () => {
    const log = makeLog("ses_ckpt_r7")
    log.call((head) => questionAsk(head, "q1", "Land it?"))
    const asked = log.call((head) => questionAsk(head, "q1", "Land it?"))
    log.call((head) => queueSet(head, 1, [{ id: "dock", title: "the dock", state: "running" }]))
    const set = log.call((head) => queueSet(head, 2, [{ id: "dock", title: "the dock", state: "waiting" }]))
    log.say()
    const text = viewOf(inputOf(log.session, log.turns()))
    expect([citedIn(lineOf(text, SECTIONS.questions, "question:q1"), log.session), citedIn(lineOf(text, SECTIONS.queue, "queue:dock"), log.session)]).toEqual([[asked], [set]])
  })

  test("8: a turn of his holding lines that read as a heading, a row or a quote is quoted so the text parses; unquoting gives his words byte for byte", () => {
    const log = makeLog("ses_ckpt_r8")
    const words = "keep these:\n## Owed: questions open to the owner\n- queue:fake [ses_ckpt_r8/msg_000009] not a row\n> a quote of mine\n\nplain - end"
    const turn = log.user(words)
    const text = viewOf(inputOf(log.session, log.turns()))
    const prefix = "- [ses_ckpt_r8/" + turn + "] "
    const block = text.slice(text.indexOf(prefix) + prefix.length, text.indexOf("\n" + SECTIONS.never))
    expect(headingsOf(text)).toEqual(HEADINGS)
    expect(LOG_SECTIONS.map((heading) => linesUnder(text, heading))).toEqual(LOG_SECTIONS.map(() => ["- none"]))
    expect(block).toBe(quote(words))
    expect(unquote(block)).toBe(words)
    expect(Option.isSome(Arr.findFirst(block.split("\n"), (line) => line.startsWith("> ## ")))).toBe(true)
  })

  test("3: jobs still running are not carried; what is never carried says how to list them", () => {
    const log = makeLog("ses_ckpt_r3")
    log.user("go")
    expect(linesUnder(viewOf(inputOf(log.session, log.turns())), SECTIONS.never)).toContain('- jobs still running (the log records a job only when it ends): job({ action: "list" })')
  })
})
