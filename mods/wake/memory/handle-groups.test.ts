// The registry's state keeps which handles each question looks at (handle.ts `groupsOf`) as its events come. Over any
// history of commands that is what one walk of the handles gives: so a store that follows its changes, one that reads
// whole and a decider that evolved the state all answer alike.
import { describe, expect } from "bun:test"
import fc from "fast-check"
import { Effect, HashMap, Option, Predicate } from "effect"
import { it } from "effect-bun-test"
import * as Handles from "../handle.ts"

const plain = (state: Handles.State) => ({
  handles: Object.fromEntries(HashMap.toEntries(state.handles)),
  groups: Object.fromEntries(HashMap.toEntries(state.groups).map(([group, ids]) => [group, [...ids].toSorted()])),
  firstEnded: Object.fromEntries(HashMap.toEntries(state.firstEnded)),
})

const id = fc.integer({ min: 0, max: 14 }).map((n) => `h${n}`)
const session = fc.constantFrom("ses_a", "ses_b")
const at = fc.integer({ min: 0, max: 4 }).map((n) => n * Handles.CAP_MS)
const delivery = fc.integer({ min: 0, max: 9 }).map((n) => `d${n}`)
const command: fc.Arbitrary<Handles.Command> = fc.oneof(
  { weight: 24, arbitrary: fc.record({ id, session, kind: fc.constantFrom("call" as const, "land" as const), owner: fc.constantFrom("o1", "o2"), turn: fc.integer({ min: 0, max: 2 }), line: fc.integer({ min: 1, max: 3 }) }, { requiredKeys: ["id", "session", "kind", "owner"] }).map((open) => Handles.Open.make(open)) },
  { weight: 4, arbitrary: fc.record({ id, line: fc.integer({ min: 1, max: 9 }) }).map((at) => Handles.Line.make(at)) },
  { weight: 10, arbitrary: fc.record({ id, disposition: fc.constantFrom("succeeded" as const, "failed" as const, "lost" as const, "declined" as const, "started" as const), at }).map((settle) => Handles.Settle.make(settle)) },
  { weight: 10, arbitrary: fc.record({ session, at }).map((end) => Handles.End.make(end)) },
  { weight: 24, arbitrary: fc.record({ session, delivery, now: at, busy: fc.boolean() }).map((claim) => Handles.Claim.make(claim)) },
  { weight: 10, arbitrary: delivery.map((each) => Handles.Deliver.make({ delivery: each })) },
  { weight: 4, arbitrary: delivery.map((each) => Handles.Park.make({ delivery: each })) },
  { weight: 4, arbitrary: session.map((each) => Handles.Unpark.make({ session: each })) },
  { weight: 4, arbitrary: id.map((each) => Handles.Cancel.make({ id: each })) },
  { weight: 4, arbitrary: session.map((each) => Handles.Stopped.make({ session: each })) },
  { weight: 4, arbitrary: fc.record({ owner: fc.constantFrom("o1", "o2"), at }).map((retired) => Handles.Retired.make(retired)) },
  { weight: 1, arbitrary: session.map((each) => Handles.Forget.make({ session: each })) },
  { weight: 4, arbitrary: id.map((each) => Handles.Track.make({ id: each, process: { shell: "sh_1", pid: 7, start: "then" } })) },
  { weight: 4, arbitrary: id.map((each) => Handles.Reaping.make({ id: each, outcome: "ended" })) },
)

const ofLetter = Predicate.or(Predicate.isTagged("Delivered"), Predicate.isTagged("Park"))
/** The commands with each claim under a delivery id of its own, as the host mints them, and each later word of a letter about one of those. */
const history = fc.array(command, { minLength: 40, maxLength: 80, size: "max" }).map((commands) => {
  let claims = 0
  return commands.map((each): Handles.Command => {
    if (each._tag === "Claim") return { ...each, delivery: `d${claims++}` }
    if (ofLetter(each)) return { ...each, delivery: `d${Math.max(0, claims - 1 - Number(each.delivery.slice(1)) % 4)}` }
    return each
  })
})

describe("the state's groups", () => {
  it.effect("are, after any history of commands, what one walk of the handles gives; and an event changes only what it touches", () =>
    Effect.gen(function* () {
      for (const commands of fc.sample(history, { numRuns: 300, seed: 1 })) {
        let state = Handles.initial
        for (const each of commands) {
          for (const event of yield* Handles.Handles.decide(state, each, 0)) {
            const before = state
            state = Handles.Handles.evolve(before, event)
            const touched = new Set(Handles.touched(before, event))
            for (const handle of HashMap.values(before.handles)) if (!touched.has(handle.id)) expect(Option.getOrUndefined(Handles.handleIn(state, handle.id))).toBe(handle)
          }
          expect({ commands, ...plain(state) }).toEqual({ commands, ...plain(Handles.stateOf([...HashMap.values(state.handles)])) })
        }
      }
    }),
  )
})
