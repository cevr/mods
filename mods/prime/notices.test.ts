// A run of the host's one-row notices folds into one line that tallies them by kind (notices.ts).
import { describe, expect, test } from "bun:test"
import { Match, Option } from "effect"
import { noticeFold, noticeRun, noticeTally, TALLY_WIDTH } from "./notices.ts"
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
const fold = (messages: ReadonlyArray<Message>, message: Message) => Option.getOrThrow(noticeFold(messages, message.id))

describe("a run of notices", () => {
  test("letters next to each other read as one line with their handles summed, the plural right", () => {
    const run = [handles(3), handles(1), handles(1)]
    const [first, ...rest] = run.map((each) => fold(run, each))
    expect(first).toEqual({
      drawn: true,
      glyph: "◈",
      header: "5 handles",
      rows: [
        { glyph: "◈", text: "3 handles settled" },
        { glyph: "◈", text: "1 handle settled" },
        { glyph: "◈", text: "1 handle settled" },
      ],
    })
    expect(rest.map((each) => each.drawn)).toEqual([false, false])
  })

  test("eleven one-handle letters are one line of eleven", () => {
    const run = Array.from({ length: 11 }, () => handles(1))
    expect(fold(run, run[0]!).header).toBe("11 handles")
  })

  test("a single notice folds too, as a single call does; one handle is singular", () => {
    const one = [handles(1)]
    expect(fold(one, one[0]!)).toMatchObject({ drawn: true, header: "1 handle", rows: [{ glyph: "◈", text: "1 handle settled" }] })
  })

  test("kinds mix in one run, the largest count first; a different notice does not break it", () => {
    const run = [handles(1), monitor(), handles(2), notice("Message from a session", { source: "mail" }), notice("verifier r1 · narrow", { source: "orchestrate" })]
    expect(fold(run.slice(0, 4), run[0]!).header).toBe("3 handles, 1 monitor, 1 message")
    expect(noticeRun(run, run[3]!.id)).toHaveLength(5)
    expect(fold(run, run[4]!)).toMatchObject({ drawn: false, header: "5 notices" })
  })

  test("each drawn row that is no notice breaks the run: text, a thought, a call group, a prompt, a stop notice", () => {
    for (const between of [step({ type: "text", text: "Done." }), step({ type: "reasoning", text: "Hm." }), step(call), user("Go on."), stop()]) {
      const messages = [handles(1), handles(1), between, handles(1)]
      expect(noticeRun(messages, messages[0]!.id)).toHaveLength(2)
      expect(fold(messages, messages[3]!)).toMatchObject({ drawn: true, header: "1 handle" })
    }
  })

  test("what draws no row does not break it: an idle marker, an untitled notice", () => {
    const messages = [handles(1), idle(), notice("  ", { source: "handles" }), handles(1)]
    expect(fold(messages, messages[0]!).header).toBe("2 handles")
    expect(fold(messages, messages[3]!).drawn).toBe(false)
  })

  test("a subagent's question and its answer count as questions; an unknown program's as notices", () => {
    expect(noticeTally([notice("implementor asks · May it?", { source: "questions" }), notice("answered q1 · No", { source: "questions" }), notice("x", { source: "tally" })])).toBe("2 questions, 1 notice")
  })

  test("wakes due together count each wake by its kind; an alarm reads as a wake", () => {
    const batch = notice("2 wakes due together · w1, w2", { source: "wake", kind: "alarm", rows: [{ kind: "alarm" }, { kind: "monitor" }] })
    expect(noticeTally([batch, notice("job j1 · ok", { source: "wake", kind: "job" })])).toBe("1 wake, 1 monitor, 1 job")
  })

  test("a tally wider than a phone's row is only counted; mail alone keeps its glyph", () => {
    const run = [handles(1), monitor(), notice("job j1", { source: "wake", kind: "job" }), notice("latch l1", { source: "wake", kind: "latch" }), notice("m", { source: "mail" }), notice("g", { source: "goal" })]
    const header = noticeTally(run)
    expect(header).toBe("6 notices")
    expect(header.length).toBeLessThanOrEqual(TALLY_WIDTH)
    const mail = [notice("a", { source: "mail" }), notice("b", { source: "mail" })]
    expect(fold(mail, mail[0]!)).toMatchObject({ glyph: "✉", header: "2 messages" })
  })

  test("the folds read the messages, never change them", () => {
    const run = [handles(3), handles(1)]
    const before = structuredClone(run)
    fold(run, run[0]!)
    expect(run).toEqual(before)
  })

  test("a stop notice or any other message folds into no run", () => {
    const messages = [stop(), user("Hi")]
    expect(Option.isNone(noticeFold(messages, messages[0]!.id))).toBe(true)
    expect(Option.isNone(noticeFold(messages, messages[1]!.id))).toBe(true)
  })
})
