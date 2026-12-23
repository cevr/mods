// A session's held front over a store in memory: what a later request offers in place of the current texts, what it is
// told and where, and when the entry goes.
import { describe } from "bun:test"
import { Array as Arr, Effect, Fiber, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { expect, it } from "effect-bun-test"
import { description } from "../description.ts"
import type { Json } from "../frame.ts"
import * as Frozen from "../frozen.ts"
import { KEEP_MS, type Mark, markOf, TOUCH_MS } from "../front.ts"
import * as Held from "../held.ts"
import type { Reached } from "../tools.ts"

type Sent = Frozen.Sent
const withNotices = Frozen.withNotices

const user = (text: string): Sent => ({ role: "user", content: [{ type: "text", text }] })
const reply = (text: string): Sent => ({ role: "assistant", content: [{ type: "text", text }] })
const result = (text: string): Sent => ({ role: "tool", content: [{ type: "tool-result", output: text }] })

const memoryStore = () => {
  const entries = new Map<string, Json>()
  const store: Held.Store = {
    get: (key) => Effect.sync(() => entries.get(key)),
    set: (key, value) => Effect.sync(() => void entries.set(key, value)),
    remove: (key) => Effect.sync(() => void entries.delete(key)),
    scan: ({ prefix, after = "", limit = 100 }) =>
      Effect.sync(() => {
        const keys = [...entries.keys()].filter((key) => key.startsWith(prefix) && key > after).sort()
        const page = keys.slice(0, limit)
        return {
          entries: page.map((key) => ({ key, value: entries.get(key) })),
          ...Option.match(Option.filter(Arr.last(page), () => keys.length > limit), { onNone: () => ({}), onSome: (next) => ({ next }) }),
        }
      }),
  }
  return { entries, store }
}

const MARK: Mark = { breaking: 1, agent: "build", model: "sim/one", hosts: 1, seen: 0 }

/** The front an install's texts make: the agent's prompt, the host's own part and one tool. */
const front = (words: string, over: Partial<Held.Front> = {}): Held.Front => ({
  mark: MARK,
  system: [{ host: false, text: `Be kind.\nRule: ${words}.` }, { host: true, text: "instructions" }],
  tools: [{ name: "save", description: `Saves ${words}.`, input: `{"type":"object","title":"${words}"}` }],
  ...over,
})

describe("a session's held front", () => {
  it.effect("stays over a change, which is told once; a tool that joins comes after the held ones", () =>
    Effect.gen(function* () {
      const { store } = memoryStore()
      const held = Held.make(store)
      yield* held.offer("ses_1", front("old"), [user("a")])
      const joined = { name: "added", description: "New.", input: "{}" }
      const now = front("new", { tools: [joined, ...front("new").tools] })
      const messages = [user("a"), reply("b"), user("c")]
      const offer = yield* Held.make(store).offer("ses_1", now, messages)
      expect(offer.system).toEqual([{ host: false, text: "Be kind.\nRule: old." }, { host: true, text: "instructions" }])
      expect(offer.tools).toEqual([...front("old").tools, joined])
      expect(offer.notices).toHaveLength(1)
      const text = offer.notices.map((each) => each.text).join("")
      expect(text).toContain("## System prompt\nNew or changed lines:\nRule: new.\nLines that no longer hold:\nRule: old.")
      expect(text).toContain("Saves new.")
      expect(text).toContain('"title":"new"')
      expect(text).not.toContain("Be kind.")
      expect(yield* held.offer("ses_1", now, messages)).toEqual(offer)
    }),
  )

  it.effect("told in the middle of a turn, the notice goes after the newest result, and every later request keeps it there", () =>
    Effect.gen(function* () {
      const held = Held.make(memoryStore().store)
      const sent = [user("a"), reply("call"), result("one")]
      const request = (messages: ReadonlyArray<Sent>) =>
        Effect.map(held.offer("ses_1", front("new"), messages), (offer) => withNotices(messages, offer.notices, (text) => user(`NOTICE ${text}`)))
      yield* held.offer("ses_1", front("old"), sent)
      const next = [...sent, reply("call again"), result("two")]
      const told = yield* request(next)
      expect(told.slice(0, 5)).toEqual(next)
      expect(told).toHaveLength(6)
      const later = yield* request([...next, reply("done"), user("b")])
      expect(later.slice(0, 6)).toEqual(told)
      expect(later).toHaveLength(8)
    }),
  )

  it.effect("back at its held text, the session is told the change no longer holds", () =>
    Effect.gen(function* () {
      const held = Held.make(memoryStore().store)
      yield* held.offer("ses_1", front("old"), [user("a")])
      yield* held.offer("ses_1", front("new"), [user("a"), reply("b"), user("c")])
      const offer = yield* held.offer("ses_1", front("old"), [user("a"), reply("b"), user("c"), reply("d"), user("e")])
      expect(offer.notices).toHaveLength(2)
      expect(offer.notices.slice(1).map((each) => each.text).join("")).toContain("As it stands at the front again")
    }),
  )

  it.effect("is dropped by a compaction", () =>
    Effect.gen(function* () {
      const { store } = memoryStore()
      const held = Held.make(store)
      const fresh = { system: front("new").system, tools: front("new").tools, notices: [] }
      const old = held.offer("ses_1", front("old"), [user("a")])
      yield* old
      yield* held.forget("ses_1")
      expect(yield* held.offer("ses_1", front("new"), [user("a")])).toEqual(fresh)
    }),
  )

  it.effect("a request beside the conversation carries the held front, and holds, tells and stores nothing", () =>
    Effect.gen(function* () {
      const { store, entries } = memoryStore()
      const held = Held.make(store)
      yield* held.aside("ses_1", front("old"), [user("a")])
      expect(entries.size).toBe(0)
      yield* held.offer("ses_1", front("old"), [user("a")])
      const before = entries.get(`${Held.HELD_PREFIX}ses_1`)
      const offer = yield* held.aside("ses_1", front("new"), [user("a"), reply("b"), user("summarize")])
      expect(offer.tools).toEqual(front("old").tools)
      expect(offer.notices).toEqual([])
      yield* held.aside("ses_1", front("new", { mark: { ...MARK, model: "sim/two" } }), [user("summarize")])
      expect(entries.get(`${Held.HELD_PREFIX}ses_1`)).toEqual(before)
    }),
  )

  it.effect("the input the host writes for one request passes as it is, untold", () =>
    Effect.gen(function* () {
      const held = Held.make(memoryStore().store)
      const output = (input: string) => front("old", { tools: [{ name: "structured_output", description: "Records.", input }] })
      yield* held.offer("ses_1", output('{"title":"one"}'), [user("a")])
      const offer = yield* held.offer("ses_1", output('{"title":"two"}'), [user("a"), reply("b"), user("c")])
      expect(offer.tools.map((tool) => tool.input)).toEqual(['{"title":"two"}'])
      expect(offer.notices).toEqual([])
    }),
  )

  it.effect("the sweep removes the entries of sessions idle past the keep, over every page, and leaves the rest", () =>
    Effect.gen(function* () {
      const { store, entries } = memoryStore()
      const held = Held.make(store)
      yield* Effect.forEach(Arr.range(1, Held.SWEEP_PAGE * 2), (index) => held.offer(`ses_${index}`, front("old"), [user("a")]))
      yield* TestClock.adjust(KEEP_MS - 1)
      yield* held.offer("ses_1", front("old", { mark: { ...MARK, seen: KEEP_MS - 1 } }), [user("a")])
      yield* TestClock.adjust(1)
      const swept = yield* Effect.forkChild(held.sweep)
      yield* TestClock.adjust("1 second")
      yield* Fiber.join(swept)
      expect([...entries.keys()]).toEqual([`${Held.HELD_PREFIX}ses_1`])
    }),
  )
})

describe("the one rule for the held front and the kernel's frozen description (front.ts)", () => {
  const read: Reached = { name: "read", description: "Read a file.", input: {} }
  const edit: Reached = { name: "edit", description: "Edit a file.", input: {} }

  /** Both holders over one store, first asked under `MARK`; whether each still holds its old text at a later request. */
  const both = Effect.gen(function* () {
    const { store, entries } = memoryStore()
    const held = Held.make(store)
    const kernel = (stamp: string) => Frozen.make((tools) => description({ timeoutMs: 1_000, viewChars: 8_000 }, tools), stamp, store)
    const [was, now] = [yield* kernel("words-1"), yield* kernel("words-2")]
    const [old, next] = [was.describe([read]), now.describe([read, edit])]
    yield* was.offer("ses_1", old, MARK, [], [user("a")])
    yield* held.offer("ses_1", front("old"), [user("a")])
    const messages = [user("a"), reply("b"), user("c")]
    const holding = (mark: Mark) =>
      Effect.gen(function* () {
        const mine = yield* now.offer("ses_1", next, mark, [], messages)
        const its = yield* held.offer("ses_1", front("new", { mark }), messages)
        // What takes the current texts is told of no change.
        expect(mine.notices.length > 0).toBe(mine.description === old)
        expect(its.notices.length > 0).toBe(mine.description === old)
        expect([old, next]).toContain(mine.description)
        return { kernel: mine.description === old, held: its.tools.some((tool) => tool.description === "Saves old.") }
      })
    return { now, next, held, holding, entries }
  })
  const HELD = { kernel: true, held: true }
  const DROPPED = { kernel: false, held: false }

  it.effect("another agent, model, breaking mark or host part, and a day without a request, drop both in the same request", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [Partial<Mark>, typeof HELD]> = [
        [{}, HELD],
        [{ seen: KEEP_MS - 1 }, HELD],
        [{ agent: "general" }, DROPPED],
        [{ model: "sim/two" }, DROPPED],
        [{ breaking: 2 }, DROPPED],
        [{ hosts: 2 }, DROPPED],
        [{ seen: KEEP_MS }, DROPPED],
      ]
      yield* Effect.forEach(cases, ([over, expected]) =>
        Effect.gen(function* () {
          const { holding } = yield* both
          expect(yield* holding({ ...MARK, ...over })).toEqual(expected)
        }))
    }),
  )

  it.effect("a save between touches moves neither mark, so both go a day after the same request", () =>
    Effect.gen(function* () {
      const { holding, entries } = yield* both
      yield* holding({ ...MARK, seen: TOUCH_MS - 1 })
      const Marked = Schema.Struct({ mark: Schema.Struct({ seen: Schema.Number }) })
      const seen = yield* Effect.forEach([...entries.values()], (entry) => Schema.decodeUnknownEffect(Marked)(entry))
      expect(seen.map((entry) => entry.mark.seen)).toEqual([0, 0])
      expect(yield* holding({ ...MARK, seen: KEEP_MS })).toEqual(DROPPED)
    }),
  )

  it.effect("an agent without the kernel drops the description too, and a request beside the conversation drops neither", () =>
    Effect.gen(function* () {
      const { now, next, held, holding } = yield* both
      const elsewhere = { ...MARK, agent: "explore", model: "sim/two" }
      const summary = yield* now.aside("ses_1", next, elsewhere, [], [user("summarize")])
      expect(summary).toEqual({ description: next, notices: [], direct: [] })
      yield* held.aside("ses_1", front("new", { mark: elsewhere }), [user("summarize")])
      expect(yield* holding(MARK)).toEqual(HELD)
      yield* now.without("ses_1", elsewhere)
      yield* held.offer("ses_1", front("bare", { mark: elsewhere, tools: [] }), [user("d")])
      expect(yield* now.offer("ses_1", next, MARK)).toEqual({ description: next, notices: [] })
    }),
  )

  it.effect("both plugins read one time from a request event, however late the second asks", () =>
    Effect.gen(function* () {
      const event = { agent: "build", model: { providerID: "sim", id: "one" }, system: [{ metadata: { experimental: { instructions: [] } } }, {}] }
      const first = yield* markOf(event, 1)
      yield* TestClock.adjust(5)
      expect(yield* markOf(event, 1)).toEqual(first)
      expect(first).toEqual(MARK)
    }),
  )
})
