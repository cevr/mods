// A session's own subagents over a host in memory: a stop stops the subagent
// and each of its own subagents, deepest first, ends a running turn once, and refuses any session
// that is not the caller's descendant; the state is read off the host's
// session.
import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Option } from "effect"
import { TestClock } from "effect/testing"
import { Hold, Phase } from "./child-lifecycle.ts"
import { make, type Host, type Outcome, type Session, stateOf } from "./subagents.ts"

/** A session the host holds: as the tool reads it, with its last words. */
interface Stored {
  session: Session
  words: string
}

const NONE = Option.none<number>()

/** A session `id` under `parent` (none for a root), started at `busy` and, when it ended, with its end. */
const stored = (id: string, parent: Option.Option<string>, busy: Option.Option<number>, end: Option.Option<readonly [number, Outcome]>, words: string): Stored => ({
  session: {
    id,
    parentID: parent,
    agent: "worker",
    description: `task ${id}`,
    busy,
    idle: Option.map(end, ([idle]) => idle),
    outcome: Option.map(end, ([, outcome]) => outcome),
  },
  words,
})

/** A tree: root has children a (running, over a running g, over a running gg) and b (done); other is another root's child. */
const tree = (): Map<string, Stored> =>
  new Map([
    ["root", stored("root", Option.none(), NONE, Option.none(), "")],
    ["a", stored("a", Option.some("root"), Option.some(10), Option.none(), "")],
    ["g", stored("g", Option.some("a"), Option.some(11), Option.none(), "")],
    ["gg", stored("gg", Option.some("g"), Option.some(12), Option.none(), "")],
    ["b", stored("b", Option.some("root"), Option.some(1), Option.some([2, "succeeded"]), "b done")],
    ["elsewhere", stored("elsewhere", Option.none(), NONE, Option.none(), "")],
    ["other", stored("other", Option.some("elsewhere"), Option.some(5), Option.none(), "")],
  ])

/** A host holding `sessions`: a stop ends a running one as interrupted. */
const memory = (sessions: Map<string, Stored>) => {
  /** Each session the host was asked to stop, in order; the ones whose turn it ended. */
  const stopped: Array<string> = []
  const interrupted: Array<string> = []
  const find = (id: string) => Option.fromNullishOr(sessions.get(id))
  /** Ends a running session with `outcome`, as its execution settling does; whether it ran. */
  const end = (id: string, outcome: Outcome) =>
    Option.match(Option.filter(find(id), (held) => stateOf(held.session) === "running"), {
      onNone: () => Effect.succeed(false),
      onSome: (held) =>
        Effect.sync(() => {
          held.session = { ...held.session, idle: Option.some(Option.getOrElse(held.session.busy, () => 0) + 1), outcome: Option.some(outcome) }
          return true
        }),
    })
  const host: Host = {
    get: (id) => Effect.sync(() => Option.map(find(id), (held) => held.session)),
    children: (id) => Effect.sync(() => sessions.values().map((held) => held.session).filter((session) => Option.contains(session.parentID, id)).toArray()),
    stop: (id) =>
      Effect.andThen(
        Effect.sync(() => void stopped.push(id)),
      Effect.tap(end(id, "interrupted"), (ran) => Effect.sync(() => void (ran && interrupted.push(id)))),
    ).pipe(
      Effect.map(Option.some),
      ),
    lastWords: (id) => Effect.sync(() => Option.match(find(id), { onNone: () => "", onSome: (held) => held.words })),
  }
  return { stopped, interrupted, host, subagents: make(host) }
}

/** The refusal an effect fails with: its tag and message. */
const refusal = <A>(effect: Effect.Effect<A, { readonly _tag: string; readonly message: string }>) =>
  Effect.flip(effect).pipe(Effect.map((failure) => [failure._tag, failure.message]))

const session = (fields: Partial<Session>): Session => ({ ...stored("s", Option.none(), NONE, Option.none(), "").session, ...fields })

describe("a subagent's state", () => {
  test("is running while its newest execution has not ended, or before its first; else its last outcome", () => {
    expect(stateOf(session({}))).toBe("running")
    expect(stateOf(session({ busy: Option.some(5) }))).toBe("running")
    expect(stateOf(session({ busy: Option.some(5), idle: Option.some(3), outcome: Option.some("succeeded") }))).toBe("running")
    expect(stateOf(session({ busy: Option.some(1), idle: Option.some(3), outcome: Option.some("succeeded") }))).toBe("done")
    expect(stateOf(session({ busy: Option.some(1), idle: Option.some(3), outcome: Option.some("failed") }))).toBe("failed")
    expect(stateOf(session({ busy: Option.some(1), idle: Option.some(3), outcome: Option.some("interrupted") }))).toBe("stopped")
  })

  test("follows a current observation; one as of an earlier server's defers to the session's record", () => {
    const ended = { busy: Option.some(1), idle: Option.some(3), outcome: Option.some<Outcome>("succeeded") }
    const observed = (basis: "current" | "as-of-last-observation", phase: Phase) => ({ version: 1 as const, child: "s", revision: 2, basis, phase })
    const settled = Phase.cases.Settled.make({ outcome: "succeeded", cause: "Unknown" })
    const continuing = Phase.cases.Continuing.make({ on: "Shell" })
    expect(stateOf(session({ ...ended, observation: observed("current", continuing) }))).toBe("running")
    expect(stateOf(session({ ...ended, observation: observed("as-of-last-observation", continuing) }))).toBe("done")
    expect(stateOf(session({ ...ended, observation: observed("as-of-last-observation", settled) }))).toBe("done")
    expect(stateOf(session({ busy: Option.some(5), observation: observed("as-of-last-observation", settled) }))).toBe("running")
  })
})

