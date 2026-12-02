// The reviews model on memory doubles, one storage operation at a time: the
// plugin's storage is a map whose every operation counts, and a test can stop
// a run before its k-th operation to run something else there (a retry, a
// reconciler pass), or to crash it (its fiber interrupted, then a new copy of
// the plugin over the same storage and machine: a restart). The clock is the
// test clock, set forwards and backwards at will.
//
// - Identities: worlds of a lost counter, a store rebuilt empty or restored
//   to an earlier copy, a clock set back or forwards, with and without a
//   restart. No review id names two calls' reviews, and no id or generation
//   shares an identity with another.
// - The sweep: a call's expired tombstone swept while the call is retried,
//   each interrupting the other at every storage operation, and each crashed
//   there before a restart. The call never gets two reviews.
// - The prune: the newest review of a series pruned while two (and three)
//   revisions of it are requested, in every order, stopped at every pair of
//   operations. At most one revision is ever acknowledged; it keeps its open
//   series and its staged files; none is acknowledged after the close, whose
//   head stays closed for good.
import { expect } from "bun:test"
import { Clock, Context, Deferred, Effect, Fiber, Layer, Match, Option, Queue, Result, Schema } from "effect"
import { Digest } from "effect/crypto"
import { TestClock } from "effect/testing"
import * as Model from "@dotfiles/opencode-leaf/model"
import * as OpenCodeCourier from "@dotfiles/opencode-leaf/opencode/courier"
import * as OpenCodeStore from "@dotfiles/opencode-leaf/opencode/store"
import { identityOf, Review } from "@dotfiles/opencode-leaf/review"
import { Launcher, Spool } from "@dotfiles/opencode-leaf/service"
import { simulationBudget } from "../../sim/budget.ts"
import * as Seed from "../../sim/seed.ts"
import { leafOf, leafWrites, machine, type Machine, randomOf, resultJson, sourcesOf, spoolOf, stagedOf } from "./drive.ts"
import { runReconciler } from "./server.ts"

const T0 = Date.UTC(2026, 0, 1)
const HOUR = 60 * 60 * 1_000
const DAY = 24 * HOUR
const YEAR = 365 * DAY

/** The plugin's storage: its rows, how many operations ran, and the operation a test stops a run before. */
interface Db {
  readonly rows: Map<string, Schema.Json>
  ops: number
  trap: Option.Option<{ readonly at: number; readonly run: Effect.Effect<void> }>
}

const db = (): Db => ({ rows: new Map(), ops: 0, trap: Option.none() })

const Revised = Schema.Struct({ rev: Schema.Int })
const revOf = (value: Option.Option<Schema.Json>) =>
  Option.match(Option.flatMap(value, Schema.decodeUnknownOption(Revised)), { onNone: () => 0, onSome: (found) => found.rev })

/** Counts one operation of `d`'s storage or of the machine's spool; the trap set for it runs first. */
const tick = (d: Db) =>
  Effect.suspend(() => {
    d.ops += 1
    const due = Option.filter(d.trap, (trap) => trap.at === d.ops)
    if (Option.isNone(due)) return Effect.void
    d.trap = Option.none()
    return due.value.run
  })

/** The machine's spool, each operation counted with the storage's. */
const countedSpool = (m: Machine, d: Db) =>
  Layer.effect(
    Spool,
    Effect.map(Spool, (inner) =>
      Spool.of({
        ...inner,
        stage: (staging) => tick(d).pipe(Effect.andThen(inner.stage(staging))),
        staged: (id) => tick(d).pipe(Effect.andThen(inner.staged(id))),
        result: (id, generation) => tick(d).pipe(Effect.andThen(inner.result(id, generation))),
        ended: (id, generation) => tick(d).pipe(Effect.andThen(inner.ended(id, generation))),
        snapshot: (id, series, kind) => tick(d).pipe(Effect.andThen(inner.snapshot(id, series, kind))),
        discard: (id, series) => tick(d).pipe(Effect.andThen(inner.discard(id, series))),
      }),
    ),
  ).pipe(Layer.provide(spoolOf(m)))

