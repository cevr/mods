// A run of the host's one-row notices folds into one line that tallies them by kind (notices.ts).
import { describe, expect, test } from "bun:test"
import { Match, Option } from "effect"
import { activityItem, activityWords, type NoticeFold, noticeFold, noticeRun, noticeTally, TALLY_WIDTH } from "./notices.ts"
import type { Fields, Message, Part, SyntheticMessage } from "./session.ts"

let made = 0
const next = () => ++made
const notice = (description: string, metadata: Fields): SyntheticMessage => {
  const at = next()
  return { id: `msg_${at}`, type: "synthetic", time: { created: at }, text: `the letter the model reads, ${at}`, description, metadata }
}
const plural = (count: number) => Match.value(count).pipe(Match.when(1, () => "handle"), Match.orElse(() => "handles"))
const handles = (count: number) => notice(`${count} ${plural(count)} settled`, { source: "handles", handles: [], more: 0 })
const monitor = () => notice("monitor w000005 changed · The deploy", { source: "wake", kind: "monitor" })
const user = (text: string): Message => {
  const at = next()
  return { id: `msg_${at}`, type: "user", time: { created: at }, text }
}
const step = (part: Part): Message => {
  const at = next()
  return { id: `msg_${at}`, type: "assistant", time: { created: at }, content: [part] }
}
const call: Part = { type: "tool", id: "call_1", name: "shell", state: { status: "completed", input: {}, content: [] }, time: { created: 1 } }
const idle = (): Message => {
  const at = next()
  return { id: `msg_${at}`, type: "idle", time: { created: at } }
}
const stop = () => notice("Review the diff", { source: "subagent", state: "completed" })
const fold = (messages: ReadonlyArray<Message>, message: Message, elsewhere: (each: SyntheticMessage) => boolean = () => false) =>
  Option.getOrThrow(noticeFold(messages, message.id, elsewhere))
/** A line's words, without their tones. */
const words = (line: Pick<NoticeFold, "header">) => line.header.map((run) => run.text).join("")
const tally = (notices: ReadonlyArray<SyntheticMessage>) => words({ header: noticeTally(notices) })
const shell = (state: string) => notice("bun run build", { source: "shell", state })
const agent = (state: string) => notice("Fix the parser", { source: "subagent", state, agent: "implementor" })