describe("a stop", () => {
  test("stops a subagent, its own subagents first, ends each running turn and reads it stopped; a second stop ends no turn", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const world = memory(tree())
        expect(yield* world.subagents.stop("root", "a")).toMatchObject({ sessionID: "a", state: "stopped", note: "stopped; stopped 2 of its own subagents too" })
        expect(world.interrupted).toEqual(["gg", "g", "a"])
        expect(yield* world.subagents.stop("root", "a")).toMatchObject({ state: "stopped", note: "it was not running (stopped)" })
        expect(world.interrupted).toEqual(["gg", "g", "a"])
        // The host was asked again, each time: a stop of a session that does not run still ends its shells.
        expect(world.stopped).toEqual(["gg", "g", "a", "gg", "g", "a"])
      }),
    ))

  test("of one that already finished keeps its state and last words, and still stops it (its shells may run)", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const world = memory(tree())
        expect(yield* world.subagents.stop("root", "b")).toMatchObject({ state: "done", message: "b done", note: "it was not running (done)" })
        expect(world.interrupted).toEqual([])
        expect(world.stopped).toEqual(["b"])
      }),
    ))

  test("a timed-out stop is unknown, not a successful stop; a later host end is still visible", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const world = memory(tree())
        const entered = yield* Deferred.make<boolean>()
        const unavailable = make({ ...world.host, stop: () => Effect.andThen(Deferred.succeed(entered, true), Effect.never) })
        const stopping = yield* Effect.forkChild(unavailable.stop("root", "a"))
        yield* Deferred.await(entered)
        // Both descendants and the target each have their own 30 s host-stop budget.
        yield* TestClock.adjust("90 seconds")
        const result = yield* Fiber.join(stopping)
        expect(result.observation?.phase._tag).toBe("Unknown")
        expect(result.state).toBe("running")
        expect(result.note).toBe("stop not confirmed")
        expect((yield* world.subagents.stop("root", "a")).state).toBe("stopped")
        expect((yield* world.subagents.get("root", "a")).state).toBe("stopped")
      }).pipe(Effect.provide(TestClock.layer())),
    ))

  test("reaches a descendant at any depth, and refuses another session's child, the caller's parent, itself, a sibling and an unknown one", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const world = memory(tree())
        expect(yield* world.subagents.stop("root", "g")).toMatchObject({ state: "stopped" })
        expect(world.interrupted).toEqual(["gg", "g"])
        const pairs: ReadonlyArray<readonly [string, string]> = [
          ["root", "other"],
          ["a", "root"],
          ["root", "root"],
          ["b", "a"],
        ]
        for (const [caller, target] of pairs)
          expect(yield* refusal(world.subagents.stop(caller, target))).toEqual([
            "SubagentRefused",
            `${target} is not a subagent of this session: a session reaches only its own subagents.`,
          ])
        expect(yield* refusal(world.subagents.stop("root", "nope"))).toEqual(["SubagentRefused", "No session nope."])
        expect(world.interrupted).toEqual(["gg", "g"])
        expect(world.stopped).toEqual(["gg", "g"])
      }),
    ))
})

