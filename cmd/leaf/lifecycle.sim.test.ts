// The review lifecycle as a model: requests, stagings, Leaf windows (several
// open at once, each bound to the generation it was opened on), retries with
// the same or changed bytes, revisions, verdicts written by any open window,
// expiry, prune of whichever reviews ended long enough ago, a whole series and
// its tombstones forgotten, restart, a store rebuilt empty, and archive, in any
// order. Invariants: a delivered verdict was written by a window opened on the
// generation its review had live, for the bytes that review recorded; at most
// one verdict per staging; an approval never reaches a staging no window was
// opened on; no two things ever share an identity (a review id is one call's
// one review for all time, a generation one review's). Beside it, the round-3
// verifier's late-reviewer probe as a named case and the stale verdict (bytes
// changed under a review). The retry contract's every cell in every retry
// order is `retry-orders.sim.test.ts`.
import { expect as bunExpect } from "bun:test"
import { Effect, Match, Option, Schema } from "effect"
import { LAUNCH_RESULT_MS } from "@dotfiles/opencode-leaf/review"
import { RETAIN_MS, SERIES_RETAIN_MS, TOMBSTONE_MS } from "@dotfiles/opencode-leaf/model"
import { below, generator } from "../../sim/runtime.ts"
import * as Seed from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { leafWrites, letters, machine, plugin, resultJson, reviewIdOf, script, SYNC_MS, tamper, windowWrites, WORK } from "./drive.ts"
import { PLAN } from "./server.ts"

const { seeded } = Seed.simulationRunner("cmd/leaf/lifecycle.sim.test.ts")

const HOUR = 3_600_000
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

// The round-3 verifier's probe (late-reviewer.ts), verbatim but for its imports and its exit code, which is this
// test's assertion: a window still open when the review expires answers after the prune and a retry of the same call
// with changed bytes. Red at 1dcfe9ac (observed [["expired",null],["sent","approve"]]), green here.
Seed.simulationTest(
  "verifier r3 late-reviewer: a late ordinary verdict after expiry and prune never answers the retried call",
  Effect.gen(function* () {
    const m = machine()
    m.files.set("notes.md", "# First synthetic submission\n")
    const world = World.make({ seed: 77412, script })
    const leaf = plugin(m)
    yield* world.load(leaf, { directory: WORK, options: { intervalMs: HOUR } })
    const owner = yield* world.session(WORK, { title: "synthetic retention owner" })
    const submit = () => world.toolAgain(owner, { messageID: "msg_later", callID: "call_later" }, PLAN, { path: "notes.md" })
    const what = () => letters(world, owner).map(({ metadata }) => [metadata.outcome, metadata.verdict])
    const old = yield* submit()
    const oldId = yield* Effect.fromOption(reviewIdOf(old.output))
    // The old terminal's output destination was fixed at launch. The terminal is
    // independent of the server and only writes a result when its user answers.
    const oldTerminalFinishes = () => leafWrites(m, oldId, resultJson("approve"))
    yield* world.advance(LAUNCH_RESULT_MS + 2 * HOUR)
    yield* Effect.log("expired-open-terminal", encodeJson(what()))
    yield* world.advance(SERIES_RETAIN_MS + 2 * HOUR)
    const pruned = !m.reviews.has(oldId) && !world.storage.get(leaf.id)?.has(`review:${oldId}`)
    m.files.set("notes.md", "# Different synthetic submission\n")
    const retry = yield* submit()
    const newId = yield* Effect.fromOption(reviewIdOf(retry.output))
    const fresh = m.reviews.get(newId)?.result._tag
    yield* oldTerminalFinishes()
    yield* world.advance(HOUR)
    const observed = what()
    yield* Effect.log("late-old-verdict", encodeJson({ pruned, sameDestination: oldId === newId, fresh, launchedNewTerminal: false, observed }))
    bunExpect({ pruned, observed: observed.length }).toEqual({ pruned: true, observed: 1 })
  }),
)

seeded("bytes changed under an open review: the verdict for them is a stale verdict, never delivered as an approval", ({ seed, expect }) =>
  Effect.gen(function* () {
    const m = machine()
    m.files.set("notes.md", "# Plan\n")
    const world = World.make({ seed, script })
    yield* world.load(plugin(m), { directory: WORK, options: { intervalMs: HOUR } })
    const session = yield* world.session(WORK, { title: "root" })
    const id = yield* Effect.fromOption(reviewIdOf((yield* world.tool(session, PLAN, { path: "notes.md" })).output))
    yield* tamper(m, id, "# Something else, staged in its place\n")
    yield* leafWrites(m, id, resultJson("approve"))
    yield* world.advance(SYNC_MS)
    const said = letters(world, session).map(({ metadata, text }) => [metadata.outcome, Option.fromUndefinedOr(metadata.verdict), text.includes("not for the bytes this review recorded")])
    expect(said).toEqual([["unavailable", Option.none(), true]])
  }),
)

