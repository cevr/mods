// The law of steering a held start from outside (owner, 2026-11-28: "allow the
// orchestrator or the owner of the orchestrator to message the orchestrators
// for steering"): a latched subagent start whose parent is itself held can be
// withdrawn or moved to another model by its parent, by any session above
// it, and by the owner (a root session, or no session at all: the TUI and
// `bun cmd/wake/steer.ts`), from this directory's server or another's over the shared
// store; a sibling, a cousin, the child itself or a child of the parent's
// cannot. Model-based: random sequences of steps (start latched, parent held,
// an ancestor withdraws, the owner withdraws from another session, a
// re-model, the hold opens, a restart) against a reference, over the memory
// doubles on the test clock. After every step:
// - a withdrawn start never opens and leaves no latch and no OS job, its child
//   reads cancelled, and that holds across a restart;
// - a re-modelled one is decided on the new model only, at once;
// - a caller outside the rule changes nothing;
// - the parent hears of a withdrawal it did not make exactly once.
import { describe, expect } from "bun:test"
import { Context, Effect, Exit, Layer, Option, Schema, Scope } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { titleOf } from "../backstop.ts"
import type { Latch, LatchAsk, Opened } from "../latch.ts"
import { latch as latchFixture } from "../laws.ts"
import * as Model from "../model.ts"
import { WakesModel } from "../model.ts"
import { Changes } from "../service.ts"
import * as MemoryAutomations from "./automations.ts"
import * as MemoryBackstop from "./backstop.ts"
import * as MemoryChecks from "./checks.ts"
import * as MemoryCourier from "./courier.ts"
import * as MemoryOpener from "./opener.ts"
import * as MemoryRunner from "./runner.ts"
import * as MemoryStore from "./store.ts"

const DIR = "/work/app"
/** The owner's other session works in another directory, whose server shares the store. */
const ELSEWHERE = "/work/other"
const MINUTE = 60_000

const CODEX = "openai/gpt-5.5"
const OPUS = "anthropic/claude-opus-4-5"
const SONNET = "anthropic/claude-sonnet-4-5"

/** The session tree: the owner's root, the held orchestrator under it, its siblings and their children, and another root. */
const TOP = "ses_top"
const PARENT = "ses_parent"
const SIBLING = "ses_sibling"
const COUSIN = "ses_cousin"
const KID = "ses_kid"
const OTHER_ROOT = "ses_other_root"

const Actor = Schema.Literals(["parent", "ancestor", "owner-elsewhere", "owner-api", "sibling", "cousin", "kid", "self"])
type Actor = typeof Actor.Type
const ACTORS: readonly [Actor, ...Array<Actor>] = ["parent", "ancestor", "owner-elsewhere", "owner-api", "sibling", "cousin", "kid", "self"]
const ALLOWED: ReadonlySet<Actor> = new Set<Actor>(["parent", "ancestor", "owner-elsewhere", "owner-api"])

const Step = Schema.TaggedUnion({
  withdraw: { actor: Actor },
  remodel: { actor: Actor, model: Schema.String },
  holdOpens: {},
  tick: {},
  restart: {},
})
type Step = typeof Step.Type

/** A small seeded generator (mulberry32), so a failing sequence replays by its seed. */
const random = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const sequenceOf = (seed: number): ReadonlyArray<Step> => {
  const next = random(seed)
  const pick = <A,>(items: readonly [A, ...Array<A>]): A => items[Math.floor(next() * items.length)] ?? items[0]
  const step = (): Step => {
    const roll = next()
    if (roll < 0.3) return Step.cases.withdraw.make({ actor: pick(ACTORS) })
    if (roll < 0.6) return Step.cases.remodel.make({ actor: pick(ACTORS), model: pick([OPUS, SONNET]) })
    if (roll < 0.7) return Step.cases.holdOpens.make({})
    if (roll < 0.85) return Step.cases.tick.make({})
    return Step.cases.restart.make({})
  }
  return Array.from({ length: 4 + Math.floor(next() * 6) }, step)
}

/** Lets the fibers a step woke run to their next wait. */
const settle = TestClock.adjust(1)