describe("a tree of any depth (owner, 2026-12-13: subagents nest as deep as the pool allows)", () => {
  test("over random trees up to 48 deep: the root reaches every descendant, and a stop of any session stops its whole subtree, each one before its parent, and nothing else", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        for (let seed = 1; seed <= 60; seed++) {
          let state = seed
          const next = (n: number) => {
            state = (state * 1103515245 + 12345) % 2147483648
            return state % n
          }
          const sessions = new Map<string, Stored>([["root", stored("root", Option.none(), NONE, Option.none(), "")]])
          const parents = new Map<string, string>()
          // A spine 48 deep, then branches off any session of it or of one another.
          const spine = ["root", ...Array.from({ length: 47 }, (_, at) => `s${at}`)]
          for (let index = 0; index < 48 + next(40); index++) {
            const id = `s${index}`
            const parent = spine[index] ?? [...sessions.keys()][next(sessions.size)] ?? "root"
            sessions.set(id, stored(id, Option.some(parent), Option.some(10 + index), Option.none(), ""))
            parents.set(id, parent)
          }
          const below = (id: string): ReadonlyArray<string> => [...parents].filter(([, parent]) => parent === id).flatMap(([child]) => [child, ...below(child)])
          const world = memory(sessions)
          const deepest = "s47"
          expect([seed, (yield* world.subagents.get("root", deepest)).sessionID]).toEqual([seed, deepest])
          const target = [...parents.keys()][next(parents.size)] ?? "s0"
          yield* world.subagents.stop("root", target)
          const subtree = [target, ...below(target)]
          expect([seed, target, world.stopped.toSorted()]).toEqual([seed, target, subtree.toSorted()])
          for (const id of subtree) {
            const parent = parents.get(id) ?? ""
            if (subtree.includes(parent)) expect([seed, id, world.stopped.indexOf(id) < world.stopped.indexOf(parent)]).toEqual([seed, id, true])
            expect([seed, id, stateOf(sessions.get(id)!.session)]).toEqual([seed, id, "stopped"])
          }
        }
      }),
    ))
})

describe("a read", () => {
  test("refuses a session that is not the caller's", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const world = memory(tree())
        expect((yield* refusal(world.subagents.get("root", "other")))[0]).toBe("SubagentRefused")
      }),
    ))
})

describe("a latched start", () => {
  /** The tree with `l` latched under `a`, and wakes that allow an ancestor of the child or a root, as mods/wake's do. */
  const latched = () => {
    const sessions = tree()
    sessions.set("l", stored("l", Option.some("a"), NONE, Option.none(), ""))
    const held = sessions.get("l")
    if (held) held.session = { ...held.session, observation: { version: 1, child: "l", phase: Phase.cases.Latched.make({ hold: Hold.cases.Pace.make({}) }) } }
    const world = memory(sessions)
    const steered: Array<readonly [string, string, string]> = []
    const allows = (child: string, by: string) => {
      let above = sessions.get(child)?.session.parentID ?? Option.none<string>()
      while (Option.isSome(above)) {
        if (above.value === by) return true
        above = sessions.get(above.value)?.session.parentID ?? Option.none<string>()
      }
      return Option.isNone(sessions.get(by)?.session.parentID ?? Option.some("unknown"))
    }
    const answer = (child: string, by: string) =>
      Option.liftPredicate(`session ${by} may not steer ${child}'s start`, () => !allows(child, by))
    const host: Host = {
      ...world.host,
      withdraw: (child, by) => Effect.sync(() => (steered.push(["withdraw", child, by]), answer(child, by))),
      remodel: (child, model, by) => Effect.sync(() => (steered.push([model, child, by]), answer(child, by))),
    }
    return { ...world, steered, subagents: make(host) }
  }

  test("a stop by its parent's ancestor withdraws it instead of leaving it latched", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const world = latched()
        const stopped = yield* world.subagents.stop("root", "l")
        expect(stopped.note).toContain("its latched start was withdrawn: it will never run")
        expect(world.steered).toEqual([["withdraw", "l", "root"]])
        expect(world.stopped).not.toContain("l")
      }),
    ))

  test("a stop of its parent withdraws it as one of the parent's own", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const world = latched()
        const stopped = yield* world.subagents.stop("root", "a")
        expect(stopped.note).toContain("withdrew 1 latched start(s) below it, which will never run")
        expect(world.steered).toContainEqual(["withdraw", "l", "root"])
      }),
    ))

  test("the owner's root session withdraws another tree's latched start; a sibling or a child below cannot", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const world = latched()
        expect((yield* world.subagents.stop("elsewhere", "l")).note).toContain("withdrawn")
        for (const caller of ["b", "g", "other"])
          expect(yield* refusal(world.subagents.stop(caller, "l"))).toEqual(["SubagentRefused", "l is not a subagent of this session: a session reaches only its own subagents."])
      }),
    ))

  test("model moves it through the wakes, and their refusal is the tool's", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const world = latched()
        expect((yield* world.subagents.remodel("a", "l", "anthropic/claude-opus-4-5")).note).toBe(
          "its start moves to anthropic/claude-opus-4-5 and is decided on that model now",
        )
        expect((yield* refusal(world.subagents.remodel("b", "l", "anthropic/claude-opus-4-5")))[1]).toBe("l's start was not moved: session b may not steer l's start")
        expect(world.steered).toEqual([
          ["anthropic/claude-opus-4-5", "l", "a"],
          ["anthropic/claude-opus-4-5", "l", "b"],
        ])
      }),
    ))
})

describe("a list", () => {
  test("names the caller's own children with their state, and no one else's", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const world = memory(tree())
        const listed = yield* world.subagents.list("root")
        expect(listed.subagents.map((view) => [view.sessionID, view.state])).toEqual([
          ["a", "running"],
          ["b", "done"],
        ])
      }),
    ))
})