/** The host's storage contract (packages/plugin/src/effect/storage.ts) over `d`, each operation counted first. */
const storageOf = (d: Db): OpenCodeStore.Storage => {
  const before = tick(d)
  return {
    get: (key) => before.pipe(Effect.andThen(Effect.sync(() => d.rows.get(key)))),
    setIf: (key, value, rev) =>
      before.pipe(
        Effect.andThen(
          Effect.sync(() => {
            const fits = Option.match(Option.fromUndefinedOr(rev), { onNone: () => !d.rows.has(key), onSome: (want) => revOf(Option.fromUndefinedOr(d.rows.get(key))) === want })
            if (fits) d.rows.set(key, value)
            return fits
          }),
        ),
      ),
    remove: (key) => before.pipe(Effect.andThen(Effect.sync(() => void d.rows.delete(key)))),
    scan: ({ prefix, after, limit }) =>
      before.pipe(
        Effect.andThen(
          Effect.sync(() => {
            const from = Option.fromUndefinedOr(after)
            const keys = d.rows
              .keys()
              .filter((key) => key.startsWith(prefix) && Option.match(from, { onNone: () => true, onSome: (last) => key > last }))
              .toArray()
              .toSorted()
            const page = keys.slice(0, limit ?? keys.length)
            const entries = page.map((key) => ({ key }))
            return Option.match(Option.filter(Option.fromUndefinedOr(page.at(-1)), () => page.length < keys.length), { onNone: () => ({ entries }), onSome: (next) => ({ entries, next }) })
          }),
        ),
      ),
  }
}

const host: OpenCodeCourier.Host = {
  get: () => Effect.succeed({ location: { directory: "/work" }, time: {} }),
  synthetic: () => Effect.void,
}

const launcher = Layer.succeed(Launcher, Launcher.of({ manual: (id, generation) => Model.commandOf(["bun", "open.ts", id, generation]) }))

/** A copy of the plugin's model over `d` and `m`: a restart is a new one. */
const copy = (m: Machine, d: Db, courier: OpenCodeCourier.Host = host, wake = Effect.void) =>
  Layer.build(Model.layerNotifying(wake).pipe(Layer.provideMerge(Layer.mergeAll(OpenCodeStore.layer(storageOf(d)), OpenCodeCourier.layer(courier), countedSpool(m, d), sourcesOf(m), leafOf(m), launcher, Digest.layerWebCrypto).pipe(Layer.provideMerge(randomOf(m)))))).pipe(
    Effect.map((context) => Context.get(context, Model.LeafReviews)),
  )

const callOf = (n: number): Model.Call => ({ sessionID: "ses_A", messageID: `msg_${n}`, callID: `call_${n}` })
const plan = (path: string, revises?: string): Model.Ask => ({ kind: "plan", path, revises: Option.fromUndefinedOr(revises) })

/** What a request answered: the review id of its receipt, or the refusal's code. */
const answer = (reviews: Model.LeafReviews["Service"], n: number, ask: Model.Ask) =>
  Effect.result(reviews.request(callOf(n), ask)).pipe(
    Effect.map(
      Result.match({
        onSuccess: (receipt) => ({ id: Option.some(receipt.reviewId), refused: "" }),
        onFailure: (refused) => ({ id: Option.none<string>(), refused: refused.code }),
      }),
    ),
  )

const LOSSES = ["none", "counter", "store", "restore"] as const
const STEPS = [-10 * YEAR, -HOUR, 0, HOUR, 10 * YEAR] as const