/** One host's externals, kept across its servers' lives; `pool` is the scripted pool: open, or holding every model but Opus. */
const world = () => {
  const sessions = MemoryCourier.empty(TOP, PARENT, SIBLING, COUSIN, KID, OTHER_ROOT)
  const tree: ReadonlyArray<readonly [string, string]> = [[PARENT, TOP], [SIBLING, TOP], [COUSIN, SIBLING], [KID, PARENT]]
  for (const [child, parent] of tree) sessions.parents.set(child, parent)
  const w = {
    store: MemoryStore.empty(),
    sessions,
    jobs: MemoryBackstop.empty(),
    opener: MemoryOpener.empty(),
    pool: { open: false, clock: 0 },
    opened: new Array<Latch>(),
  }
  w.opener.answer = (latch): Opened => {
    // As orchestrate's opener: the child's mark is read again just before the start, so a withdrawal that landed
    // while it decided never lets it run (mods/orchestrate/model.ts `decideOpen`).
    if (Option.isSome(Option.fromNullishOr(w.sessions.children.get(latch.child)?.mark?.cancelledAt))) return { outcome: "failed", message: "withdrawn before it opened" }
    if (w.pool.open || latch.subagent.model === OPUS) {
      w.opened.push(latch)
      return { outcome: "opened" }
    }
    return { outcome: "held", hold: "pace", reason: "its pool is held", opensAt: w.pool.clock + 10 * MINUTE, recheckAt: w.pool.clock + 5 * MINUTE }
  }
  return w
}
type World = ReturnType<typeof world>

const server = (w: World, directory: string) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const layer = Model.layer({ directory, settleMs: 5_000 }).pipe(
      Layer.provide(MemoryStore.layer(w.store)),
      Layer.provide(MemoryCourier.layer(w.sessions)),
      Layer.provide(MemoryChecks.layer(MemoryChecks.empty())),
      Layer.provide(MemoryBackstop.layer(w.jobs)),
      Layer.provide(MemoryOpener.layer(w.opener)),
      Layer.provide(MemoryRunner.layer(MemoryRunner.empty())),
      Layer.provide(MemoryAutomations.layer(MemoryAutomations.empty())),
      Layer.provide(Layer.succeed(Changes, Changes.of({ changed: () => Effect.void }))),
    )
    const model = Context.get(yield* Layer.buildWithScope(layer, scope), WakesModel)
    yield* model.start
    return { model, stop: Scope.close(scope, Exit.void) }
  })

/** The reference: what must hold after each step. */
interface Expected {
  alive: boolean
  withdrawn: boolean
  model: string
  opened: Option.Option<string>
  /** Withdrawals the parent did not make: each one letter. */
  letters: number
  /** How many opener asks there were when the model last moved: every later one is on `model`. */
  movedAt: number
}

const ask = (): LatchAsk => ({
  sessionID: PARENT,
  subagent: { ...latchFixture.subagent, model: CODEX },
  hold: "pace",
  reason: "openai's pool is held",
  opensAt: 10 * MINUTE,
  recheckAt: 2 * MINUTE,
  context: { background: true },
})

const withdrawals = (w: World) => (w.sessions.inboxes.get(PARENT) ?? []).filter((message) => message.letter.text.includes("was withdrawn by"))

/** What must hold now, said with the steps that led here. */
const check = (w: World, latched: { readonly id: string; readonly child: string }, expected: Expected, where: string) => {
  expect(w.store.entries.has(latched.id), `${where}: latch kept`).toBe(expected.alive)
  if (expected.withdrawn) {
    expect(w.jobs.jobs.has(titleOf(latched.id)), `${where}: no OS job`).toBe(false)
    expect(w.sessions.children.get(latched.child)?.mark?.cancelledAt, `${where}: child reads cancelled`).toBeNumber()
  }
  expect(w.opened.length, `${where}: opened at most once`).toBeLessThanOrEqual(1)
  expect(Option.fromNullishOr(w.opened[0]?.subagent.model), `${where}: opened on`).toEqual(expected.opened)
  for (const asked of w.opener.asked.slice(expected.movedAt)) expect(asked.subagent.model, `${where}: decided on`).toBe(expected.model)
  expect(withdrawals(w).length, `${where}: parent told`).toBe(expected.letters)
}

/** One host, its two servers (the latch's directory and the owner's other one), and its latched start. */
const host = Effect.gen(function* () {
  const w = world()
  const servers = { here: yield* server(w, DIR), there: yield* server(w, ELSEWHERE) }
  // The parent is held: it has no turn, and only its latch waits.
  const latched = yield* servers.here.model.latch(ask())
  return { w, servers, latched }
})
type Host = Effect.Success<typeof host>