describe("a run of notices", () => {
  test("letters next to each other read as one line with their calls summed, the plural right, never as handles", () => {
    const run = [handles(3), handles(1), handles(1)]
    const [first, ...rest] = run.map((each) => fold(run, each))
    expect(first).toEqual({
      drawn: true,
      glyph: { char: "◈", tone: "muted" },
      header: [{ text: "5 calls ended", tone: "muted" }],
      rows: run.map((each, at) => ({ id: each.id, stop: false, glyph: "◈", text: ["3 background calls ended", "1 background call ended", "1 background call ended"][at] })),
    })
    expect(rest.map((each) => each.drawn)).toEqual([false, false])
  })

  test("eleven one-handle letters are one line of eleven", () => {
    const run = Array.from({ length: 11 }, () => handles(1))
    expect(words(fold(run, run[0]!))).toBe("11 calls ended")
  })

  test("a single notice folds too, as a single call does; one handle is singular", () => {
    const one = [handles(1)]
    expect(fold(one, one[0]!)).toMatchObject({ drawn: true, header: [{ text: "1 call ended" }], rows: [{ glyph: "◈", text: "1 background call ended" }] })
  })

  test("a letter that names its calls reads as the work they were and how each ended, never as handles", () => {
    const letter = notice("3 handles settled", {
      source: "handles",
      handles: [
        { id: "h_1", kind: "call", disposition: "succeeded", at: 1, record: { tool: "shell", status: "completed", input: { command: "bun test" } } },
        { id: "h_2", kind: "call", disposition: "failed", at: 2, tool: "orchestrate", note: "land u" },
        { id: "h_3", kind: "call", disposition: "lost", at: 3, tool: "subagent" },
      ],
      more: 2,
    })
    const line = fold([letter], letter)
    expect(Option.getOrThrow(activityWords(letter))).toEqual([
      { one: "shell finished", other: "shells finished", count: 1 },
      { one: "call failed", other: "calls failed", count: 1, tone: "error" },
      { one: "agent failed", other: "agents failed", count: 1, tone: "error" },
      { one: "call ended", other: "calls ended", count: 2 },
    ])
    expect(line.rows.map((row) => row.text)).toEqual(["shell bun test finished · orchestrate land u failed · subagent lost · +2 more"])
    expect([words(line), ...line.rows.map((row) => row.text)].join(" ")).not.toMatch(/\bhandles?\b/)
  })

  test("kinds mix in one run, the largest count first; a different notice does not break it", () => {
    const run = [handles(1), monitor(), handles(2), notice("Message from a session", { source: "mail" }), notice("verifier r1 · narrow", { source: "orchestrate" })]
    expect(words(fold(run.slice(0, 4), run[0]!))).toBe("3 calls ended, 1 monitor, 1 message")
    expect(noticeRun(run, run[3]!.id)).toHaveLength(5)
    expect(fold(run, run[4]!)).toMatchObject({ drawn: false, header: [{ text: "5 notices" }] })
  })

  test("each drawn row that is no notice breaks the run: text, a thought, a call group, a prompt, a stop notice drawn elsewhere", () => {
    for (const between of [step({ type: "text", text: "Done." }), step({ type: "reasoning", text: "Hm." }), step(call), user("Go on."), stop()]) {
      const messages = [handles(1), handles(1), between, handles(1)]
      const elsewhere = (each: SyntheticMessage) => each.id === between.id
      expect(noticeRun(messages, messages[0]!.id, elsewhere)).toHaveLength(2)
      expect(fold(messages, messages[3]!, elsewhere)).toMatchObject({ drawn: true, header: [{ text: "1 call ended" }] })
    }
  })

  test("a stop notice beside other notices folds into their run, counted by actor and ending", () => {
    const messages = [handles(2), shell("completed"), handles(1)]
    expect(words(fold(messages, messages[0]!))).toBe("3 calls ended, 1 shell finished")
    expect(fold(messages, messages[1]!).drawn).toBe(false)
    expect(fold(messages, messages[0]!).rows.map((row) => row.stop)).toEqual([false, true, false])
    const beside = [handles(1), stop()]
    expect(words(fold(beside, beside[1]!))).toBe("1 call ended, 1 agent finished")
  })

  test("stop notices alone read as the worker group does: the glyph ●, `2 agents finished`", () => {
    const messages = [agent("completed"), agent("completed")]
    expect(fold(messages, messages[0]!)).toMatchObject({ glyph: { char: "●", tone: "muted" }, header: [{ text: "2 agents finished", tone: "muted" }] })
  })

  test("a failure stays in sight: its count last in the error tone, the line's glyph ✗; a cancel in the warning tone", () => {
    const messages = [shell("error"), handles(1)]
    const line = fold(messages, messages[0]!)
    expect(line.glyph).toEqual({ char: "✗", tone: "error" })
    expect(line.header).toEqual([
      { text: "1 call ended", tone: "muted" },
      { text: ", ", tone: "muted" },
      { text: "1 shell failed", tone: "error" },
    ])
    const ended = [shell("error"), agent("cancelled")]
    expect(fold(ended, ended[0]!).header).toEqual([
      { text: "1 agent cancelled", tone: "warning" },
      { text: ", ", tone: "muted" },
      { text: "1 shell failed", tone: "error" },
    ])
    const alone = [shell("error")]
    expect(fold(alone, alone[0]!)).toMatchObject({ glyph: { char: "✗", tone: "error" }, header: [{ text: "1 shell failed", tone: "error" }] })
  })

  test("past the phone's width a run is counted, its failures still said in the error tone", () => {
    const run = [handles(1), monitor(), notice("job j1", { source: "wake", kind: "job" }), notice("m", { source: "mail" }), shell("error")]
    expect(noticeTally(run)).toEqual([
      { text: "5 notices", tone: "muted" },
      { text: ", ", tone: "muted" },
      { text: "1 shell failed", tone: "error" },
    ])
  })

  test("what draws no row does not break it: an idle marker, an untitled notice", () => {
    const messages = [handles(1), idle(), notice("  ", { source: "handles" }), handles(1)]
    expect(words(fold(messages, messages[0]!))).toBe("2 calls ended")
    expect(fold(messages, messages[3]!).drawn).toBe(false)
  })

  test("a subagent's question and its answer count as questions; an unknown program's as notices", () => {
    expect(tally([notice("implementor asks · May it?", { source: "questions" }), notice("answered q1 · No", { source: "questions" }), notice("x", { source: "tally" })])).toBe("2 questions, 1 notice")
  })

  test("wakes due together count each wake by its kind; an alarm reads as a wake", () => {
    const batch = notice("2 wakes due together · w1, w2", { source: "wake", kind: "alarm", rows: [{ kind: "alarm" }, { kind: "monitor" }] })
    expect(tally([batch, notice("job j1 · ok", { source: "wake", kind: "job" })])).toBe("1 wake, 1 monitor, 1 job")
  })

  test("a tally wider than a phone's row is only counted; mail alone keeps its glyph", () => {
    const run = [handles(1), monitor(), notice("job j1", { source: "wake", kind: "job" }), notice("latch l1", { source: "wake", kind: "latch" }), notice("m", { source: "mail" }), notice("g", { source: "goal" })]
    const header = tally(run)
    expect(header).toBe("6 notices")
    expect(header.length).toBeLessThanOrEqual(TALLY_WIDTH)
    const mail = [notice("a", { source: "mail" }), notice("b", { source: "mail" })]
    expect(fold(mail, mail[0]!)).toMatchObject({ glyph: { char: "✉" }, header: [{ text: "2 messages" }] })
  })

  test("a digest counts its results by kind, as the notices it folded would", () => {
    const results = [
      { id: "msg_1", description: "Fix money parsing", metadata: { source: "subagent", state: "completed" } },
      { id: "msg_2", description: "Fix CSV quoting", metadata: { source: "subagent", state: "completed" } },
      { id: "msg_3", description: "Fix month padding", metadata: { source: "subagent", state: "completed" } },
    ]
    const made = notice("3 background results", { digest: results.map((each) => each.id), results })
    const line = fold([made], made)
    expect(line.glyph).toEqual({ char: "●", tone: "muted" })
    expect(words(line)).toBe("3 agents finished")
    expect(line.rows[0]?.stop).toBe(true)
    expect(tally([made])).toBe("3 agents finished")
    const mixed = notice("2 background results", {
      digest: ["msg_1", "msg_2"],
      results: [
        { id: "msg_1", description: "Fix money parsing", metadata: { source: "subagent", state: "completed" } },
        { id: "msg_2", description: "bun test", metadata: { source: "shell", state: "error" } },
      ],
    })
    expect(tally([mixed])).toBe("1 agent finished, 1 shell failed")
  })

  test("the folds read the messages, never change them", () => {
    const run = [handles(3), handles(1)]
    const before = structuredClone(run)
    fold(run, run[0]!)
    expect(run).toEqual(before)
  })

  test("a stop notice drawn elsewhere, or any message that is no notice, folds into no run", () => {
    const messages = [stop(), user("Hi")]
    expect(Option.isNone(noticeFold(messages, messages[0]!.id, () => true))).toBe(true)
    expect(Option.isNone(noticeFold(messages, messages[1]!.id))).toBe(true)
  })
})

