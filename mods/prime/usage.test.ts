import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { partOf, type AssistantMessage } from "./session.ts"
import { contextUsage, effectiveWindow, type Metered } from "./usage.ts"

const model = { providerID: "anthropic", id: "opus" }
const tokens = (input: number) => ({ input, output: 200, reasoning: 0, cache: { read: 800, write: 0 } })
const step = (id: string, input: number): Metered => ({ id, type: "assistant", model, tokens: tokens(input) })
const window = (known: number | undefined) => () => known

describe("contextUsage", () => {
  test("counts the newest step's tokens against its model's window", () => {
    expect(contextUsage([step("a", 100), step("b", 1000)], window(8000))).toMatchObject({ tokens: 2000, percent: 25 })
  })

  test("has no percent while the window is unknown", () => {
    expect(contextUsage([step("a", 1000)], window(undefined))).toMatchObject({ tokens: 2000, percent: undefined })
  })

  test("reads nothing before a completed compaction, and stops at the revert point", () => {
    const compacted: ReadonlyArray<Metered> = [step("a", 1000), { id: "c", type: "compaction", status: "completed" }]
    expect(contextUsage(compacted, window(8000))).toBeUndefined()
    const running: ReadonlyArray<Metered> = [step("a", 1000), { id: "c", type: "compaction", status: "running" }]
    expect(contextUsage(running, window(8000))?.tokens).toBe(2000)
    expect(contextUsage([step("a", 100), step("b", 1000)], window(8000), "b")).toMatchObject({ tokens: 1100, percent: 14 })
    expect(contextUsage([step("a", 100)], window(8000), "gone")).toBeUndefined()
  })

  test("asks the window for the step's own model and agent", () => {
    const seen: Array<[string, string | undefined]> = []
    const usage = contextUsage([{ ...step("a", 1000), agent: "planner" }], (ref, agent) => {
      seen.push([ref.id, agent])
      return 8000
    })
    expect(usage).toMatchObject({ tokens: 2000, percent: 25 })
    expect(seen).toEqual([["opus", "planner"]])
  })

  test("is undefined until a step reports tokens", () => {
    expect(contextUsage([{ id: "a", type: "assistant", model }], window(8000))).toBeUndefined()
    expect(contextUsage([], window(8000))).toBeUndefined()
  })
})

describe("the latest turn's cache share", () => {
  const metered = (id: string, input: number, read: number, write: number): Metered => ({
    id,
    type: "assistant",
    model,
    tokens: { input, output: 10, reasoning: 0, cache: { read, write } },
  })
  const user = (id: string): Metered => ({ id, type: "user" })

  test("is the read share of the last turn's prompt tokens, rounded down, as the cache sidebar measures", () => {
    // Two steps: 100 + 9,000 + 900 and 50 + 9,800 + 150 prompt tokens, 18,800 of 20,000 read: 94%.
    const usage = contextUsage([user("u"), metered("a", 100, 9_000, 900), metered("b", 50, 9_800, 150)], window(100_000))
    expect(usage?.cache).toBe(94)
  })

  test("counts only the steps since the turn's prompt: an expiry after an idle shows at once", () => {
    const warm = [user("u1"), metered("a", 10, 9_990, 0), metered("b", 10, 9_990, 0)]
    // The next turn re-wrote its whole prefix: 0%, not the session's ~66%.
    const usage = contextUsage([...warm, user("u2"), metered("c", 10, 0, 9_990)], window(100_000))
    expect(usage?.cache).toBe(0)
  })

  test("is absent without cache activity: a provider that reports none reads as nothing, not 0%", () => {
    expect(contextUsage([user("u"), metered("a", 5_000, 0, 0)], window(100_000))).toEqual({ tokens: 5_010, percent: 5 })
  })

  test("stops at the revert point with the step it reads", () => {
    const messages = [user("u1"), metered("a", 10, 990, 0), user("u2"), metered("b", 1_000, 0, 0)]
    expect(contextUsage(messages, window(100_000), "u2")?.cache).toBe(99)
  })
})

