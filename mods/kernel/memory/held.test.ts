// A session's held front over a store in memory: what a later request offers in place of the current texts, what it is
// told and where, and when the entry goes.
import { describe } from "bun:test"
import { Array as Arr, Effect, Fiber, Option } from "effect"
import { TestClock } from "effect/testing"
import { expect, it } from "effect-bun-test"
import { description } from "../description.ts"
import type { Json } from "../frame.ts"
import * as Frozen from "../frozen.ts"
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

/** The front an install's texts make: the agent's prompt, the host's own part and one tool. */
const front = (words: string, over: Partial<Held.Front> = {}): Held.Front => ({
  agent: "build",
  model: "sim/one",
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

  it.effect("is dropped by a compaction, a breaking mark, and another agent or model", () =>
    Effect.gen(function* () {
      const { store } = memoryStore()
      const held = Held.make(store, 1)
      const fresh = { system: front("new").system, tools: front("new").tools, notices: [] }
      const old = held.offer("ses_1", front("old"), [user("a")])
      yield* old
      yield* held.forget("ses_1")
      expect(yield* held.offer("ses_1", front("new"), [user("a")])).toEqual(fresh)
      yield* held.forget("ses_1")
      yield* old
      expect(yield* Held.make(store, 2).offer("ses_1", front("new"), [user("a")])).toEqual(fresh)
      yield* Effect.forEach([{ agent: "plan" }, { model: "sim/two" }], (other) =>
        Effect.gen(function* () {
          yield* held.forget("ses_1")
          yield* old
          expect(yield* held.offer("ses_1", front("new", other), [user("a")])).toEqual(fresh)
        }))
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
      yield* held.aside("ses_1", front("new", { model: "sim/two" }), [user("summarize")])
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
      yield* TestClock.adjust(Held.KEEP_MS - 1)
      yield* held.offer("ses_1", front("old"), [user("a")])
      yield* TestClock.adjust(1)
      const swept = yield* Effect.forkChild(held.sweep)
      yield* TestClock.adjust("1 second")
      yield* Fiber.join(swept)
      expect([...entries.keys()]).toEqual([`${Held.HELD_PREFIX}ses_1`])
    }),
  )
})

describe("the kernel's frozen description", () => {
  const read: Reached = { name: "read", description: "Read a file.", input: {} }
  const edit: Reached = { name: "edit", description: "Edit a file.", input: {} }

  it.effect("takes the current words at once under another breaking mark, and for an agent of another kind", () =>
    Effect.gen(function* () {
      const { store } = memoryStore()
      const marked = (mark: { readonly kind: string; readonly breaking: number }, stamp: string) => Frozen.make((tools) => description({ timeoutMs: 1_000, viewChars: 8_000 }, tools), stamp, store, mark)
      const old = yield* marked({ kind: "root", breaking: 1 }, "words-1")
      yield* old.offer("ses_1", old.describe([read]))
      const broken = yield* marked({ kind: "root", breaking: 2 }, "words-2")
      const next = broken.describe([read, edit])
      expect(yield* broken.offer("ses_1", next)).toEqual({ notices: [], description: next })
      const role = yield* marked({ kind: "role", breaking: 2 }, "words-3")
      const short = role.describe([read])
      expect(yield* role.offer("ses_1", short)).toEqual({ notices: [], description: short })
    }),
  )
})
