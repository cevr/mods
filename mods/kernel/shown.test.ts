// Law (repeated-output-is-shown-once): a long run of lines a session was already shown is one line in a new answer.
// Over generated sequences of answers and resets: putting back the lines each replacement stands for gives the text
// byte for byte; every replaced run was shown in one answer after the last reset; a run printed again after its
// replacement is whole; text without a long repeat is unchanged.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Option } from "effect"
import { fold } from "@dotfiles/decider/decider"
import { CellAnswer, readOnce } from "./answer.ts"
import { CellRan, KernelSessionId, KernelStarted } from "./session.ts"
import { MAX_SHOWN_LINES, nothingShown, RUN_CHARS, RUN_LINES, type Run, showed, shownNote, showOnce } from "./shown.ts"
import { viewOf } from "./output.ts"

const VIEW = 8_000

/** A generator of numbers under `below`, the same for the same seed (mulberry32). */
const numbers = (seed: number) => {
  let state = seed
  return (below: number) => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below
  }
}

/** The places `run` stands whole in `lines`, one after another. */
const placesIn = (lines: ReadonlyArray<string>, run: ReadonlyArray<string>) =>
  lines.flatMap((_, at) => Arr.filter([at], () => run.every((line, offset) => lines[at + offset] === line)))

/** `shown` with the lines each replacement stands for in its place again. */
const putBack = (shown: string, original: ReadonlyArray<string>, runs: ReadonlyArray<Run>) => {
  const lines = shown.split("\n")
  for (const { from, to } of runs) {
    const run = original.slice(from, to)
    expect(lines[from]).toBe(shownNote(run[0] ?? "", run.at(-1) ?? "", run.length))
    lines.splice(from, 1, ...run)
  }
  return lines.join("\n")
}

/** Files whose lines repeat within and across them: short lines, blank ones, and lines of their own. */
const filesOf = (next: (below: number) => number) =>
  Arr.makeBy(3, (file) =>
    Arr.makeBy(120, (line) => {
      const kind = next(10)
      if (kind < 2) return ""
      if (kind < 4) return "  }"
      if (kind < 5) return `shared line ${next(4)} ${"s".repeat(40)}`
      return `file ${file} line ${line} ${"x".repeat(next(90))}`
    }),
  )

describe("a long run a session was shown is shown once", () => {
  test("over generated answers and resets", () => {
    let replacements = 0
    let again = 0
    for (let seed = 1; seed <= 150; seed++) {
      const next = numbers(seed)
      const files = filesOf(next)
      let shown = nothingShown
      let read: Array<ReadonlyArray<string>> = []
      let replaced: Array<ReadonlyArray<string>> = []
      for (let step = 0; step < 25; step++) {
        // A compaction or a revert: the earlier answers are out of reach.
        if (next(12) === 0) {
          shown = nothingShown
          read = []
          replaced = []
        }
        const original = Arr.makeBy(1 + next(3), () => {
          // What was replaced is printed again now and then, else a stretch of a file.
          const past = Arr.get(replaced, next(4 * (replaced.length + 1)))
          if (Option.isSome(past)) return past.value
          const file = files[next(files.length)] ?? []
          const from = next(file.length)
          return [...file.slice(from, from + 1 + next(100)), ...Arr.makeBy(next(2), () => `new ${seed}.${step}`)]
        }).flat()
        const text = original.join("\n")
        const once = showOnce(shown, text)

        expect(putBack(once.text, original, once.runs)).toBe(text)
        for (const { from, to } of once.runs) {
          const run = original.slice(from, to)
          expect(run.length).toBeGreaterThanOrEqual(RUN_LINES)
          expect(run.join("\n").length).toBeGreaterThanOrEqual(RUN_CHARS)
          expect(read.some((answer) => placesIn(answer, run).length > 0)).toBe(true)
        }
        for (const past of replaced) {
          for (const at of placesIn(original, past)) {
            again++
            expect(once.runs.some(({ from, to }) => from < at + past.length && at < to)).toBe(false)
          }
        }
        if (once.runs.length === 0) expect(once.text).toBe(text)

        replacements += once.runs.length
        replaced = [...replaced, ...once.runs.map(({ from, to }) => original.slice(from, to))]
        const answer = viewOf(once.text, VIEW)
        read = [...read, answer.split("\n")]
        shown = showed(once.shown, answer)
      }
    }
    // The generator reaches what the law is about.
    expect(replacements).toBeGreaterThan(200)
    expect(again).toBeGreaterThan(200)
  })

  const file = Arr.makeBy(200, (line) => `line ${line} of the file, ${"y".repeat(20)}`)

  test("text without a long repeat is unchanged: too few lines, too few characters, or lines not shown together", () => {
    const shown = showed(nothingShown, [...file, ...Arr.makeBy(60, () => "")].join("\n"))
    const texts = [
      file.slice(0, RUN_LINES - 1).join("\n"),
      ["a", ...Arr.makeBy(60, () => ""), "b"].join("\n"),
      file.filter((_, line) => line % 2 === 0).join("\n"),
      Arr.makeBy(50, (line) => `something else entirely, line ${line}`).join("\n"),
    ]
    for (const text of texts) expect(showOnce(shown, text)).toEqual({ text, runs: [], shown })
  })

  test("a run is looked for before the cut, and only what was read after it is known", () => {
    const text = Arr.makeBy(600, (line) => `line ${line} of a file longer than the view`)
    const first = viewOf(text.join("\n"), VIEW)
    const once = showOnce(showed(nothingShown, first), text.join("\n"))
    // The head and the tail were read; the middle the cut left out was not, and it has the room now.
    expect(once.runs.length).toBe(2)
    expect(once.text).toContain("\nline 300 of a file")
    expect(once.runs[0]?.from).toBe(0)
    expect(once.runs[1]?.to).toBe(600)
  })

  test("the record is bounded: past it the oldest answers go, and their lines are shown again", () => {
    const text = file.join("\n")
    let shown = showed(nothingShown, text)
    for (let answer = 0; answer < MAX_SHOWN_LINES / 100; answer++) shown = showed(shown, Arr.makeBy(100, (line) => `answer ${answer} line ${line}`).join("\n"))
    expect(shown.pages.reduce((sum, page) => sum + page.lines.length, 0)).toBeLessThanOrEqual(MAX_SHOWN_LINES)
    expect(showOnce(shown, text).text).toBe(text)
  })

  test("the kernel's notes and a failed cell's words are whole; the notes stand beside a replaced run", () => {
    const session = KernelSessionId.make("ses_1")
    const short = file.slice(0, 100)
    const started = KernelStarted.make({ session, restored: [], lost: Arr.makeBy(3, (at) => `lost${at}`) })
    const cell = (ok: boolean) => CellRan.make({ session, ok, output: short.join("\n"), display: "42", unkept: [], stored: true })
    const answer = (ok: boolean, shown = nothingShown) => readOnce(fold(CellAnswer, [started, cell(ok)]), VIEW, "bun", shown)
    const first = answer(true)
    const [note = ""] = first.answer.text.split("\n")
    expect(note).toStartWith("[new kernel;")
    expect(answer(false, first.shown).answer).toEqual({ ok: false, text: first.answer.text })
    expect(answer(true, first.shown).answer.text).toBe([note, shownNote(short[0] ?? "", "42", 101)].join("\n"))
  })
})