/** Who steps in for an actor, and from which server. */
const callerOf = (h: Host, actor: Actor) => {
  const callers: Record<Actor, { readonly by: Option.Option<string>; readonly at: "here" | "there" }> = {
    parent: { by: Option.some(PARENT), at: "here" },
    ancestor: { by: Option.some(TOP), at: "here" },
    "owner-elsewhere": { by: Option.some(OTHER_ROOT), at: "there" },
    "owner-api": { by: Option.none(), at: "there" },
    sibling: { by: Option.some(SIBLING), at: "here" },
    cousin: { by: Option.some(COUSIN), at: "here" },
    kid: { by: Option.some(KID), at: "here" },
    self: { by: Option.some(h.latched.child), at: "here" },
  }
  const caller = callers[actor]
  return { model: h.servers[caller.at].model, by: Option.getOrUndefined(caller.by) }
}

/** A withdrawal or a move, played on the host and on the reference. */
const steer = (h: Host, step: Extract<Step, { readonly actor: Actor }>, expected: Expected) =>
  Effect.gen(function* () {
    const { model, by } = callerOf(h, step.actor)
    const asksBefore = h.w.opener.asked.length
    let call = model.withdraw(h.latched.child, by)
    if (step._tag === "remodel") call = model.remodel(h.latched.child, step.model, by)
    const exit = yield* Effect.exit(call)
    yield* settle
    const may = expected.alive && ALLOWED.has(step.actor)
    expect(Exit.isSuccess(exit), `${step._tag} by ${step.actor} succeeds`).toBe(may)
    if (!may) return
    if (step._tag === "withdraw") {
      expected.alive = false
      expected.withdrawn = true
      if (step.actor !== "parent") expected.letters += 1
      return
    }
    expected.model = step.model
    expected.movedAt = asksBefore
    // Decided at once on the new model's pool.
    if (step.model === OPUS || h.w.pool.open) {
      expected.alive = false
      expected.opened = Option.some(step.model)
    }
  })

/** Both servers go and come back on the same store, sessions and scheduler. */
const restart = (h: Host) =>
  Effect.gen(function* () {
    yield* h.servers.here.stop
    yield* h.servers.there.stop
    h.servers.here = yield* server(h.w, DIR)
    h.servers.there = yield* server(h.w, ELSEWHERE)
    yield* settle
  })

/** Time passes past any recheck: the start opens if its pool is open. */
const pass = (h: Host, expected: Expected, opens: boolean) =>
  Effect.gen(function* () {
    if (opens) h.w.pool.open = true
    yield* TestClock.adjust(6 * MINUTE)
    if (expected.alive && h.w.pool.open) {
      expected.alive = false
      expected.opened = Option.some(expected.model)
    }
  })

/** A step as a failure names it. */
const saidOf = (step: Step) =>
  Step.match(step, {
    withdraw: ({ actor }) => `withdraw by ${actor}`,
    remodel: ({ actor, model }) => `move to ${model} by ${actor}`,
    holdOpens: () => "the hold opens",
    tick: () => "time passes",
    restart: () => "restart",
  })

const play = (seed: number) =>
  Effect.gen(function* () {
    const h = yield* host
    const expected: Expected = { alive: true, withdrawn: false, model: CODEX, opened: Option.none(), letters: 0, movedAt: 0 }
    const trail = new Array<string>()
    for (const step of sequenceOf(seed)) {
      h.w.pool.clock = yield* TestClock.testClockWith((clock) => Effect.sync(() => clock.currentTimeMillisUnsafe()))
      yield* Step.match(step, {
        withdraw: (withdraw) => steer(h, withdraw, expected),
        remodel: (remodel) => steer(h, remodel, expected),
        holdOpens: () => pass(h, expected, true),
        tick: () => pass(h, expected, false),
        restart: () => restart(h),
      })
      trail.push(saidOf(step))
      check(h.w, h.latched, expected, `seed ${seed}, after ${trail.join(" → ")}`)
    }
  })

