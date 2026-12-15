import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { CAP, digest, SUMMARY, waitingNotice, type Result } from "./digest.ts"

const result = (n: number, text = `result ${n}`, source = "shell"): Result => ({
  id: `msg_${n}`,
  text,
  metadata: { source },
})

describe("digest", () => {
  test("a single result goes as itself: a take of one, which the host delivers unchanged", () => {
    expect(digest([result(1)]).take).toBe(1)
  })

  test("several go as one message: an index line each (kind, id, summary, where the full text is), then the texts", () => {
    const made = digest([result(1), result(2, "the job ended\nexit 0", "job")])
    expect(made.take).toBe(2)
    expect(made.text?.split("\n")).toEqual([
      '<background-digest results="2">',
      "2 background results arrived while you worked, oldest first:",
      "1. shell msg_1: result 1 (full text: #1 below)",
      "2. job msg_2: the job ended exit 0 (full text: #2 below)",
      "</background-digest>",
      "#1 shell msg_1",
      "result 1",
      "#2 job msg_2",
      "the job ended",
      "exit 0",
    ])
    expect(made.description).toBe("2 background results")
  })

  test("a summary is one clipped line; the full text stays whole", () => {
    const long = "x".repeat(SUMMARY * 2)
    const made = digest([result(1, long), result(2)])
    const index = made.text.split("\n")[2]
    expect(index).toContain(`${"x".repeat(SUMMARY - 1)}…`)
    expect(made.text).toContain(long)
  })

  test("it stays within CAP and counts the rest, which wait whole for the next turn", () => {
    const results = Array.from({ length: 10 }, (_, n) => result(n + 1, "y".repeat(3_000)))
    const made = digest(results)
    expect(made.take).toBeGreaterThan(1)
    expect(made.take).toBeLessThan(10)
    expect(made.text.length).toBeLessThanOrEqual(CAP)
    expect(made.text).toContain(`${10 - made.take} more wait; they arrive as the next turn.`)
    expect(made.description).toBe(`${made.take} background results, ${10 - made.take} more next turn`)
  })

  test("a result longer than CAP goes alone, whole", () => {
    expect(digest([result(1, "z".repeat(CAP + 1)), result(2)]).take).toBe(1)
  })
})

describe("waitingNotice", () => {
  test("a prompt mid-work, or ahead of waiting input, is told the user waits", () => {
    expect(Option.getOrElse(waitingNotice(false, Option.some({ user: true, waiting: 0 })), () => "")).toMatch(/user[^"]{0,80}waiting/i)
    expect(Option.getOrElse(waitingNotice(true, Option.some({ user: true, waiting: 2 })), () => "")).toContain("2 background results wait")
  })

  test("a session's first prompt with nothing behind it, or a step without the user's prompt, is told nothing", () => {
    expect(waitingNotice(true, Option.some({ user: true, waiting: 0 }))).toEqual(Option.none())
    expect(waitingNotice(false, Option.some({ user: false, waiting: 3 }))).toEqual(Option.none())
    expect(waitingNotice(false, Option.none())).toEqual(Option.none())
  })
})