/** One identity world: three reviews, a loss, a clock step, maybe a restart, then retries and three new calls. */
const identityWorld = (loss: (typeof LOSSES)[number], step: number, restart: boolean) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(T0)
    const m = machine()
    const d = db()
    let reviews = yield* copy(m, d)
    for (const path of ["a.md", "b.md", "c.md", "d.md", "e.md", "f.md"]) m.files.set(path, `# ${path}\n`)
    const made: Array<{ readonly call: number; readonly id: string }> = []
    const ask = (n: number, path: string) => Effect.map(answer(reviews, n, plan(path)), (got) => Option.map(got.id, (id) => made.push({ call: n, id })))
    yield* ask(1, "a.md")
    const earlier = new Map(d.rows)
    yield* ask(2, "b.md")
    yield* ask(3, "c.md")
    if (loss === "counter") for (const key of d.rows.keys()) if (key.startsWith("mint:")) d.rows.delete(key)
    if (loss === "store") d.rows.clear()
    if (loss === "restore") {
      d.rows.clear()
      for (const [key, value] of earlier) d.rows.set(key, value)
    }
    yield* TestClock.setTime(T0 + step)
    if (restart) reviews = yield* copy(m, d)
    for (const [n, path] of [[1, "a.md"], [2, "b.md"], [3, "c.md"], [4, "d.md"], [5, "e.md"], [6, "f.md"]] as const) yield* ask(n, path)
    // A review id answers one call only; ids and generations never share an identity.
    const callsOf = new Map<string, Set<number>>()
    for (const each of made) callsOf.set(each.id, (callsOf.get(each.id) ?? new Set()).add(each.call))
    const shared = callsOf
      .entries()
      .filter(([, calls]) => calls.size > 1)
      .map(([id, calls]) => `${id}: calls ${[...calls].join(",")}`)
      .toArray()
    const generationsOf = new Map<string, Set<string>>()
    for (const each of m.log) generationsOf.set(each.generation, (generationsOf.get(each.generation) ?? new Set()).add(each.id))
    const reused = generationsOf
      .entries()
      .filter(([, ids]) => ids.size > 1)
      .map(([generation]) => generation)
      .toArray()
    const names = [...new Set([...made.map((each) => each.id), ...m.log.map((each) => each.id), ...generationsOf.keys()])]
    const identities = names.flatMap((name) => Option.toArray(Option.map(identityOf(name), (each) => `${each.epoch}:${each.count}`)))
    return { shared, reused, sameIdentity: identities.length - new Set(identities).size, staged: m.log.length }
  }).pipe(Effect.scoped)

Seed.simulationTest(
  "no two things share an identity, whatever is lost of the store, wherever the clock is set, with or without a restart",
  Effect.gen(function* () {
    let worlds = 0
    for (const loss of LOSSES)
      for (const step of STEPS)
        for (const restart of [false, true]) {
          const seen = yield* identityWorld(loss, step, restart)
          worlds += 1
          expect({ loss, step, restart, shared: seen.shared, reused: seen.reused, sameIdentity: seen.sameIdentity }).toEqual({ loss, step, restart, shared: [], reused: [], sameIdentity: 0 })
          // Every world staged its new calls: the property is not vacuous.
          expect(seen.staged).toBeGreaterThanOrEqual(6)
        }
    expect(worlds).toBe(LOSSES.length * STEPS.length * 2)
  }).pipe(Effect.provide(TestClock.layer())),
)

/** A call whose only review was answered, pruned with its series, and whose tombstone is past its time: ready to sweep. */
const expired = Effect.gen(function* () {
  yield* TestClock.setTime(T0)
  const m = machine()
  const d = db()
  m.files.set("a.md", "# a\n")
  const reviews = yield* copy(m, d)
  const first = yield* Effect.fromOption((yield* answer(reviews, 1, plan("a.md"))).id)
  yield* leafWrites(m, first, resultJson("approve"))
  yield* reviews.reconcile
  yield* TestClock.setTime(T0 + Model.SERIES_RETAIN_MS + 2 * DAY)
  yield* reviews.reconcile
  yield* TestClock.setTime(T0 + Model.SERIES_RETAIN_MS + Model.TOMBSTONE_MS + 4 * DAY)
  return { m, d, reviews, first }
})

const RUNS = ["sweep", "retry"] as const
const OTHER = { sweep: "retry", retry: "sweep" } as const
const WAYS = ["interleaved", "crashed"] as const

/**
 * One sweep world: run `first` and stop it before its storage operation `at`; there either run the other one whole
 * (`interleaved`) or crash it (`crashed`: then a new copy runs the other one, and its own pass). Then the call twice more.
 * Every review the call was answered with after its first review was pruned.
 */
const sweepWorld = (first: (typeof RUNS)[number], way: (typeof WAYS)[number], at: number) =>
  Effect.gen(function* () {
    const { m, d, reviews } = yield* expired
    const answers: Array<string> = []
    const retry = (on: Model.LeafReviews["Service"]) => Effect.map(answer(on, 1, plan("a.md")), (got) => void answers.push(Option.getOrElse(got.id, () => `refused ${got.refused}`)))
    const run = (which: (typeof RUNS)[number], on: Model.LeafReviews["Service"]) =>
      Match.value(which).pipe(
        Match.when("sweep", () => Effect.asVoid(on.reconcile)),
        Match.orElse(() => retry(on)),
      )
    const other = OTHER[first]
    d.ops = 0
    if (way === "interleaved") {
      d.trap = Option.some({ at, run: run(other, reviews) })
      yield* run(first, reviews)
      // Past its last operation the trap never fired: the other runs after it.
      if (Option.isSome(d.trap)) {
        d.trap = Option.none()
        yield* run(other, reviews)
      }
    } else {
      const reached = yield* Deferred.make<boolean>()
      d.trap = Option.some({ at, run: Deferred.succeed(reached, true).pipe(Effect.andThen(Effect.never)) })
      const fiber = yield* Effect.forkChild(run(first, reviews))
      yield* Effect.raceFirst(Deferred.await(reached), Fiber.await(fiber))
      yield* Fiber.interrupt(fiber)
      d.trap = Option.none()
      const again = yield* copy(m, d)
      yield* run(other, again)
      yield* run(first, again)
    }
    const last = yield* copy(m, d)
    yield* retry(last)
    yield* retry(last)
    return { answers, ops: d.ops }
  }).pipe(Effect.scoped)

