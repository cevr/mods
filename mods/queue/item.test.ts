import { describe, expect, test } from "bun:test"
import { Array as Arr, Option, Result, Schema } from "effect"
import { askOf, InvalidItem, Item, linksOf, NEEDS_ASK, OWNERS, STATES, WAITING_ON, waitOf } from "./item.ts"

describe("an item's links", () => {
  test("are tidied as written: one line each, no blanks, no repeats, never the item itself", () => {
    expect(linksOf("panes", { after: ["pool", " pool ", "panes", ""], on: { accepted: " land\n + install", changes: "fix-r2", failed: " " } }, Option.none())).toEqual(
      Result.succeed({ after: ["pool"], on: { accepted: "land + install", changes: "fix-r2" } }),
    )
  })

  test("keep their value when a patch leaves them out, and clear when written empty", () => {
    const had = Option.some({ after: ["pool"], on: { accepted: "land" } })
    expect(linksOf("panes", {}, had)).toEqual(Result.succeed({ after: ["pool"], on: { accepted: "land" } }))
    expect(linksOf("panes", { after: [] }, had)).toEqual(Result.succeed({ on: { accepted: "land" } }))
    expect(linksOf("panes", { on: {} }, had)).toEqual(Result.succeed({ after: ["pool"] }))
    expect(linksOf("panes", {}, Option.none())).toEqual(Result.succeed({}))
  })

  test("an outcome is a few words, not an essay", () => {
    expect(linksOf("panes", { on: { accepted: "x".repeat(81) } }, Option.none())).toEqual(
      Result.fail(new InvalidItem({ id: "panes", reason: 'on "accepted": keep an outcome to 24 characters and what follows to 80' })),
    )
  })
})

/** A seeded generator: the same items on every run. */
const seeded = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state / 4_294_967_296
  }
}

const pick = <A>(next: () => number, from: ReadonlyArray<A>): A => Option.getOrThrow(Arr.get(from, Math.floor(next() * from.length)))
/** `key` with one of `from`, or left out: half the time each. */
const maybe = <K extends string, A>(next: () => number, key: K, from: ReadonlyArray<A>): Partial<Record<K, A>> =>
  Object.fromEntries([[key, pick(next, from)]].filter(() => next() < 0.5))

/** An item as a write would store it: any state, any mix of the fields that say what it waits on. */
const generated = (next: () => number): Item => ({
  id: "item",
  text: "Units 2-7",
  state: pick(next, STATES),
  owner: pick(next, OWNERS),
  ...maybe(next, "who", ["Andrew"]),
  ...maybe(next, "ask", ["q3", "ses_root:q3"]),
  ...maybe(next, "after", [["pool"], ["pool", "land"]]),
  ...maybe(next, "session", ["ses_child"]),
  ...maybe(next, "at", ["2026-12-05T10:00:00.000Z"]),
  ...maybe(next, "detail", ["waits on your word", "owner"]),
})

describe("what an item waits on", () => {
  test("for any item written, an accepted needs-you item names an ask, and an accepted waiting item names what it waits on", () => {
    const kept = Arr.range(1, 2_000).flatMap((seed) => Result.match(waitOf(generated(seeded(seed))), { onFailure: Arr.empty, onSuccess: Arr.of }))
    for (const item of kept) {
      if (item.state === "needs-you") expect(item.ask).toBeString()
      if (item.state === "waiting") expect(["ask", "after", "session", "at"].some((key) => key in item)).toBe(true)
    }
    // The generator reaches both states accepted, so the law is not empty; any other state is accepted as it is.
    expect(STATES.map((state) => kept.some((item) => item.state === state))).toEqual(STATES.map(() => true))
  })

  test("a needs-you item with no ask, or a waiting item that names nothing, is refused saying what to do", () => {
    const go = { id: "go", text: "Units 2-7", owner: "mine", detail: "waits on your word" } as const
    expect(waitOf({ ...go, state: "needs-you" })).toEqual(Result.fail(new InvalidItem({ id: "go", reason: NEEDS_ASK })))
    expect(waitOf({ ...go, state: "waiting" })).toEqual(Result.fail(new InvalidItem({ id: "go", reason: WAITING_ON })))
    expect([NEEDS_ASK, WAITING_ON].map((reason) => reason.includes("ask_user_async"))).toEqual([true, true])
  })

  test("an ask is as written, else as it was; '' clears it", () => {
    const had = Option.some<Item>({ id: "go", text: "Units 2-7", state: "needs-you", owner: "mine", ask: "q3" })
    expect([askOf({}, had), askOf({ ask: " q4 " }, had), askOf({ ask: "" }, had), askOf({}, Option.none())]).toEqual([Option.some("q3"), Option.some("q4"), Option.none(), Option.none()])
  })

  test("an item stored before asks were asked for still loads", () => {
    const stored = Schema.decodeUnknownSync(Item)({ id: "go", text: "Units 2-7", state: "needs-you", owner: "mine", detail: "waits on your word" })
    expect([stored.state, "ask" in stored]).toEqual(["needs-you", false])
  })
})
