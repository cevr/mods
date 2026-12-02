// His own answer on the page belongs to its question (page/ui/drafts.ts): over generated sequences of typing on a
// question, answering one, and a new view (some questions closed elsewhere), the draft shown for each question is
// exactly what was last typed for that question since it was last answered or closed, and nothing else.
import { describe, expect, test } from "bun:test"
import { answered, draftOf, type Drafts, keptFor, none, typed } from "../page/ui/drafts.ts"

const IDS = ["question:s:q1", "question:s:q2", "question:s:q3", "question:t:q1"]

type Step =
  | { readonly tag: "type"; readonly id: string; readonly text: string }
  | { readonly tag: "answer"; readonly id: string }
  | { readonly tag: "view"; readonly open: ReadonlySet<string> }

/** A seeded generator (mulberry32), so a failing sequence names its seed. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const steps = (seed: number, length: number): ReadonlyArray<Step> => {
  const next = random(seed)
  const pick = <A,>(all: ReadonlyArray<A>): A => all[Math.floor(next() * all.length)]!
  return Array.from({ length }, (_, at): Step => {
    const roll = next()
    // About one typing in seven empties the field.
    if (roll < 0.6) return { tag: "type", id: pick(IDS), text: `typed ${at}`.slice(0, Number(next() >= 0.15) * 99) }
    if (roll < 0.8) return { tag: "answer", id: pick(IDS) }
    return { tag: "view", open: new Set(IDS.filter(() => next() < 0.8)) }
  })
}

describe("page drafts", () => {
  test("a question's draft is what was last typed for it, over generated sequences", () => {
    for (let seed = 1; seed <= 300; seed++) {
      let drafts: Drafts = none
      const model = new Map<string, string>()
      const ran: Array<Step> = []
      for (const step of steps(seed, 40)) {
        ran.push(step)
        if (step.tag === "type") {
          drafts = typed(drafts, step.id, step.text)
          model.set(step.id, step.text)
        }
        if (step.tag === "answer") {
          drafts = answered(drafts, step.id)
          model.delete(step.id)
        }
        if (step.tag === "view") {
          drafts = keptFor(drafts, step.open)
          for (const id of model.keys()) if (!step.open.has(id)) model.delete(id)
        }
        const shown = Object.fromEntries(IDS.map((id) => [id, draftOf(drafts, id)]))
        const expected = Object.fromEntries(IDS.map((id) => [id, model.get(id) ?? ""]))
        expect({ seed, at: ran.length, shown }).toEqual({ seed, at: ran.length, shown: expected })
      }
    }
  })

  test("answering one question clears its draft alone", () => {
    const drafts = typed(typed(none, IDS[0]!, "port 4000"), IDS[1]!, "dark")
    expect(draftOf(answered(drafts, IDS[0]!), IDS[0]!)).toBe("")
    expect(draftOf(answered(drafts, IDS[0]!), IDS[1]!)).toBe("dark")
  })

  test("a view that changes nothing keeps the same drafts", () => {
    const drafts = typed(none, IDS[0]!, "port 4000")
    expect(keptFor(drafts, new Set(IDS))).toBe(drafts)
  })
})
