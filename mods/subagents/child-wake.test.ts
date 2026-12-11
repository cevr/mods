// Law (wait-without-polling 1): a waiting child wakes no parent. Its waiting is held for the parent's next real wake,
// at most the latest per child; its hand-back, question, failure or death wakes the parent at once, as before.
import { describe, expect, test } from "bun:test"
import { delivery, empty, fold, KINDS, release, type ChildNews } from "./child-wake.ts"

const waiting = (child: string, at: number): ChildNews => ({ kind: "waiting", child, at, text: `${child} waits on its build (${at})` })

describe("a child's news to its parent", () => {
  test("every kind: only waiting is held; hand-back, question, failure and death wake the parent", () => {
    expect(Object.fromEntries(KINDS.map((kind) => [kind, delivery(kind)]))).toEqual({ "handed-back": "wake", asked: "wake", failed: "wake", died: "wake", waiting: "hold" })
  })

  test("a parent holds at most the latest waiting notice per child, and delivers them with its next real wake", () => {
    // child-a twice, then an older notice of child-a arriving late, which replaces nothing.
    const holds = [waiting("child-a", 1), waiting("child-b", 2), waiting("child-a", 3), waiting("child-a", 2)].reduce(fold, empty)
    expect([...holds.values()].map((held) => [held.child, held.at])).toEqual([["child-a", 3], ["child-b", 2]])
    const woken = release(holds)
    expect(woken.deliver.map((held) => [held.child, held.at])).toEqual([["child-b", 2], ["child-a", 3]])
    expect(woken.holds.size).toBe(0)
  })

  test("each kind that wakes drops its own child's held waiting, and only its child's", () => {
    for (const kind of KINDS) {
      if (kind === "waiting") continue
      const holds = [waiting("child-a", 1), waiting("child-b", 2), { kind, child: "child-a" }].reduce(fold, empty)
      expect([...holds.keys()], kind).toEqual(["child-b"])
    }
  })
})
