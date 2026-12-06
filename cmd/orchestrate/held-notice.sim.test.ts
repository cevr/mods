// @reads all
// @reads-reason computed read at mods/kernel/filestore/files.ts: const info = yield* Effect.tryPromise({ try: () => stat(path), catch: unreadable })
// The held notice (mods/orchestrate/held-notice.ts) on the simulated host (sim/world.ts), each test at 20 seeds, in
// virtual time: the orchestrate plugin's composition root on the world, and a stand-in holder whose
// `experimental.model.resolve` hook defers a child's step as the pool does (a deferred route with its reason and
// until), by a schedule each seed generates: several children of one parent, each held one to three times between
// runs, each hold re-latched with moved times and changed words (a login label, an address and an account id planted
// in them), some holds shorter than the bound, some far longer. The notices a parent got are read where the host
// admits them (`session.inbox.enqueued`).
// Laws: no two notices to one parent less than the window apart; every hold is in at most one notice, and one that
// outlasts the bound by the window is in exactly one; a hold shorter than the bound is in none; a notice names a hold
// only once it passed the bound and while it still stands, and no later than a window after it passed the bound; a
// stopped child is told no more; no login label, address or account id reaches a notice. Over the Sabbath's rest no
// notice goes; a child whose parent is gone sends nothing and fails nothing.
import { Plugin } from "@opencode/plugin/effect"
import { Effect, Match, Option, Schema, Stream } from "effect"
import { HELD_NOTICE } from "@dotfiles/opencode-orchestrate/held-notice"
import * as Plugins from "../../sim/plugins.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/held-notice.sim.test.ts")

const WORK = "/scratch/project"
/** A Wednesday afternoon: no rest. */
const PIN = "2026-11-04T15:00:00Z"
/** A Saturday noon at Knowlton: the Sabbath. */
const SABBATH = "2026-11-07T17:00:00Z"
const { afterMs: AFTER, windowMs: WINDOW } = HELD_NOTICE
const LABEL = "zelda7"
const EMAIL = "worker.owner@example.org"
const ACCOUNT = "acct9f8e7d6c5b4a"

/** The host's session id, branded as the host brands it. */
const SessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))

/** The seed's dice. */
const dice = (seed: number) => {
  let state = seed * 7919 + 17
  return (below: number) => {
    state = (state * 16807) % 2147483647
    return state % below
  }
}

/** One hold a child's turn meets: how long it lasts, and how long each of its re-latches says it waits. */
interface Planned {
  readonly ms: number
  readonly step: number
}
/** A hold as it went: when the holder first deferred and when it let the step go (none: never, the child was stopped). */
interface Span {
  readonly child: string
  start: number
  end: number
}

/** A reason in the holder's words, re-latch `n`, with the login's label, address and account id in it. */
const words = (n: number) =>
  [
    `every open agy login is ahead of its even weekly pace (${LABEL} 4: 5h:gemini 8% (line 100%)); one is back on it soon`,
    `agy: 4 running here, as many as the logins admit now (${LABEL} 4, ${EMAIL}); this one starts when one ends`,
    `every pool account needs a new sign-in (store:${LABEL}). Sign in with \`bun cmd/pool/signin.ts agy:${LABEL}\``,
    `the 5h window of ${ACCOUNT} is full [${EMAIL}]`,
  ][n % 4] ?? ""

/** A notice as the host admitted it: when, to whom, its text. */
interface Told {
  readonly at: number
  readonly parent: string
  readonly text: string
}

const Enqueued = Schema.Struct({
  data: Schema.Struct({
    sessionID: Schema.String,
    item: Schema.Struct({ type: Schema.Literal("synthetic"), payload: Schema.Struct({ text: Schema.String, metadata: Schema.Struct({ source: Schema.Literal("subagent-held") }) }) }),
  }),
})
const decodeEnqueued = Schema.decodeUnknownOption(Enqueued)