describe("the latest step's output rate", () => {
  type Span = Metered["time"]
  const stepWith = (output: number, reasoning: number, time?: Span): Metered => ({
    id: "a",
    type: "assistant",
    model,
    time,
    tokens: { input: 1000, output, reasoning, cache: { read: 0, write: 0 } },
  })
  const at = (messages: ReadonlyArray<Metered>) => contextUsage(messages, window(100_000))?.rate

  /** The times a step can carry, each with the duration its rate is over: none where the start or the end is missing. */
  type Timed = { readonly time?: Span; readonly over: Option.Option<number> }
  const streamed = (created: number, firstToken: number, duration: number): Timed => ({
    time: { created, firstToken, completed: firstToken + duration },
    over: Option.some(duration),
  })
  const SPANS: ReadonlyArray<typeof streamed> = [
    streamed,
    (created, _, duration) => ({ time: { created, completed: created + duration }, over: Option.some(duration) }),
    (created, firstToken) => ({ time: { created, firstToken }, over: Option.none() }),
    (created, _, duration) => ({ time: { completed: created + duration }, over: Option.none() }),
    streamed,
    () => ({ over: Option.none() }),
  ]
  /** The first cases, their bounds pinned; every other value is drawn. */
  const PINNED: ReadonlyArray<{ readonly total?: number; readonly duration?: number; readonly kind?: number }> = [
    { total: 0, kind: 0 },
    { total: 200_000, kind: 1 },
    { duration: 0, kind: 0 },
    { duration: 600_000, kind: 1 },
  ]

  test("over generated steps, is absent exactly without output, time or positive duration, else round(tokens/seconds), finite and at least 1", () => {
    let seed = 0x2f6e2b1
    const below = (bound: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return Math.floor((seed / 2 ** 32) * bound)
    }
    const cases = Array.from({ length: 500 }, (_, index) => {
      const drawn = { total: below(200_001), duration: below(600_001), kind: below(SPANS.length), ...PINNED[index] }
      const reasoning = below(drawn.total + 1)
      const created = 1_000_000 + below(5000)
      const { time, over } = SPANS[drawn.kind]!(created, created + below(2000), drawn.duration)
      const expected = over.pipe(
        Option.filter((duration) => drawn.total > 0 && duration > 0),
        Option.map((duration) => Math.max(1, Math.round(drawn.total / (duration / 1000)))),
      )
      const actual = Option.fromUndefinedOr(at([stepWith(drawn.total - reasoning, reasoning, time)]))
      return { ...drawn, reasoning, time, expected, actual }
    })
    expect(cases.filter(({ expected, actual }) => Option.isSome(expected) !== Option.isSome(actual))).toEqual([])
    expect(cases.filter(({ expected, actual }) => Option.getOrElse(expected, () => 0) !== Option.getOrElse(actual, () => 0))).toEqual([])
    expect(cases.filter(({ actual }) => Option.exists(actual, (rate) => !Number.isInteger(rate) || rate < 1))).toEqual([])
  })

  test("uses first output to the step's end, and the step's start to its end when first output is unknown", () => {
    expect(at([stepWith(500, 0, { created: 0, firstToken: 1000, completed: 2000 })])).toBe(500)
    expect(at([stepWith(300, 100, { created: 0, completed: 2000 })])).toBe(200)
    expect(at([stepWith(1, 0, { created: 0, completed: 600_000 })])).toBe(1)
  })

  test("is absent for a step without output tokens, missing times or a non-positive duration", () => {
    expect(at([stepWith(0, 0, { created: 0, completed: 1000 })])).toBeUndefined()
    expect(at([stepWith(100, 0, { created: 0 })])).toBeUndefined()
    expect(at([stepWith(100, 0, { completed: 1000 })])).toBeUndefined()
    expect(at([stepWith(100, 0, { created: 1000, completed: 1000 })])).toBeUndefined()
    expect(at([stepWith(100, 0, { created: 2000, completed: 1000 })])).toBeUndefined()
    expect(at([])).toBeUndefined()
  })

  test("keeps showing the last finished step's rate while the next step streams or has no tokens yet", () => {
    const finished = stepWith(900, 100, { created: 0, firstToken: 1000, completed: 2000 })
    const streaming: Metered = { id: "b", type: "assistant", model, time: { created: 3000 } }
    expect(at([finished])).toBe(1000)
    expect(at([finished, streaming])).toBe(1000)
    expect(at([streaming])).toBeUndefined()
  })
})

describe("effectiveWindow", () => {
  test("a 1M model under a 400k compaction window reads 207k as 52%, not 21%", () => {
    const window = effectiveWindow({ context: 1_000_000 }, 400_000)
    expect(window).toBe(400_000)
    const usage = contextUsage([{ ...step("a", 0), tokens: { input: 207_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }], () => window)
    expect(usage).toEqual({ tokens: 207_000, percent: 52 })
  })

  test("a window under the cap keeps its own: a 200k worker reads against 200k", () => {
    expect(effectiveWindow({ context: 200_000 }, 400_000)).toBe(200_000)
  })

  test("with no compaction window, or a malformed one, the model's window", () => {
    for (const cap of [undefined, 0, -5, 1.5, "400000", null]) expect(effectiveWindow({ context: 1_000_000 }, cap)).toBe(1_000_000)
  })

  test("the model's window is its input limit within its context, either alone when the other is unknown", () => {
    expect(effectiveWindow({ context: 400_000, input: 272_000 }, undefined)).toBe(272_000)
    expect(effectiveWindow({ context: 0, input: 272_000 }, undefined)).toBe(272_000)
    expect(effectiveWindow({ context: 400_000, input: 272_000 }, 200_000)).toBe(200_000)
  })

  test("an unknown model takes the cap, and nothing is known with neither", () => {
    expect(effectiveWindow(undefined, 400_000)).toBe(400_000)
    expect(effectiveWindow({ context: 0 }, 400_000)).toBe(400_000)
    expect(effectiveWindow(undefined, undefined)).toBeUndefined()
  })
})

describe("partOf", () => {
  const message: AssistantMessage = {
    id: "msg_1",
    type: "assistant",
    time: { created: 1 },
    content: [
      { type: "reasoning", text: "Weighing" },
      { type: "text", text: "First" },
      { type: "tool", id: "call_1", name: "shell", state: { status: "pending", input: {} }, time: { created: 1 } } as never,
      { type: "text", text: "Second" },
    ],
  }

  test("finds a tool call by its id, text and thoughts by ordinal", () => {
    expect(partOf(message, "call_1")).toMatchObject({ type: "tool", id: "call_1" })
    expect(partOf(message, "text:1")).toEqual({ type: "text", text: "Second" })
    expect(partOf(message, "reasoning:0")).toEqual({ type: "reasoning", text: "Weighing" })
  })

  test("finds nothing outside an assistant step or past its parts", () => {
    expect(partOf(message, "text:2")).toBeUndefined()
    expect(partOf(message, "nope")).toBeUndefined()
    expect(partOf(undefined, "text:0")).toBeUndefined()
    expect(partOf({ id: "u", type: "user", time: { created: 1 }, text: "hi" }, "text:0")).toBeUndefined()
  })
})
