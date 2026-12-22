import { describe, expect, test } from "bun:test"
import { Array as Arr, Option, Result, Schema } from "effect"
import { askOf, InvalidItem, Item, linksOf, NEEDS_ASK, OWNERS, STATES, WAITING_ON, waitOf, watchedOf } from "./item.ts"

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

describe("the wake and the commits an item names", () => {
  test("are tidied as written: the id alone, each commit in lower case and once", () => {
    expect(watchedOf("ci", { wake: " w0ab12c ", commits: ["C0FFEE1", " c0ffee1", "", "1234567"] }, Option.none())).toEqual(Result.succeed({ wake: "w0ab12c", commits: ["c0ffee1", "1234567"] }))
  })

  test("keep their value when a patch leaves them out, and clear when written empty", () => {
    const had = Option.some({ wake: "w0ab12c", commits: ["c0ffee1"] })
    expect(watchedOf("ci", {}, had)).toEqual(Result.succeed({ wake: "w0ab12c", commits: ["c0ffee1"] }))
    expect(watchedOf("ci", { wake: "" }, had)).toEqual(Result.succeed({ commits: ["c0ffee1"] }))
    expect(watchedOf("ci", { commits: [] }, had)).toEqual(Result.succeed({ wake: "w0ab12c" }))
    expect(watchedOf("ci", {}, Option.none())).toEqual(Result.succeed({}))
  })

  test("words where an id or a hash belongs are refused, so a link that could never match is not stored", () => {
    const refused = (reason: string) => Result.fail(new InvalidItem({ id: "ci", reason }))
    expect(watchedOf("ci", { wake: "monitor w0ab12c" }, Option.none())).toEqual(refused("wake is one alarm or monitor id, e.g. 'w0ab12c', not \"monitor w0ab12c\""))
    for (const commit of ["main", "c0ffee", "c0ffee1 on main", "a".repeat(41)])
      expect(watchedOf("ci", { commits: [commit] }, Option.none())).toEqual(refused(`commits holds commit hashes (7 to 40 hex digits), not "${commit}"`))
    expect(watchedOf("ci", { commits: Arr.makeBy(9, (index) => `c0ffee${index}`) }, Option.none())).toEqual(refused("commits names at most 8 commits"))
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
  ...maybe(next, "wake", ["w0ab12c"]),
  ...maybe(next, "commits", [["c0ffee1"]]),
  ...maybe(next, "detail", ["waits on your word", "owner"]),
})

describe("what an item waits on", () => {
  test("for any item written, an accepted needs-you item names an ask, and an accepted waiting item names what it waits on", () => {
    const kept = Arr.range(1, 2_000).flatMap((seed) => Result.match(waitOf(generated(seeded(seed))), { onFailure: Arr.empty, onSuccess: Arr.of }))
    for (const item of kept) {
      if (item.state === "needs-you") expect(item.ask).toBeString()
      if (item.state === "waiting") expect(["ask", "after", "session", "at", "wake", "commits"].some((key) => key in item)).toBe(true)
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

  test("a waiting item that names only its wake, or only a commit, says what it waits on", () => {
    const ci: Item = { id: "ci", text: "CI", state: "waiting", owner: "mine" }
    for (const item of [{ ...ci, wake: "w0ab12c" }, { ...ci, commits: ["c0ffee1"] }]) expect(waitOf(item)).toEqual(Result.succeed(item))
  })

  test("an ask is as written, else as it was; '' clears it", () => {
    const had = Option.some<Item>({ id: "go", text: "Units 2-7", state: "needs-you", owner: "mine", ask: "q3" })
    expect([askOf({}, had), askOf({ ask: " q4 " }, had), askOf({ ask: "" }, had), askOf({}, Option.none())]).toEqual([Option.some("q3"), Option.some("q4"), Option.none(), Option.none()])
  })

  test("an item stored before asks, wakes and commits were fields still loads, as it is", () => {
    const stored = { id: "go", text: "Units 2-7", state: "needs-you", owner: "mine", detail: "monitor w0ab12c on c0ffee1" } as const
    expect(Schema.decodeUnknownSync(Item)(stored)).toEqual(stored)
  })
})