/** The stand-in holder: it defers each child's turns by their plan, records each hold and each notice, and keeps its context. */
const holder = (now: () => number, plans: Map<string, ReadonlyArray<Planned>>, spans: Array<Span>, told: Array<Told>, ctxs: Array<Plugin.Context>) =>
  Plugin.define({
    id: "fixture.holder",
    effect: (ctx) =>
      Effect.gen(function* () {
        ctxs.push(ctx)
        const turn = new Map<string, number>()
        const open = new Map<string, Span>()
        yield* ctx.session.hook("experimental.model.resolve", (event) =>
          Effect.sync(() => {
            if (event.kind !== "primary") return
            const found = Option.fromUndefinedOr(plans.get(event.sessionID)?.[Option.getOrElse(Option.fromUndefinedOr(turn.get(event.sessionID)), () => 0)])
            if (Option.isNone(found)) return
            const plan = found.value
            const at = now()
            const span = open.get(event.sessionID) ?? { child: event.sessionID, start: at, end: Number.POSITIVE_INFINITY }
            if (!open.has(event.sessionID)) {
              open.set(event.sessionID, span)
              spans.push(span)
            }
            if (at >= span.start + plan.ms) {
              span.end = at
              open.delete(event.sessionID)
              turn.set(event.sessionID, (turn.get(event.sessionID) ?? 0) + 1)
              return
            }
            Object.assign(event, { defer: { reason: words(Math.floor(at / 1000)), until: Math.min(span.start + plan.ms, at + plan.step) } })
          }),
        )
        yield* Effect.forkScoped(
          Stream.runForEach(ctx.event.subscribe({ types: ["session.inbox.enqueued"] }), (event) =>
            Effect.sync(() => {
              for (const seen of Option.toArray(decodeEnqueued(event)))
                told.push({ at: now(), parent: seen.data.sessionID, text: seen.data.item.payload.text })
            }),
          ),
        )
      }),
  })

/** The model: every request answered at once. */
const script: World.Script = (request) => World.say(Match.value(request.kind).pipe(Match.when("title", () => "held work"), Match.orElse(() => "done")))

interface Setup {
  readonly start: string
  /** The parent is itself a subagent. */
  readonly nested: boolean
}

/** A world with orchestrate and the holder: a parent, its children each given the plan `plan` draws for it. */
const boot = (seed: number, setup: Setup, plan: (roll: (below: number) => number, index: number) => ReadonlyArray<Planned>, count: number) =>
  Effect.gen(function* () {
    const roll = dice(seed)
    const world = World.make({ seed, start: Date.parse(setup.start), script, sendRefusal: true })
    const plans = new Map<string, ReadonlyArray<Planned>>()
    const spans: Array<Span> = []
    const told: Array<Told> = []
    const ctxs: Array<Plugin.Context> = []
    yield* world.load(Plugins.orchestrate(), { directory: WORK, options: { now: setup.start } })
    yield* world.load(holder(() => world.now(), plans, spans, told, ctxs), { directory: WORK })
    const root = yield* world.session(WORK)
    const parent = yield* Option.match(Option.liftPredicate(setup, (each) => each.nested), { onSome: () => world.session(WORK, { parentID: root, title: "lead" }), onNone: () => Effect.succeed(root) })
    const children: Array<string> = []
    for (let index = 0; index < count; index += 1) {
      const child = yield* world.session(WORK, { parentID: parent, title: `worker c${index}` })
      children.push(child)
      plans.set(child, plan(roll, index))
    }
    // Round by round: each child with a turn in this round is prompted together; the next round once they all ran.
    const rounds = Math.max(...children.map((child) => plans.get(child)?.length ?? 0))
    const play = Effect.gen(function* () {
      for (let round = 0; round < rounds; round += 1) {
        const now = children.filter((child) => (plans.get(child)?.length ?? 0) > round)
        const before = spans.length
        // Staggered starts: holds that pass the bound a few seconds apart, inside one window.
        yield* Effect.forEach(now, (child) => Effect.andThen(world.advance(roll(30_000)), world.prompt(child, `turn ${round}`)), { discard: true })
        yield* world.until(() => spans.length === before + now.length && spans.every((span) => Number.isFinite(span.end)), 3_600_000)
        yield* world.advance(roll(120_000))
      }
    })
    return { world, parent, children, plans, spans, told, ctxs, play }
  })

/** A hold drawn from the dice: shorter than the bound, between the bound and the bound and window, or far longer. */
const drawn = (roll: (below: number) => number): Planned => {
  const ms = Match.value(roll(3)).pipe(
    Match.when(0, () => 2_000 + roll(AFTER - 4_000)),
    Match.when(1, () => AFTER + roll(WINDOW)),
    Match.orElse(() => AFTER + WINDOW + 2_000 + roll(400_000)),
  )
  return { ms, step: 3_000 + roll(90_000) }
}

/** Which notices name a child's hold `span`: those that name the child while the hold stood. */
const naming = (told: ReadonlyArray<Told>, span: Span) => told.filter((notice) => notice.text.includes(span.child) && notice.at >= span.start && notice.at <= span.end)