describe("a held start steered from outside", () => {
  it.effect("the owner withdraws it from another session while its parent is held: it never opens, leaves no wake, and the parent hears once", () =>
    Effect.gen(function* () {
      const { w, servers, latched } = yield* host
      expect(yield* servers.there.model.withdraw(latched.child, OTHER_ROOT)).toEqual({ id: latched.id, parent: PARENT })
      expect(w.store.entries.has(latched.id)).toBe(false)
      expect(w.jobs.jobs.has(titleOf(latched.id))).toBe(false)
      const told = withdrawals(w)
      expect(told).toHaveLength(1)
      expect(told[0]?.letter.text).toContain(`Latch ${latched.id} was withdrawn by the owner, from session ${OTHER_ROOT}: its subagent will not start.`)
      expect(told[0]?.resume).toBe(true)
      w.pool.open = true
      yield* TestClock.adjust(30 * MINUTE)
      expect(w.opener.asked).toEqual([])
      const again = yield* Effect.flip(servers.here.model.withdraw(latched.child, PARENT))
      expect(again.reason).toContain("has no waiting start")
      expect(withdrawals(w)).toHaveLength(1)
    }).pipe(Effect.scoped),
  )

  it.effect("a withdrawal landing while the opener decides its start never lets it run, and the parent hears once", () =>
    Effect.gen(function* () {
      const { w, servers, latched } = yield* host
      w.pool.open = true
      const steered = new Array<unknown>()
      // The owner's call lands from the other server while the opener is still deciding this start.
      w.opener.deciding = () =>
        Effect.suspend(() => {
          w.opener.deciding = () => Effect.void
          return Effect.map(Effect.exit(servers.there.model.withdraw(latched.child, OTHER_ROOT)), (exit) => void steered.push(exit))
        })
      yield* TestClock.adjust(3 * MINUTE)
      yield* settle
      expect(w.opener.asked).toHaveLength(1)
      expect(steered).toEqual([Exit.succeed({ id: latched.id, parent: PARENT })])
      expect(w.opened).toEqual([])
      expect(w.store.entries.has(latched.id)).toBe(false)
      expect(w.jobs.jobs.has(titleOf(latched.id))).toBe(false)
      expect(w.sessions.children.get(latched.child)?.mark?.cancelledAt).toBeNumber()
      expect(withdrawals(w)).toHaveLength(1)
      // Nothing asks again: the latch went with the withdrawal.
      yield* TestClock.adjust(30 * MINUTE)
      expect(w.opener.asked).toHaveLength(1)
      expect(w.opened).toEqual([])
    }).pipe(Effect.scoped),
  )

  it.effect("a sibling, a cousin, the child and a child of the parent cannot withdraw or move it", () =>
    Effect.gen(function* () {
      const { w, servers, latched } = yield* host
      for (const by of [SIBLING, COUSIN, KID, latched.child]) {
        const refused = yield* Effect.flip(servers.here.model.withdraw(latched.child, by))
        expect(refused.reason).toContain("a session steers only its own subagents'")
        yield* Effect.flip(servers.here.model.remodel(latched.child, OPUS, by))
      }
      expect(w.store.entries.get(latched.id)?.kind).toBe("latch")
      expect(w.opener.asked).toEqual([])
    }).pipe(Effect.scoped),
  )

  it.effect("re-modelled to Opus by an ancestor, it is decided at once on Opus's pool and opens on Opus only", () =>
    Effect.gen(function* () {
      const { w, servers, latched } = yield* host
      yield* servers.here.model.remodel(latched.child, OPUS, TOP)
      yield* settle
      expect(w.opener.asked.map((asked) => asked.subagent.model)).toEqual([OPUS])
      expect(w.opened.map((asked) => asked.subagent.model)).toEqual([OPUS])
      expect(w.store.entries.has(latched.id)).toBe(false)
      const told = (w.sessions.inboxes.get(PARENT) ?? []).map((message) => message.letter.text)
      expect(told).toEqual([expect.stringContaining(`was moved to ${OPUS} by session ${TOP}, above you`)])
    }).pipe(Effect.scoped),
  )

  it.effect("a bad model name is refused and the start is untouched", () =>
    Effect.gen(function* () {
      const { w, servers, latched } = yield* host
      expect((yield* Effect.flip(servers.here.model.remodel(latched.child, "opus", PARENT))).reason).toContain("is not a model")
      expect(w.store.entries.get(latched.id)).toMatchObject({ subagent: { model: CODEX } })
    }).pipe(Effect.scoped),
  )

  for (const seed of Array.from({ length: 40 }, (_, index) => index + 1))
    it.effect(`model-based: seed ${seed}`, () => play(seed).pipe(Effect.scoped))
})