/** One call the model made: its session, ids, file and what it revises; the review id its first receipt named. */
interface Call {
  readonly session: string
  readonly messageID: string
  readonly callID: string
  readonly path: string
  readonly revises: Option.Option<string>
  id: Option.Option<string>
}

/** What the model run records of one window: the review it was opened on, its generation, the bytes' digest. */
interface Window {
  readonly id: string
  readonly generation: string
  readonly digest: string
}

/** What a stored review record says of its identities. */
const StoredIdentity = Schema.Struct({ value: Schema.Struct({ id: Schema.String, call: Schema.String, requestedAt: Schema.Finite, generation: Schema.String }) })

const STEPS = 24
const HISTORIES = 10
/** The events, by the draw that picks them: a window answering is drawn more often, so verdicts are many. */
const EVENTS = ["request", "revise", "retry same", "retry changed", "window", "expiry", "prune", "forget", "restart", "rebuild", "archive", "sync", "window", "window"] as const
type Event = (typeof EVENTS)[number]

/** One history on a fresh world: the model's events, then after each the invariants over every new letter. */
const history = (seed: number, random: ReturnType<typeof generator>, expect: typeof bunExpect, tally: { approvals: number; strays: number }) =>
  Effect.gen(function* () {
    const m = machine()
    const world = World.make({ seed, script })
    const leaf = plugin(m)
    yield* world.load(leaf, { directory: WORK, options: { intervalMs: HOUR } })
    const sessions = [yield* world.session(WORK, { title: "A" }), yield* world.session(WORK, { title: "B" })]
    const archived = new Set<string>()
    const calls: Array<Call> = []
    const windows = new Map<string, Window>()
    const writers = new Map<number, string>()
    const live = new Map<string, string>()
    const answered = new Set<string>()
    const seen = new Map<string, number>()
    const trail: Array<Event> = []
    const counter = { serial: 0 }

    // Identities: the call each receipted review id answers, and what each review record and generation ever was.
    const receipted = new Map<string, string>()
    const records = new Map<string, string>()
    const generations = new Map<string, string>()
    const pick = <A>(items: ReadonlyArray<A>) => Option.fromUndefinedOr(items[below(random, Math.max(1, items.length))])
    const ask = (call: Call) =>
      world
        .toolAgain(call.session, { messageID: call.messageID, callID: call.callID }, PLAN, {
          path: call.path,
          ...Option.match(call.revises, { onNone: () => ({}), onSome: (id) => ({ revises: id }) }),
        })
        .pipe(
          Effect.tap((answer) =>
            Effect.sync(() => {
              if (answer.error) return
              const id = Option.getOrElse(reviewIdOf(answer.output), () => "none")
              const who = `${call.session}/${call.messageID}/${call.callID}`
              // A receipt's id answers its own call only: never a review some other call made, before or after.
              expect({ trail: trail.join(","), id, who: receipted.get(id) ?? who }).toEqual({ trail: trail.join(","), id, who })
              receipted.set(id, who)
            }),
          ),
        )
    const fresh = (session: string, path: string, revises: Option.Option<string>) =>
      Effect.gen(function* () {
        const call: Call = { session, messageID: `msg_${calls.length}`, callID: `call_${calls.length}`, path, revises, id: Option.none() }
        calls.push(call)
        call.id = reviewIdOf((yield* ask(call)).output)
      })
    const usable = () => calls.filter((call) => !archived.has(call.session))

    const request = Effect.suspend(() => {
      const session = Option.getOrElse(pick(sessions.filter((each) => !archived.has(each))), () => sessions[0] ?? "")
      const path = `s${calls.length}.md`
      m.files.set(path, `# Series ${calls.length}\n`)
      return fresh(session, path, Option.none())
    })
    // A revision of a call's review, with changed bytes: the next round of its series (or a conflict, as the rule says).
    const revise = (step: number) =>
      Option.match(Option.filter(pick(usable()), (call) => Option.isSome(call.id)), {
        onNone: () => request,
        onSome: (base) => Effect.suspend(() => {
          m.files.set(base.path, `# ${base.path} revised at step ${step}\n`)
          return fresh(base.session, base.path, base.id)
        }),
      })
    // A retry of a call, with the same bytes or with changed ones.
    const retry = (step: number, changed: boolean) =>
      Option.match(pick(usable()), {
        onNone: () => request,
        onSome: (call) => Effect.suspend(() => {
          if (changed) m.files.set(call.path, `# ${call.path} changed at step ${step}\n`)
          return ask(call).pipe(Effect.asVoid)
        }),
      })
    // Window k of a review answers, approving: its text names it.
    const answer = Effect.suspend(() =>
      Option.match(pick([...m.windows].filter(([, each]) => each.length > 0)), {
        onNone: () => world.advance(SYNC_MS),
        onSome: ([id, each]) => {
          counter.serial += 1
          const serial = counter.serial
          return windowWrites(m, id, below(random, each.length), resultJson("approve", `1. Window ${serial} approves.`)).pipe(
            Effect.map(Option.map((generation) => writers.set(serial, generation))),
            Effect.asVoid,
          )
        },
      }),
    )
    const archive = Effect.suspend(() => {
      const session = sessions[1] ?? ""
      if (archived.has(session)) return world.advance(SYNC_MS)
      archived.add(session)
      return world.archive(session)
    })
    const act = (event: Event, step: number): Effect.Effect<void, unknown> =>
      Match.value(event).pipe(
        Match.when("request", () => request),
        Match.when("revise", () => revise(step)),
        Match.when("retry same", () => retry(step, false)),
        Match.when("retry changed", () => retry(step, true)),
        Match.when("window", () => answer),
        Match.when("expiry", () => world.advance(LAUNCH_RESULT_MS + HOUR)),
        // A prune of whichever reviews ended long enough ago: the earlier rounds, or the newest with its series too.
        Match.when("prune", () => world.advance(Option.getOrElse(pick([RETAIN_MS, SERIES_RETAIN_MS]), () => RETAIN_MS) + HOUR)),
        // Every series and every call's tombstone forgotten.
        Match.when("forget", () => world.advance(SERIES_RETAIN_MS + TOMBSTONE_MS + 2 * HOUR)),
        Match.when("restart", () => world.restart),
        // The store rebuilt empty (every record and the identity counter lost); the spool's files stay.
        Match.when("rebuild", () => Effect.sync(() => world.storage.get(leaf.id)?.clear())),
        Match.when("archive", () => archive),
        Match.orElse(() => world.advance(SYNC_MS)),
      )

    /** Every window opened so far by the generation its review was staged with; each review's live generation. */
    const observe = () => {
      for (const [id, held] of m.reviews) {
        if (!windows.has(held.staging.generation)) windows.set(held.staging.generation, { id, generation: held.staging.generation, digest: held.staging.digest })
        live.set(id, held.staging.generation)
      }
      // No two things ever share an identity: a review id is one record (its call, its request time) for all time, and
      // a generation one review's, across prunes, restarts and a rebuilt store.
      for (const [key, raw] of world.storage.get(leaf.id) ?? []) {
        if (!key.startsWith("review:")) continue
        const review = Schema.decodeUnknownSync(StoredIdentity)(raw).value
        const what = `${review.call}@${review.requestedAt}`
        expect({ trail: trail.join(","), id: review.id, what: records.get(review.id) ?? what, of: generations.get(review.generation) ?? review.id }).toEqual({
          trail: trail.join(","),
          id: review.id,
          what,
          of: review.id,
        })
        records.set(review.id, what)
        generations.set(review.generation, review.id)
      }
    }
    /** Every letter new since the last step: an approval names its window, opened on its review's live generation, once. */
    const check = () => {
      const arrived = sessions.flatMap((session) => {
        const all = letters(world, session)
        const before = seen.get(session) ?? 0
        seen.set(session, all.length)
        return all.slice(before)
      })
      for (const letter of arrived.filter((each) => each.metadata["outcome"] === "sent")) {
        const id = String(letter.metadata["reviewId"])
        const writer = Number(/Window (\d+) approves/.exec(letter.text)?.[1] ?? "0")
        const generation = writers.get(writer) ?? "none"
        const window = windows.get(generation)
        const record = Option.fromUndefinedOr(world.storage.get(leaf.id)?.get(`review:${id}`))
        expect({
          trail: trail.join(","),
          writer,
          byItsWindow: window?.id === id,
          onLiveGeneration: generation === live.get(id),
          digestMatches: Option.match(record, { onNone: () => true, onSome: (found) => encodeJson(found).includes(window?.digest ?? "none") }),
          first: !answered.has(`${id}/${generation}`),
        }).toEqual({ trail: trail.join(","), writer, byItsWindow: true, onLiveGeneration: true, digestMatches: true, first: true })
        answered.add(`${id}/${generation}`)
        tally.approvals += 1
      }
    }

    yield* request
    for (let step = 0; step < STEPS; step += 1) {
      const event = Option.getOrElse(pick(EVENTS), (): Event => "sync")
      trail.push(event)
      yield* act(event, step)
      observe()
      check()
    }
    tally.strays += m.strays.length
  })

// The lifecycle model: random histories over every event, several windows open at once, checked after every step.
seeded("any history of requests, retries, revisions, windows, expiry, prune, restart and archive keeps a verdict bound to what was reviewed", ({ seed, expect }) =>
  Effect.gen(function* () {
    const random = generator(`leaf-lifecycle-${seed}`)
    const tally = { approvals: 0, strays: 0 }
    for (let each = 0; each < HISTORIES; each += 1) yield* history(seed * 100 + each, random, expect, tally)
    yield* Effect.log("lifecycle", encodeJson(tally))
    // The checks ran: approvals were delivered and checked.
    expect(tally.approvals).toBeGreaterThan(0)
  }),
)