seeded("notices: one per hold that outlasts the bound, none for a short one, at most one a window, gathered", ({ seed, expect }) =>
  Effect.gen(function* () {
    const setup = { start: PIN, nested: seed % 2 === 0 }
    const { world, parent, children, plans, spans, told, play } = yield* boot(seed, setup, (roll) => Array.from({ length: 1 + roll(3) }, () => drawn(roll)), 2 + (seed % 3))
    const turns = children.reduce((sum, child) => sum + (plans.get(child)?.length ?? 0), 0)
    yield* play
    yield* world.advance(2 * WINDOW)
    expect(spans.length).toBe(turns)
    // Every notice goes to the parent, never closer than the window to the one before.
    expect(told.every((notice) => notice.parent === parent)).toBe(true)
    told.forEach((notice, index) => {
      if (index > 0) expect(notice.at - (told[index - 1]?.at ?? 0)).toBeGreaterThanOrEqual(WINDOW)
    })
    for (const span of spans) {
      const named = naming(told, span)
      const length = span.end - span.start
      // At most once; never before the bound; and a hold that stands past the bound and the window, exactly once.
      expect(named.length).toBeLessThanOrEqual(1)
      if (length < AFTER) expect(named.length).toBe(0)
      if (length > AFTER + WINDOW) expect(named.length).toBe(1)
      for (const notice of named) {
        expect(notice.at).toBeGreaterThanOrEqual(span.start + AFTER)
        expect(notice.at).toBeLessThanOrEqual(span.start + AFTER + WINDOW)
      }
    }
    // Every child named in a notice is named during one of its holds: no notice for a hold that ended.
    for (const notice of told) for (const child of children.filter((each) => notice.text.includes(each)))
      expect(spans.some((span) => span.child === child && notice.at >= span.start + AFTER && notice.at < span.end)).toBe(true)
    // The facts and choices, and no login's label, address or account id.
    for (const notice of told) {
      expect(notice.text).toContain("sim/sim-model")
      expect(notice.text).toContain("pool_available")
      expect(notice.text).toContain("resumes by itself")
      for (const secret of [LABEL, EMAIL, ACCOUNT]) expect(notice.text).not.toContain(secret)
    }
  }),
)

seeded("a lone hold is told once, at the bound; the child stopped after it is told nothing more", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, children, told, ctxs } = yield* boot(seed, { start: PIN, nested: seed % 2 === 1 }, () => [{ ms: 3_600_000, step: 20_000 + seed * 1_000 }], 1)
    const child = children[0] ?? ""
    yield* world.prompt(child, "turn 0")
    yield* world.advance(AFTER + 5_000)
    expect(told.length).toBe(1)
    expect(told[0]?.text).toContain(child)
    yield* Effect.forEach(ctxs, (ctx) => ctx.session.stop({ sessionID: SessionID.make(child) }).pipe(Effect.ignore), { discard: true })
    yield* world.advance(30 * 60_000)
    expect(told.length).toBe(1)
  }),
)

seeded("a child stopped before the bound, or held over the Sabbath, or whose parent is gone: no notice, no failure", ({ seed, expect }) =>
  Effect.gen(function* () {
    const stopped = yield* boot(seed, { start: PIN, nested: false }, () => [{ ms: 3_600_000, step: 30_000 }], 1)
    yield* stopped.world.prompt(stopped.children[0] ?? "", "turn 0")
    yield* stopped.world.advance(AFTER / 2)
    yield* Effect.forEach(stopped.ctxs, (ctx) => ctx.session.stop({ sessionID: SessionID.make(stopped.children[0] ?? "") }).pipe(Effect.ignore), { discard: true })
    yield* stopped.world.advance(10 * 60_000)
    expect(stopped.told.length).toBe(0)
    const resting = yield* boot(seed, { start: SABBATH, nested: false }, () => [{ ms: 3_600_000, step: 30_000 }], 2)
    yield* Effect.forEach(resting.children, (child) => resting.world.prompt(child, "turn 0"), { discard: true })
    yield* resting.world.advance(30 * 60_000)
    expect(resting.told.length).toBe(0)
    const orphan = yield* boot(seed, { start: PIN, nested: true }, () => [{ ms: 3_600_000, step: 30_000 }], 1)
    yield* orphan.world.prompt(orphan.children[0] ?? "", "turn 0")
    yield* orphan.world.advance(AFTER / 2)
    yield* orphan.world.remove(orphan.parent)
    yield* orphan.world.advance(10 * 60_000)
    expect(orphan.told.length).toBe(0)
  }),
)
