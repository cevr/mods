// Each session's kernel description, frozen at its first request: the bytes a
// later request offers, the change it tells once, a subagent's own entry, and
// the entry kept over a restart and dropped with its session.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { description } from "./description.ts"
import type { Json } from "./frame.ts"
import type { Mark } from "./front.ts"
import * as Frozen from "./frozen.ts"
import type { Reached } from "./tools.ts"

const limits = { timeoutMs: 30_000, viewChars: 8_000 }
const read: Reached = { name: "read", description: "Read a file. More words.", input: { type: "object", properties: { path: { type: "string" } } } }
const edit: Reached = { name: "edit", description: "Edit a file.", input: {} }
const browse: Reached = { name: "browse_snapshot", description: "Snapshot the page. It lists elements.", input: {} }
const kernel: Reached = { name: "kernel", description: "itself", input: {} }

const memoryStore = (entries = new Map<string, Json>()): Frozen.Store & { readonly entries: Map<string, Json> } => ({
  entries,
  get: (key) => Effect.sync(() => entries.get(key)),
  set: (key, value) => Effect.sync(() => void entries.set(key, value)),
  remove: (key) => Effect.sync(() => void entries.delete(key)),
})

/** The front every request here is made for (front.ts), under a breaking mark. */
const markOf = (breaking: number): Mark => ({ breaking, agent: "build", model: "sim/one", hosts: 1, seen: 0 })
const catalogs = (store: Frozen.Store, stamp = "words-1", breaking = 0) => {
  const made = Effect.runSync(Frozen.make((tools) => description(limits, tools), stamp, store))
  return {
    ...made,
    offer: (session: string, live: string, offered?: ReadonlyArray<string>, messages?: ReadonlyArray<Frozen.Sent>) => made.offer(session, live, markOf(breaking), offered, messages),
  }
}
const run = <A>(effect: Effect.Effect<A>) => Effect.runPromise(effect)