Seed.simulationTest(
  "a call's tombstone swept while the call is retried, each stopped at every storage operation of the other or crashed there: the call never gets two reviews",
  Effect.gen(function* () {
    let worlds = 0
    for (const first of RUNS) {
      // How many storage operations `first` runs alone: every place it can be stopped, and one past its end.
      const alone = yield* Effect.gen(function* () {
        const { d, reviews } = yield* expired
        d.ops = 0
        yield* Match.value(first).pipe(
          Match.when("sweep", () => Effect.asVoid(reviews.reconcile)),
          Match.orElse(() => Effect.asVoid(Effect.result(reviews.request(callOf(1), plan("a.md"))))),
        )
        return d.ops
      }).pipe(Effect.scoped)
      expect(alone).toBeGreaterThan(2)
      for (const way of WAYS)
        for (let at = 1; at <= alone + 1; at += 1) {
          const { answers } = yield* sweepWorld(first, way, at)
          worlds += 1
          const reviewsMade = new Set(answers.filter((each) => each.startsWith("lr_")))
          expect({ first, way, at, reviewsMade: reviewsMade.size, refused: answers.filter((each) => !each.startsWith("lr_")) }).toEqual({ first, way, at, reviewsMade: 1, refused: [] })
        }
    }
    expect(worlds).toBeGreaterThan(8)
  }).pipe(Effect.provide(TestClock.layer())),
  simulationBudget(180_000),
)

/** A plan series whose one review was answered and is due for its prune: the newest of its series, past thirty days. */
const due = Effect.gen(function* () {
  yield* TestClock.setTime(T0)
  const m = machine()
  const d = db()
  m.files.set("a.md", "# a\n")
  const reviews = yield* copy(m, d)
  const first = yield* Effect.fromOption((yield* answer(reviews, 1, plan("a.md"))).id)
  yield* leafWrites(m, first, resultJson("request_changes"))
  yield* reviews.reconcile
  yield* TestClock.setTime(T0 + Model.SERIES_RETAIN_MS + 2 * DAY)
  m.files.set("a.md", "# a, fixed\n")
  return { m, d, reviews, first }
})

/** Every order of `items`. */
const permutations = <A>(items: ReadonlyArray<A>): ReadonlyArray<ReadonlyArray<A>> =>
  Match.value(items.length <= 1).pipe(
    Match.when(true, () => [items]),
    Match.orElse(() => items.flatMap((item, at) => permutations(items.filter((_, other) => other !== at)).map((rest) => [item, ...rest]))),
  )

/**
 * Runs `runs[0]` and stops it before its own operation `stops[0]` to run the rest there the same way (`runs[1]` stopped at
 * `stops[1]`, …); the last of `runs` and any past the stops run whole, one after another. A stop past a run's last
 * operation runs the rest after it.
 */
const nested = (d: Db, runs: ReadonlyArray<Effect.Effect<void>>, stops: ReadonlyArray<number>): Effect.Effect<void> =>
  Match.value(runs.length <= 1 || stops.length === 0).pipe(
    Match.when(true, () => Effect.forEach(runs, (each) => each, { discard: true })),
    Match.orElse(() =>
      Effect.gen(function* () {
        const rest = nested(d, runs.slice(1), stops.slice(1))
        d.trap = Option.some({ at: d.ops + (stops[0] ?? 1), run: rest })
        yield* runs[0] ?? Effect.void
        // Its stop never came: the trap is still its own (an inner run clears its own before it returns).
        if (Option.isSome(d.trap)) {
          d.trap = Option.none()
          yield* rest
        }
      }),
    ),
  )

