// A family kept from one change to the next (kept-family.ts) gives, after every step of any history, what the whole
// family gives worked out afresh: who works, in what state, and every row (`worksNow`, `subagents`), and a reader that
// follows its changes holds those rows. The histories start sessions under any other, move and remove them, and change
// every part of a session a row or its work reads.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Option } from "effect"
import fc from "fast-check"
import type { Call, Lifecycle, Message, Session } from "../family.ts"
import { changedSince, keptFamily } from "../kept-family.ts"
import { startLoaded, subagents, type Row } from "../subagent-row.ts"
import { worksNow } from "../works.ts"

const LIFECYCLES = ["running", "blocked", "latched", "continuing", "recovering", "unknown", "undetermined", "done", "failed", "cancelled"] as const
const WAITS = ["Shell", "Child", "Wake"] as const
const CHANGES = ["says", "starts", "stops", "fails", "shell", "shellEnds", "asks", "answered", "permits", "latch", "wake", "renamed", "launch", "launchStep", "notice", "native"] as const
const step = fc.oneof(
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("start" as const), who: fc.nat(), other: fc.nat() }) },
  { weight: 14, arbitrary: fc.record({ kind: fc.constantFrom(...CHANGES), who: fc.nat(), other: fc.nat() }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("owner" as const), who: fc.nat(), other: fc.nat(), as: fc.constantFrom(...LIFECYCLES), on: fc.constantFrom(...WAITS) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constantFrom("gone" as const, "older" as const, "under" as const, "reordered" as const), who: fc.nat(), other: fc.nat() }) },
)
type Step = typeof step extends fc.Arbitrary<infer A> ? A : never

const session = (id: string, created: number, extra: Partial<Session> = {}): Session => ({
  id, time: { created, busy: created }, running: true, shells: [], shellsRead: true, permissions: [], questions: [], messages: [], ...extra,
})
const says = (text: string): Message => ({ type: "assistant", agent: "worker", parts: [{ type: "words", text }] })
const launch = (child: string, description: string, step: Pick<Call, "step"> = {}): Message => ({
  type: "assistant",
  parts: [{
    type: "call", tool: "subagent", status: "completed", input: { description, agent: "worker" }, metadata: { sessionID: child },
    ...step,
  }],
})
const owner = (kind: Lifecycle["kind"], on: Lifecycle["waitingOn"], at: number): Lifecycle => ({ kind, revision: at, at, sinceReload: at % 5 === 0, waitingOn: on, diagnostic: at % 3 === 0 })

const saying = (was: Session, message: Message): Session => ({ ...was, messages: [...was.messages, message] })
/** What each kind of step makes of a session. */
const MAKES: Record<(typeof CHANGES)[number] | "older" | "under", (was: Session, at: number, other: string) => Session> = {
  says: (was, at) => saying(was, says(`Word ${at}.`)),
  starts: (was, at) => ({ ...was, running: true, time: { ...was.time, busy: at } }),
  stops: (was, at) => ({ ...was, running: false, outcome: "succeeded", time: { ...was.time, idle: at } }),
  fails: (was, at) => ({ ...was, running: false, outcome: "failed", time: { ...was.time, idle: at } }),
  shell: (was, at) => ({ ...was, shells: [...was.shells, { id: `sh_${at}`, command: "bun test" }] }),
  shellEnds: (was) => ({ ...was, shells: was.shells.slice(1) }),
  asks: (was) => ({ ...was, questions: ["Which?"] }),
  permits: (was) => ({ ...was, permissions: ["edit a.ts"] }),
  answered: (was) => ({ ...was, questions: [], permissions: [] }),
  latch: (was, at) => ({ ...was, running: false, time: { created: was.time.created }, latch: { hold: "pace", reason: "held", opensAt: at + 5, at } }),
  wake: (was) => ({ ...was, wakePending: !was.wakePending }),
  renamed: (was, at) => ({ ...was, title: `Title ${at}` }),
  launch: (was, at, other) => saying(was, launch(other, `unit-${at}`)),
  launchStep: (was, at, other) => saying(was, launch(other, `unit-${at}`, { step: { role: "implementor", unit: `unit-${at}`, round: 1 } })),
  notice: (was, at, other) => saying(was, { type: "notice", childID: other, state: "completed", at, text: "" }),
  native: ({ lifecycle: _lifecycle, ...rest }) => rest,
  older: (was) => ({ ...was, time: { ...was.time, created: was.time.created - 3 } }),
  under: (was, _at, other) => ({ ...was, parentID: other }),
}