describe("a session's description", () => {
  test("stays the bytes of its first request when a tool joins, and the join is told once", async () => {
    const frozen = catalogs(memoryStore())
    const first = frozen.describe([kernel, read, edit])
    expect(await run(frozen.offer("ses_1", first))).toEqual({ notices: [], description: first })
    const joined = frozen.describe([kernel, read, edit, browse])
    expect(joined).not.toBe(first)
    expect(await run(frozen.offer("ses_1", joined))).toEqual({
      notices: [],
      description: first,
      change: { added: [{ name: "browse_snapshot", summary: "Snapshot the page." }], removed: [] },
    })
    expect(await run(frozen.offer("ses_1", joined))).toEqual({ notices: [], description: first })
  })

  test("tells a tool that leaves, and one that comes back, each once", async () => {
    const frozen = catalogs(memoryStore())
    const first = frozen.describe([read, edit, browse])
    await run(frozen.offer("ses_1", first))
    const left = frozen.describe([read, edit])
    expect(await run(frozen.offer("ses_1", left))).toEqual({ notices: [], description: first, change: { added: [], removed: ["browse_snapshot"] } })
    expect(await run(frozen.offer("ses_1", left))).toEqual({ notices: [], description: first })
    const back = frozen.describe([read, edit, browse])
    expect((await run(frozen.offer("ses_1", back))).change?.added.map((tool) => tool.name)).toEqual(["browse_snapshot"])
  })

  test("is a subagent's own: a session that starts after the join freezes the tools it starts with", async () => {
    const frozen = catalogs(memoryStore())
    const first = frozen.describe([read])
    await run(frozen.offer("ses_parent", first))
    const joined = frozen.describe([read, browse])
    expect(await run(frozen.offer("ses_child", joined))).toEqual({ notices: [], description: joined })
    expect((await run(frozen.offer("ses_parent", joined))).description).toBe(first)
  })

  test("holds over a restart from its stored entry, and goes with its session", async () => {
    const store = memoryStore()
    const before = catalogs(store)
    const first = before.describe([read])
    await run(before.offer("ses_1", first))
    const after = catalogs(store)
    const joined = after.describe([read, edit])
    expect(await run(after.offer("ses_1", joined))).toEqual({ notices: [], description: first, change: { added: [{ name: "edit", summary: "Edit a file." }], removed: [] } })
    await run(after.forget("ses_1"))
    expect(store.entries.size).toBe(0)
    expect(await run(after.offer("ses_1", joined))).toEqual({ notices: [], description: joined })
  })

  test("keeps its description when the kernel's words change, told once with the tools that joined; a text it did not write changes nothing", async () => {
    const store = memoryStore()
    const old = catalogs(store, "limit 1\nsame")
    const first = old.describe([read])
    await run(old.offer("ses_1", first))
    const renewed = catalogs(store, "limit 2\nsame")
    const next = renewed.describe([read, edit])
    expect(await run(renewed.offer("ses_1", next))).toEqual({
      notices: [],
      description: first,
      change: { added: [{ name: "edit", summary: "Edit a file." }], removed: [], words: ["New or changed lines:", "limit 2", "Lines that no longer hold:", "limit 1"] },
    })
    expect(await run(renewed.offer("ses_1", next))).toEqual({ notices: [], description: first })
    expect(await run(renewed.offer("ses_1", "a text no describe wrote"))).toEqual({ notices: [], description: first })
  })

  test("keeps the direct tools its first request carried; a breaking mark refreezes them once, and an older entry kept none", async () => {
    const store = memoryStore()
    const frozen = catalogs(store)
    const first = frozen.describe([read])
    expect(await run(frozen.offer("ses_1", first, ["memory_save"]))).toEqual({ notices: [], description: first, direct: ["memory_save"] })
    // One that joins is not kept; one that leaves is not there to keep, and back when it returns.
    expect((await run(frozen.offer("ses_1", first, ["memory_save", "memory_forget"]))).direct).toEqual(["memory_save"])
    expect((await run(frozen.offer("ses_1", first, []))).direct).toEqual([])
    expect((await run(frozen.offer("ses_1", first, ["memory_forget", "memory_save"]))).direct).toEqual(["memory_save"])
    expect(store.entries.get(`${Frozen.FROZEN_PREFIX}ses_1`)).toMatchObject({ direct: ["memory_save"] })
    // A text no describe wrote keeps the frozen set too.
    expect((await run(frozen.offer("ses_1", "a text no describe wrote", ["memory_save", "memory_forget"]))).direct).toEqual(["memory_save"])
    // An entry from before marks is frozen again at its session's next request, its direct tools with it.
    store.entries.set(`${Frozen.FROZEN_PREFIX}ses_old`, { stamp: "words-1", description: first, names: ["read"] })
    expect((await run(frozen.offer("ses_old", first, ["memory_save"]))).direct).toEqual(["memory_save"])
    // A breaking mark freezes the session again, its direct tools with it.
    const renewed = catalogs(store, "words-2", 1)
    const next = renewed.describe([read])
    expect((await run(renewed.offer("ses_old", next, ["memory_forget"]))).direct).toEqual(["memory_forget"])
  })

  test("an entry from before marks takes the kernel's new words at its session's next request, once and with no notice", () => {
    const store = memoryStore()
    const old = catalogs(store, "limit 1\nsame")
    const first = old.describe([read])
    store.entries.set(`${Frozen.FROZEN_PREFIX}ses_base`, { stamp: "limit 1\nsame", description: first, names: ["read"], direct: [] })
    const renewed = catalogs(store, "limit 2\nsame")
    const next = renewed.describe([read, edit])
    return run(
      Effect.gen(function* () {
        expect(yield* renewed.offer("ses_base", next)).toEqual({ notices: [], description: next })
        expect(yield* renewed.offer("ses_base", next)).toEqual({ notices: [], description: next })
        expect(store.entries.get(`${Frozen.FROZEN_PREFIX}ses_base`)).toMatchObject({ mark: { breaking: 0 } })
      }),
    )
  })

  test("reads an entry it cannot decode as none", async () => {
    const store = memoryStore(new Map([[`${Frozen.FROZEN_PREFIX}ses_1`, { stamp: 1 }]]))
    const frozen = catalogs(store)
    const first = frozen.describe([read])
    expect(await run(frozen.offer("ses_1", first))).toEqual({ notices: [], description: first })
  })
})

describe("the notice", () => {
  test("names each new tool with its first sentence and how to read its docs, and each gone one", () => {
    const text = Frozen.notice({ added: [{ name: "browse_snapshot", summary: "Snapshot the page." }, { name: "mcp-x", summary: "X." }], removed: ["webfetch"] })
    expect(text).toContain("The list in the kernel's description stays as it was")
    expect(text).toContain("read `tools.docs(name)` before the first call")
    expect(text).toContain("- tools.browse_snapshot: Snapshot the page.")
    expect(text).toContain('- tools["mcp-x"]: X.')
    expect(text).toContain("Gone (a call now throws):\n- tools.webfetch")
  })
})