const PRUNE = "prune"
/** Another copy's pass (another location of the same server, sharing the store): a second prune of the same review. */
const PASS = "pass"
type Actor = typeof PRUNE | typeof PASS | number

/**
 * One prune world: the review due for its prune, then the prune and the revisions of it (calls `calls`) in `order`,
 * nested at `stops`; then a pass, and every revision's call once more. What each call was answered, both times.
 */
const pruneWorld = (order: ReadonlyArray<Actor>, stops: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    const { m, d, reviews, first: prior } = yield* due
    const other = yield* copy(m, d)
    const answers = new Map<number, Array<string>>()
    const revise = (n: number) =>
      answer(reviews, n, plan("a.md", prior)).pipe(Effect.map((got) => void answers.set(n, [...(answers.get(n) ?? []), Option.getOrElse(got.id, () => `refused ${got.refused}`)])))
    const runOf = (actor: Actor) =>
      Match.value(actor).pipe(
        Match.when(PRUNE, () => Effect.asVoid(reviews.reconcile)),
        Match.when(PASS, () => Effect.asVoid(other.reconcile)),
        Match.orElse((n) => revise(n)),
      )
    d.ops = 0
    yield* nested(d, order.map(runOf), stops)
    d.trap = Option.none()
    yield* reviews.reconcile
    const calls = order.filter((actor): actor is number => actor !== PRUNE && actor !== PASS)
    yield* Effect.forEach(calls, revise, { discard: true })
    const head = Schema.decodeUnknownOption(Schema.Struct({ value: Schema.Struct({ latest: Schema.String, closed: Schema.optionalKey(Schema.Boolean) }) }))(d.rows.get(`series:${prior}`))
    const acknowledged = [...new Set([...answers.values()].flat().filter((each) => each.startsWith("lr_")))]
    return {
      order: order.join(","),
      stops: stops.join(","),
      // At most one revision of the one review is ever acknowledged, first answer or retry.
      acknowledged: acknowledged.length <= 1,
      // The one acknowledged is the open head's newest, its files staged, and every answer its call got names it.
      kept: acknowledged.every((id) => {
        const held = Option.fromUndefinedOr(m.reviews.get(id))
        const owner = [...answers.values()].filter((each) => each.includes(id))
        return (
          Option.exists(head, (found) => found.value.latest === id && found.value.closed !== true) &&
          Option.exists(held, (each) => Option.isSome(stagedOf(m, each))) &&
          owner.length === 1 &&
          owner.every((each) => each.every((one) => one === id))
        )
      }),
      // None acknowledged once the prune closed the series: the head is then closed for good, naming the pruned review.
      closedForGood: acknowledged.length > 0 || Option.exists(head, (found) => found.value.closed === true && found.value.latest === prior),
      any: acknowledged.length,
    }
  }).pipe(Effect.scoped)

/** How many storage and spool operations `actor` runs alone on a review due for its prune: every place it can be stopped. */
const opsAlone = (actor: Actor) =>
  Effect.gen(function* () {
    const { d, reviews, first: prior } = yield* due
    d.ops = 0
    yield* Match.value(actor).pipe(
      Match.when(PRUNE, () => Effect.asVoid(reviews.reconcile)),
      Match.when(PASS, () => Effect.asVoid(reviews.reconcile)),
      Match.orElse((n) => Effect.asVoid(Effect.result(reviews.request(callOf(n), plan("a.md", prior))))),
    )
    return d.ops
  }).pipe(Effect.scoped)

/** Every order of the prune and `revisions` revisions, the first two runs stopped at every pair of their operations (and one past). */
const pruneRaces = (revisions: number, passes: ReadonlyArray<Actor> = [PRUNE]) =>
  Effect.gen(function* () {
    const actors: ReadonlyArray<Actor> = [...passes, ...Array.from({ length: revisions }, (_, at) => at + 2)]
    const reach = Math.max(yield* opsAlone(PRUNE), yield* opsAlone(2)) + 1
    expect(reach).toBeGreaterThan(3)
    const outcomes = { worlds: 0, acknowledged: 0, refusedAll: 0 }
    for (const order of permutations(actors))
      for (let a = 1; a <= reach; a += 1)
        for (let b = 1; b <= reach; b += 1) {
          const outcome = yield* pruneWorld(order, [a, b])
          outcomes.worlds += 1
          if (outcome.any > 0) outcomes.acknowledged += 1
          else outcomes.refusedAll += 1
          expect(outcome).toEqual({ order: outcome.order, stops: outcome.stops, acknowledged: true, kept: true, closedForGood: true, any: outcome.any })
        }
    // Some worlds acknowledge a revision (it came before the close) and some refuse every one: the laws are not vacuous.
    expect([outcomes.worlds, outcomes.acknowledged > 0, outcomes.refusedAll > 0]).toEqual([permutations(actors).length * reach * reach, true, true])
  })