const world = (finished: number) => {
  let sessions: ReadonlyArray<Session> = [
    session("root", 0),
    ...Array.from({ length: finished }, (_, at) => session(`old_${at}`, at + 1, { parentID: "root", running: false, outcome: "succeeded" })),
  ]
  let at = finished + 1
  const idAt = (place: number) => Option.getOrElse(Option.map(Arr.get(sessions, place), (each) => each.id), () => "root")
  /** One of the twelve newest: the finished ones behind them seldom change. */
  const recent = (pick: number) => idAt(sessions.length - 1 - (pick % Math.min(sessions.length, 12)))
  const replace = (id: string, make: (was: Session) => Session) => {
    sessions = sessions.map((one) => Option.match(Option.liftPredicate(one, (each) => each.id === id), { onNone: () => one, onSome: make }))
  }
  const act = (each: Step) => {
    at++
    const id = Option.getOrElse(Option.liftPredicate("root", () => each.who % 7 === 0), () => recent(each.who))
    const other = recent(each.other)
    if (each.kind === "start") {
      sessions = [...sessions, session(`ses_${at}`, at, { parentID: id, agent: "worker" })]
      return
    }
    if (each.kind === "owner") return replace(id, (was) => ({ ...was, lifecycle: owner(each.as, each.on, at) }))
    const { kind } = each
    if (kind === "reordered") sessions = sessions.toReversed()
    else if (kind === "gone") sessions = sessions.filter((one) => one.id !== id || id === "root")
    else if (kind !== "under" || id !== "root") replace(id, (was) => MAKES[kind](was, at, other))
  }
  return { act, sessions: () => sessions }
}

test("two sessions each under the other do not keep each other at work", () => {
  const kept = keptFamily("root")
  const ids = ["root", "a", "b"]
  const a = session("a", 1, { parentID: "b" })
  const b = session("b", 2, { parentID: "a", running: false })
  kept.take(ids, new Map([["root", session("root", 0, { running: false })], ["a", a], ["b", b]]))
  expect(kept.working()).toEqual(["a", "b"])
  kept.take(ids, new Map([["a", { ...a, running: false }]]))
  expect(kept.working()).toEqual([])
})

describe("a family kept is the family worked out whole", () => {
  const holds = (finished: number, runs: number, steps: number) =>
    fc.assert(
      fc.property(fc.array(fc.array(step, { minLength: 1, maxLength: 3 }), { minLength: Math.floor(steps / 2), maxLength: steps }), (history) => {
        const at = world(finished)
        const kept = keptFamily("root")
        let held: ReadonlyArray<Session> = []
        let ids: ReadonlyArray<string> = []
        let last = kept.change()
        let working = kept.working()
        // The rows as a reader of the changes alone holds them, in the order it last read whole.
        const followed = new Map<string, Row>()
        const check = () => {
          const sessions = at.sessions()
          const before = new Map(held.map((each) => [each.id, each]))
          const names = sessions.map((each) => each.id)
          if (names.join() !== ids.join()) ids = names
          kept.take(ids, new Map(sessions.filter((each) => before.get(each.id) !== each).map((each) => [each.id, each])))
          held = sessions
          const family = { root: "root", sessions: sessions.map((each) => ({ ...each })) }
          const works = worksNow(family)
          const states = names.map((id) => [id, works(id)] as const)
          const now = kept.change()
          expect(names.map((id) => [id, now.rows.works(id)] as const)).toEqual(states)
          const busy = states.filter(([id, state]) => id !== "root" && state).map(([id]) => id)
          expect(kept.working()).toEqual(busy)
          if (busy.join() === working.join() && !changedSince(last, now).every) expect(kept.working()).toBe(working)
          working = kept.working()
          const rows = subagents(family, "root")
          expect(now.rows.list()).toEqual(rows)
          const since = changedSince(last, now)
          if (since.every) {
            followed.clear()
            for (const row of now.rows.list()) followed.set(row.id, row)
          } else for (const id of since.ids) Option.map(Option.fromUndefinedOr(now.rows.get(id)), (row) => followed.set(id, row))
          last = now
          expect([...followed.values()]).toEqual([...rows])
          const loaded = startLoaded(family)
          for (const id of names.slice(-5)) expect(now.rows.loaded(id)).toBe(loaded(id))
        }
        check()
        for (const group of history) {
          group.forEach(at.act)
          check()
        }
      }),
      { numRuns: runs, seed: 1222 },
    )
  test("after every step of a young family", () => holds(0, 150, 60))
  test("after every step of a family with a hundred behind it", () => holds(100, 20, 60))
  test("after every step of a family with 2,600 behind it", () => holds(2_600, 1, 80), 60_000)
})