describe("a notice in the host's activity row", () => {
  test("counts with the run's own nouns: handles summed, wakes by kind, a failure in the error tone, a cancel in the warning tone", () => {
    const words = (message: Message) => Option.getOrThrow(activityWords(message))
    expect(words(handles(3))).toEqual([{ one: "call ended", other: "calls ended", count: 3 }])
    expect(words(monitor())).toEqual([{ one: "monitor", other: "monitors", count: 1 }])
    expect(words(shell("completed"))).toEqual([{ one: "shell finished", other: "shells finished", count: 1 }])
    expect(words(shell("error"))).toEqual([{ one: "shell failed", other: "shells failed", count: 1, tone: "error" }])
    expect(words(agent("cancelled"))).toEqual([{ one: "agent cancelled", other: "agents cancelled", count: 1, tone: "warning" }])
  })

  test("the host gets one noun for a notice of one kind, which a host from before the stretch fold reads too", () => {
    expect(activityItem(handles(3))).toEqual({ one: "call ended", other: "calls ended", count: 3 })
    expect(activityItem(shell("error"))).toEqual({ one: "shell failed", other: "shells failed", count: 1, tone: "error" })
    expect(activityItem(user("hi"))).toBeUndefined()
  })

  test("no words for anything but a program's titled notice, nor for an instruction load the host counts itself", () => {
    expect(Option.isNone(activityWords(user("hi")))).toBe(true)
    expect(Option.isNone(activityWords(step(call)))).toBe(true)
    expect(Option.isNone(activityWords(notice("", { source: "handles" })))).toBe(true)
    expect(Option.isNone(activityWords(notice("Instructions updated", { instruction: { paths: ["AGENTS.md"] } })))).toBe(true)
  })
})