Seed.simulationTest(
  "the newest review pruned while two revisions of it are requested, in every order, the first two stopped at every pair of their operations: at most one revision is ever acknowledged, it keeps its open series and files, and none after the close",
  pruneRaces(2).pipe(Effect.provide(TestClock.layer())),
  simulationBudget(180_000),
)

Seed.simulationTest(
  "the same with three revisions: at most one is ever acknowledged",
  pruneRaces(3).pipe(Effect.provide(TestClock.layer())),
  simulationBudget(240_000),
)

/**
 * A first request crashed before its operation `at`, refused by the next pass once `STAGING_MS` passed, then the call
 * retried (its refusal names the review) and that review revised. Whether the crash left the series with no head, and
 * what the revision was answered.
 */
const unfinishedWorld = (at: number) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(T0)
    const m = machine()
    const d = db()
    m.files.set("a.md", "# a\n")
    const reviews = yield* copy(m, d)
    const reached = yield* Deferred.make<boolean>()
    d.ops = 0
    d.trap = Option.some({ at, run: Deferred.succeed(reached, true).pipe(Effect.andThen(Effect.never)) })
    const fiber = yield* Effect.forkChild(Effect.result(reviews.request(callOf(1), plan("a.md"))))
    yield* Effect.raceFirst(Deferred.await(reached), Effect.asVoid(Fiber.await(fiber)))
    yield* Fiber.interrupt(fiber)
    d.trap = Option.none()
    yield* TestClock.adjust(Model.STAGING_MS + 1)
    const again = yield* copy(m, d)
    yield* again.reconcile
    const refused = yield* Effect.flip(again.request(callOf(1), plan("a.md"))).pipe(Effect.option)
    const named = Option.flatMap(refused, (each) => Option.fromUndefinedOr(each.reviewId))
    const headless = Option.exists(named, (id) => !d.rows.has(`series:${id}`))
    m.files.set("a.md", "# a, fixed\n")
    const revised = yield* Option.match(named, { onNone: () => Effect.succeed({ id: Option.none<string>(), refused: "none named" }), onSome: (id) => answer(again, 2, plan("a.md", id)) })
    return { headless, revised: Option.getOrElse(revised.id, () => `refused ${revised.refused}`) }
  }).pipe(Effect.scoped)

Seed.simulationTest(
  "a review whose first request never finished (crashed before its series had a head, then refused): a revision of it is refused, and makes no head",
  Effect.gen(function* () {
    let headless = 0
    for (let at = 1; at <= 12; at += 1) {
      const world = yield* unfinishedWorld(at)
      if (!world.headless) continue
      headless += 1
      expect({ at, revised: world.revised }).toEqual({ at, revised: "refused conflict" })
    }
    expect(headless).toBeGreaterThan(0)
  }).pipe(Effect.provide(TestClock.layer())),
)

Seed.simulationTest(
  "the same with two copies' passes pruning the review and two revisions: at most one is ever acknowledged",
  pruneRaces(2, [PRUNE, PASS]).pipe(Effect.provide(TestClock.layer())),
  simulationBudget(240_000),
)

const RecordedReview = Schema.Struct({ value: Review })
const readPhases = (d: Db) =>
  [...d.rows.values()].flatMap((raw) => Option.toArray(Schema.decodeUnknownOption(RecordedReview)(raw))).map(({ value }) => value.phase._tag)