describe("a tools-changed notice", () => {
  const user = (text: string): Frozen.Sent => ({ role: "user", content: [{ type: "text", text }] })
  const reply = (text: string): Frozen.Sent => ({ role: "assistant", content: [{ type: "text", text }] })
  const asSent = (text: string): Frozen.Sent => ({ role: "user", content: [{ type: "text", text: `NOTICE ${text}` }] })
  /** The request `frozen` sends for `messages`: its own messages with the notices placed, as the kernel's hook does. */
  const request = (frozen: ReturnType<typeof catalogs>, live: string, messages: ReadonlyArray<Frozen.Sent>) =>
    Effect.map(frozen.offer("ses_1", live, [], messages), (offer) => Frozen.withNotices(messages, offer.notices, asSent))
  const Content = Schema.Struct({ content: Schema.Tuple([Schema.Struct({ text: Schema.String })]) })
  const textOf = (message: Option.Option<Frozen.Sent>) => Option.match(Option.flatMap(message, Schema.decodeUnknownOption(Content)), { onNone: () => "", onSome: (decoded) => decoded.content[0].text })
  const notices = (sent: ReadonlyArray<Frozen.Sent>) => sent.flatMap((message, index) => Arr.filter([index], () => textOf(Option.some(message)).startsWith("NOTICE")))

  test("first comes just before the newest user message, stays byte for byte at that place in every later request, also after a restart, and is never last", () =>
    run(Effect.gen(function* () {
      const store = memoryStore()
      const frozen = catalogs(store)
      const one = [user("hello"), reply("hi")]
      expect(yield* request(frozen, frozen.describe([read]), [...one, user("first")])).toHaveLength(3)
      const joined = frozen.describe([read, edit])
      const two = [...one, user("first"), reply("done"), user("second")]
      const told = yield* request(frozen, joined, two)
      expect(notices(told)).toEqual([4])
      expect(textOf(Arr.get(told, 4))).toContain("- tools.edit: Edit a file.")
      expect(told[5]).toEqual(user("second"))
      // A step after a tool result, then a restart (a new kernel over the same store), then the next prompt.
      const three = [...two, reply("calling"), { role: "tool", content: [{ type: "tool-result", output: "ok" }] }]
      expect((yield* request(frozen, joined, three)).slice(0, 6)).toEqual(told)
      const restarted = catalogs(store)
      const later = yield* request(restarted, restarted.describe([read, edit]), [...three, reply("ok"), user("third")])
      expect(later.slice(0, 6)).toEqual(told)
      expect(later.at(-1)).toEqual(user("third"))
      expect(notices(later)).toEqual([4])
    })),
  )

  test("a tool that leaves is told the same way, after the first notice and in its order", () =>
    run(Effect.gen(function* () {
      const frozen = catalogs(memoryStore())
      yield* request(frozen, frozen.describe([read, browse]), [user("a")])
      yield* request(frozen, frozen.describe([read, browse, edit]), [user("a"), reply("b"), user("c")])
      const sent = yield* request(frozen, frozen.describe([read, edit]), [user("a"), reply("b"), user("c"), reply("d"), user("e")])
      expect(notices(sent)).toEqual([2, 5])
      expect(textOf(Arr.get(sent, 5))).toContain("Gone (a call now throws):\n- tools.browse_snapshot")
      expect(sent.at(-1)).toEqual(user("e"))
    })),
  )

  test("after a compaction rewrote the history, sits before the newest user message again, so the tools are still stated", () =>
    run(Effect.gen(function* () {
      const frozen = catalogs(memoryStore())
      yield* request(frozen, frozen.describe([read]), [user("a")])
      const joined = frozen.describe([read, edit])
      yield* request(frozen, joined, [user("a"), reply("b"), user("c")])
      const compacted = yield* request(frozen, joined, [user("summary of a, b, c"), reply("ok"), user("continue")])
      expect(notices(compacted)).toEqual([2])
      expect(textOf(Arr.get(compacted, 2))).toContain("- tools.edit: Edit a file.")
      expect(compacted.at(-1)).toEqual(user("continue"))
    })),
  )
})