/** The requester runs without any worker, and dies at each external operation. */
const interruptedRequest = (at: number, age: number) =>
  Effect.scoped(Effect.gen(function* () {
    yield* TestClock.setTime(T0)
    const m = machine()
    const d = db()
    m.files.set("a.md", "# a\n")
    const first = yield* copy(m, d)
    const parked = yield* Deferred.make<void>()
    d.trap = Option.some({ at, run: Deferred.succeed(parked, void 0).pipe(Effect.andThen(Effect.never)) })
    const call = first.request(callOf(1), plan("a.md"))
    const fiber = yield* Effect.forkChild(call)
    yield* Effect.raceFirst(Deferred.await(parked), Effect.asVoid(Fiber.await(fiber)))
    yield* Fiber.interrupt(fiber)
    const exit = yield* Fiber.await(fiber)
    d.trap = Option.none()
    const claimed = [...d.rows.keys()].some((key) => key.startsWith(OpenCodeStore.CALL))
    const phase = readPhases(d)
    yield* TestClock.setTime(T0 + age)
    const again = yield* copy(m, d)
    // No `reconcile`, not even on activation: enforce age at the command itself.
    const retried = yield* Effect.result(again.request(callOf(1), plan("a.md")))
    const shouldExpire = claimed && phase.includes("Staging") && age >= 600_000
    expect({ at, age, phase, refused: Result.isFailure(retried) }).toEqual({ at, age, phase, refused: shouldExpire })
    if (Result.isFailure(retried)) expect(retried.failure.message).toContain("the request stopped before its files were staged")
    if (Result.isSuccess(retried) && exit._tag === "Success") expect(retried.success).toEqual(exit.value)
    return { claimed, phase }
  }))

Seed.simulationTest(
  "a retry enforces staging age without a reconciler after every crash point, but replays any accepted answer",
  Effect.gen(function* () {
    const ages = [-HOUR, 599_999, 600_000, 2 * HOUR, 8 * DAY]
    for (const age of ages) {
      const seen = []
      for (let at = 1; at <= 16; at += 1) seen.push(yield* interruptedRequest(at, age))
      expect(seen.some(({ claimed, phase }) => claimed && phase.includes("Staging"))).toBe(true)
      expect(seen.some(({ phase }) => phase.includes("Pending"))).toBe(true)
      expect(seen.some(({ claimed, phase }) => !claimed && phase.includes("Staging"))).toBe(true)
    }
  }).pipe(Effect.provide(TestClock.layer())),
)

Seed.simulationTest(
  "a first acceptance rechecks the deadline after the spool returns, without a reconciler",
  Effect.scoped(Effect.gen(function* () {
    yield* TestClock.setTime(T0)
    const m = machine()
    m.files.set("a.md", "# a\n")
    const d = db()
    const model = yield* copy(m, d)
    const call = Effect.result(model.request(callOf(1), plan("a.md")))
    // Stop just before staging, after a timely initial age check and before the final acceptance decision.
    d.trap = Option.some({ at: 10, run: TestClock.setTime(T0 + 600_000) })
    const result = yield* call
    expect(Result.isFailure(result)).toBe(true)
    expect(readPhases(d)).toEqual(["Refused"])
    expect(m.reviews.size).toBe(1)
  })).pipe(Effect.provide(TestClock.layer())),
)

Seed.simulationTest(
  "the first durable write wakes an idle worker even when the claimant is still hung before staging or is interrupted there",
  Effect.gen(function* () {
    for (const crash of [false, true]) {
      yield* Effect.scoped(Effect.gen(function* () {
        yield* TestClock.setTime(T0)
        const m = machine()
        m.files.set("a.md", "# a\n")
        const d = db()
        const notify = yield* Queue.sliding<void>(1)
        const sleeping = yield* Deferred.make<void>()
        const claimed = yield* Deferred.make<void>()
        // Independent connections: hold only the claimant, never a worker's read.
        const writer = yield* copy(m, d, host, Queue.offer(notify, void 0).pipe(Effect.asVoid))
        const worker = yield* copy(m, { ...db(), rows: d.rows })
        const wake = Deferred.succeed(sleeping, void 0).pipe(Effect.andThen(Queue.take(notify)))
        yield* Effect.forkScoped(runReconciler(worker, HOUR, wake))
        yield* Deferred.await(sleeping)
        d.trap = Option.some({ at: 8, run: Deferred.succeed(claimed, void 0).pipe(Effect.andThen(Effect.never)) })
        const submission = yield* Effect.forkChild(writer.request(callOf(1), plan("a.md")))
        yield* Deferred.await(claimed)
        if (crash) yield* Fiber.interrupt(submission)
        yield* TestClock.adjust(599_999)
        expect([crash, readPhases(d), m.reviews.size]).toEqual([crash, ["Staging"], 0])
        yield* TestClock.adjust(1)
        expect([crash, readPhases(d), m.reviews.size]).toEqual([crash, ["Refused"], 0])
      }))
    }
  }).pipe(Effect.provide(TestClock.layer())),
)

Seed.simulationTest(
  "an idle worker re-reads wall time after a clock step and discovers work another copy left without a nudge",
  TestClock.testClockWith((elapsed) =>
    Effect.scoped(Effect.gen(function* () {
      yield* elapsed.setTime(T0)
      let wallStep = 0
      const wall: Clock.Clock = {
        ...elapsed,
        currentTimeMillisUnsafe: () => elapsed.currentTimeMillisUnsafe() + wallStep,
        currentTimeMillis: elapsed.currentTimeMillis.pipe(Effect.map((ms) => ms + wallStep)),
      }
      yield* Effect.gen(function* () {
        const m = machine()
        m.files.set("a.md", "# a\n")
        const d = db()
        const writer = yield* copy(m, d)
        const worker = yield* copy(m, d)
        const sleeping = yield* Deferred.make<void>()
        const noNudge = Deferred.succeed(sleeping, void 0).pipe(Effect.andThen(Effect.never))
        yield* Effect.forkScoped(runReconciler(worker, HOUR, noNudge))
        yield* Deferred.await(sleeping)
        m.stageFails = true
        expect(Result.isFailure(yield* Effect.result(writer.request(callOf(1), plan("a.md"))))).toBe(true)
        expect(readPhases(d)).toEqual(["Staging"])
        // An elapsed timer cannot fire on this wall step; no storage change or tool event wakes the worker.
        wallStep += 2 * HOUR
        yield* elapsed.adjust(HOUR)
        expect(readPhases(d)).toEqual(["Refused"])
        wallStep -= 4 * HOUR
        yield* elapsed.adjust(HOUR)
        expect(readPhases(d)).toEqual(["Refused"])
        wallStep += 31 * DAY
        yield* elapsed.adjust(HOUR)
        expect(readPhases(d)).toEqual([])
        wallStep += 91 * DAY
        yield* elapsed.adjust(HOUR)
        const CallPhase = Schema.Struct({ value: Schema.Struct({ state: Schema.Struct({ _tag: Schema.String }) }) })
        const call = [...d.rows.values()].flatMap((raw) => Option.toArray(Schema.decodeUnknownOption(CallPhase)(raw)))
        expect(call.map(({ value }) => value.state._tag)).toEqual(["Swept"])
      }).pipe(Effect.provideService(Clock.Clock, wall))
    })),
  ).pipe(Effect.provide(TestClock.layer())),
)

Seed.simulationTest(
  "distinct settlements survive the inbox's id dedupe across copies, restart, and repeated clock readings",
  Effect.scoped(Effect.gen(function* () {
    const d = db()
    const m = machine()
    m.files.set("a.md", "# a\n")
    const inbox = new Map<string, OpenCodeCourier.Synthetic>()
    const attempts: Array<OpenCodeCourier.Synthetic> = []
    const courier: OpenCodeCourier.Host = {
      ...host,
      synthetic: (letter) => Effect.gen(function* () {
        attempts.push(letter)
        if (inbox.has(letter.id)) return
        inbox.set(letter.id, letter)
        // The host admitted it but the success response was lost.
        return yield* Effect.fail("inbox response lost")
      }),
    }
    const first = yield* copy(m, d, courier)
    const second = yield* copy(m, d, courier)
    const ids: Array<string> = []
    for (const [call, time, reviews] of [[1, T0, first], [2, T0 - HOUR, first], [3, T0, second], [4, T0, first], [5, T0, second]] as const) {
      yield* TestClock.setTime(time)
      const receipt = yield* reviews.request(callOf(call), plan("a.md"))
      ids.push(receipt.reviewId)
      yield* leafWrites(m, receipt.reviewId, resultJson("approve"))
      yield* reviews.reconcile
      // A new copy retries every unacknowledged admission using its stored message id.
      const restart = yield* copy(m, d, courier)
      yield* restart.reconcile
    }
    expect([...inbox.values()].map((letter) => letter.metadata.reviewId)).toEqual(ids)
    for (const [key, letter] of inbox) {
      expect(key).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
      expect(attempts.filter((attempt) => attempt.metadata.reviewId === letter.metadata.reviewId)).toEqual([letter, letter])
    }
  })).pipe(Effect.provide(TestClock.layer())),
)
