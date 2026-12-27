// Quiet wakes on the Sabbath (acceptance law A): an alarm or a monitor of
// mode "wake" whose session is idle does not start a turn over the rest; what
// came due is kept and fires as one coalesced wake a minute after the rest.
import { describe, expect } from "bun:test"
import { Context, Effect, Exit, Layer, Scope } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import { configurePlace, KNOWLTON, type Place, resetPlace, rest } from "@dotfiles/decider/sabbath"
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
const SECOND = 1000
const MINUTE = 60 * SECOND
const SABBATH = Date.parse("2026-10-30T23:00:00Z")
const SPAN = rest(SABBATH, KNOWLTON)
const RELEASE = SPAN.end + MINUTE
const VANCOUVER: Place = { name: "Vancouver, BC", lat: 49.2827, lon: -123.1207, timeZone: "America/Vancouver" }
const AT_VANCOUVER = Date.parse("2026-12-26T22:00:00Z")
const AT_KNOWLTON = Date.parse("2026-12-26T00:00:00Z")

const withVancouver = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.sync(() => configurePlace(VANCOUVER)).pipe(Effect.andThen(body), Effect.ensuring(Effect.sync(resetPlace)))

/** Lets the fibers a clock move woke run to their next wait. */
const settle = Effect.forEach(Array.from({ length: 8 }), () => Effect.yieldNow, { discard: true })

const nowOf = TestClock.testClockWith((clock) => Effect.sync(() => clock.currentTimeMillisUnsafe()))

/** Moves the test clock to `at`, letting each timer due on the way fire. */
const until = (at: number) =>
  Effect.gen(function* () {
    const current = yield* nowOf
    if (at > current) yield* TestClock.adjust(at - current)
    yield* settle
  })

const world = (...sessionIDs: ReadonlyArray<string>) => {
  const changed: Array<string> = []
  return {
    store: MemoryStore.empty(),
    sessions: MemoryCourier.empty(...sessionIDs),
    jobs: MemoryBackstop.empty(),
    checks: MemoryChecks.empty(),
    opener: MemoryOpener.empty(),
    runner: MemoryRunner.empty(),
    automations: MemoryAutomations.empty(),
    changed,
  }
}
type World = ReturnType<typeof world>

const server = (w: World, directory = DIR) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const layer = Model.layer({ directory, settleMs: 5 * SECOND }).pipe(
      Layer.provide(MemoryStore.layer(w.store)),
      Layer.provide(MemoryCourier.layer(w.sessions)),
      Layer.provide(MemoryChecks.layer(w.checks)),
      Layer.provide(MemoryBackstop.layer(w.jobs)),
      Layer.provide(MemoryOpener.layer(w.opener)),
      Layer.provide(MemoryRunner.layer(w.runner)),
      Layer.provide(MemoryAutomations.layer(w.automations)),
      Layer.provide(Layer.succeed(Changes, Changes.of({ changed: (sessionID) => Effect.sync(() => void w.changed.push(sessionID)) }))),
    )
    const model = Context.get(yield* Layer.buildWithScope(layer, scope), WakesModel)
    return { model, stop: Scope.close(scope, Exit.void) }
  })

const runAt = <A, E>(start: number, body: Effect.Effect<A, E, Scope.Scope>) =>
  TestClock.setTime(start).pipe(Effect.andThen(body), Effect.scoped)

const inbox = (w: World, sessionID = "ses_a") => w.sessions.inboxes.get(sessionID) ?? []
const texts = (w: World, sessionID = "ses_a") => inbox(w, sessionID).map((message) => message.letter.text)

/** The notes each letter of the session's inbox tells, in the order it tells them. */
const notes = (w: World) => texts(w).map((text) => [...text.matchAll(/Note: (\S+)/g)].map((match) => match[1]))

/** The job `id` ran and ended at `at`, as its runner records it. */
const endAt = (w: World, id: string, at: number) => {
  MemoryRunner.running(w.runner, id, at - SECOND)
  MemoryRunner.ended(w.runner, id, 0, at)
}

describe("the Sabbath's rest (A)", () => {
  expect(SPAN.on).toBe(true)

  it.effect("an idle session's alarms and monitor due over the rest send nothing until rest end + 1 minute, then one coalesced wake", () =>
    runAt(
      SABBATH,
      Effect.gen(function* () {
        const w = world("ses_a")
        const { model } = yield* server(w)
        const first = yield* model.wake("ses_a", { afterSeconds: 60, note: "check the first thing" })
        const second = yield* model.wake("ses_a", { afterSeconds: 120, note: "check the second thing" })
        w.checks.answers.set("ci", [MemoryChecks.check(0, "green")])
        const watching = yield* model.monitor("ses_a", { command: "ci", intervalSeconds: 15, until: "green", note: "the build is green" })
        yield* until(SABBATH + 3 * MINUTE)
        expect(inbox(w)).toEqual([])
        yield* until(RELEASE - 1000)
        expect(inbox(w)).toEqual([])
        yield* until(RELEASE)
        expect(inbox(w)).toHaveLength(1)
        expect(inbox(w)[0]?.resume).toBe(true)
        const text = texts(w)[0] ?? ""
        expect(text).toContain(first.entry.id)
        expect(text).toContain("check the first thing")
        expect(text).toContain(second.entry.id)
        expect(text).toContain("check the second thing")
        expect(text).toContain(watching.entry.id)
        expect(text).toContain("the build is green")
        // Each alarm and the monitor fired once and went.
        expect(w.store.entries.size).toBe(0)
        expect(w.store.batches?.size ?? 0).toBe(0)
        yield* until(RELEASE + 10 * MINUTE)
        expect(inbox(w)).toHaveLength(1)
      }),
    ))

  it.effect("an alarm the owner's session set with a due time inside the rest fires at rest end, once", () =>
    runAt(
      SABBATH,
      Effect.gen(function* () {
        const w = world("ses_owner")
        const { model } = yield* server(w)
        const placed = yield* model.wake("ses_owner", { afterSeconds: 30, note: "the one alarm" })
        yield* until(SABBATH + MINUTE)
        expect(inbox(w, "ses_owner")).toEqual([])
        yield* until(RELEASE + 10 * MINUTE)
        expect(inbox(w, "ses_owner")).toHaveLength(1)
        expect(inbox(w, "ses_owner")[0]?.resume).toBe(true)
        expect(texts(w, "ses_owner")[0]).toContain(placed.entry.id)
        expect(texts(w, "ses_owner")[0]).toContain("the one alarm")
        expect(w.store.entries.size).toBe(0)
      }),
    ))

  it.effect("a monitor or alarm of mode notify is not a wake and is left as it is over the rest", () =>
    runAt(
      SABBATH,
      Effect.gen(function* () {
        const w = world("ses_b")
        const { model } = yield* server(w)
        yield* model.wake("ses_b", { afterSeconds: 60, mode: "notify", note: "a notice" })
        yield* until(SABBATH + 2 * MINUTE)
        expect(inbox(w, "ses_b")).toHaveLength(1)
        expect(inbox(w, "ses_b")[0]?.resume).toBe(false)
      }),
    ))

  it.effect("a busy session's alarm due over the rest fires at its time: only an idle session's turn waits", () =>
    runAt(
      SABBATH,
      Effect.gen(function* () {
        const w = world("ses_a")
        w.sessions.busy.add("ses_a")
        const { model } = yield* server(w)
        yield* model.wake("ses_a", { afterSeconds: 60, note: "while busy" })
        yield* until(SABBATH + 2 * MINUTE)
        expect(inbox(w)).toHaveLength(1)
        expect(texts(w)[0]).toContain("while busy")
      }),
    ))

  it.effect("a keep over the rest is kept across a stop and start, and still fires once at rest end + 1 minute", () =>
    runAt(
      SABBATH,
      Effect.gen(function* () {
        const w = world("ses_a")
        const first = yield* server(w)
        const placed = yield* first.model.wake("ses_a", { afterSeconds: 60, note: "across a stop" })
        yield* until(SABBATH + 2 * MINUTE)
        expect(inbox(w)).toEqual([])
        yield* first.stop
        const second = yield* server(w)
        yield* second.model.start
        yield* until(RELEASE - 1000)
        expect(inbox(w)).toEqual([])
        yield* until(RELEASE)
        expect(inbox(w)).toHaveLength(1)
        expect(texts(w)[0]).toContain(placed.entry.id)
        expect(texts(w)[0]).toContain("across a stop")
        expect(w.store.entries.size).toBe(0)
        expect(w.store.batches?.size ?? 0).toBe(0)
      }),
    ))

  it.effect("an alarm its OS job fires over the rest (the backstop's call) starts no turn in an idle session, and goes once at rest end + 1 minute", () =>
    runAt(
      SABBATH,
      Effect.gen(function* () {
        const w = world("ses_a")
        const { model } = yield* server(w)
        const { entry } = yield* model.wake("ses_a", { afterSeconds: 60, note: "the OS job's alarm" })
        yield* until(SABBATH + MINUTE)
        expect((yield* model.due(entry.id)).outcome).toBe("pending")
        yield* until(SPAN.end + 30 * SECOND)
        expect((yield* model.due(entry.id)).outcome).toBe("pending")
        expect(inbox(w)).toEqual([])
        yield* until(RELEASE + 10 * MINUTE)
        expect(inbox(w)).toHaveLength(1)
        expect(texts(w)[0]).toContain("the OS job's alarm")
        expect(texts(w)[0]).not.toContain("no OpenCode server was running")
        expect(yield* model.due(entry.id)).toEqual({ outcome: "gone" })
      }),
    ))

  it.effect("a job that ends over the rest starts no turn in an idle session, and its letter goes once at rest end + 1 minute", () =>
    runAt(
      SABBATH,
      Effect.gen(function* () {
        const w = world("ses_a")
        const { model } = yield* server(w)
        const { job } = yield* model.job("ses_a", { command: "make", note: "read the build" })
        endAt(w, job.id, SABBATH + MINUTE)
        yield* until(SABBATH + MINUTE)
        expect(yield* model.due(job.id)).toEqual({ outcome: "pending" })
        yield* until(RELEASE - SECOND)
        expect(inbox(w)).toEqual([])
        yield* until(RELEASE + 10 * MINUTE)
        expect(inbox(w)).toHaveLength(1)
        expect(inbox(w)[0]?.resume).toBe(true)
        expect(texts(w)[0]).toContain("read the build")
        expect(texts(w)[0]).not.toContain("no OpenCode server was running")
        expect(w.store.entries.size).toBe(0)
      }),
    ))

  it.effect("a job's end over the rest passes at once in a session whose turn runs, and an owner's wait there takes a kept one, with no letter after", () =>
    runAt(
      SABBATH,
      Effect.gen(function* () {
        const w = world("ses_a")
        const { model } = yield* server(w)
        const { job: kept } = yield* model.job("ses_a", { command: "make kept", note: "kept" })
        const { job: passing } = yield* model.job("ses_a", { command: "make passing", note: "passing" })
        MemoryRunner.running(w.runner, passing.id, SABBATH)
        endAt(w, kept.id, SABBATH + MINUTE)
        yield* until(SABBATH + 3 * MINUTE)
        // The owner writes: a turn runs. What was kept stays kept; what ends now is that turn's to read.
        w.sessions.busy.add("ses_a")
        endAt(w, passing.id, SABBATH + 4 * MINUTE)
        yield* until(SABBATH + 6 * MINUTE)
        expect(texts(w).map((text) => [text.includes("Note: kept"), text.includes("Note: passing")])).toEqual([[false, true]])
        expect(yield* model.wait("ses_a", kept.id, SECOND)).toMatchObject({ ended: true, delivered: true })
        w.sessions.busy.delete("ses_a")
        yield* until(RELEASE + 10 * MINUTE)
        expect(inbox(w)).toHaveLength(1)
      }),
    ))

  for (const across of ["with the server up throughout", "across a stop inside the rest", "across a stop past the rest's end"]) {
    it.effect(`alarms and job ends kept over the rest go once each, in the order they came due, ${across}`, () =>
      runAt(
        SABBATH,
        Effect.gen(function* () {
          const w = world("ses_a")
          const first = yield* server(w)
          const { job: early } = yield* first.model.job("ses_a", { command: "make early", note: "EARLY" })
          const { job: late } = yield* first.model.job("ses_a", { command: "make late", note: "LATE" })
          yield* first.model.wake("ses_a", { afterSeconds: 180, note: "ALARM" })
          endAt(w, late.id, SABBATH + 5 * MINUTE)
          endAt(w, early.id, SABBATH + 2 * MINUTE)
          yield* until(SABBATH + 10 * MINUTE)
          expect(inbox(w)).toEqual([])
          if (across !== "with the server up throughout") {
            yield* first.stop
            if (across.includes("past")) yield* until(RELEASE + 5 * MINUTE)
            const second = yield* server(w)
            yield* second.model.start
            yield* settle
          }
          yield* until(RELEASE + 20 * MINUTE)
          expect(texts(w).map((text) => ["EARLY", "ALARM", "LATE"].filter((note) => text.includes(`Note: ${note}`)))).toEqual([["EARLY"], ["ALARM"], ["LATE"]])
          expect(w.store.entries.size).toBe(0)
          expect(w.store.batches?.size ?? 0).toBe(0)
        }),
      ))
  }

  for (const way of ["its row", "its OS job"]) {
    it.effect(`a running turn receives a new alarm at once by ${way} beside a kept one, which stays kept to the rest's end`, () =>
      runAt(
        SABBATH,
        Effect.gen(function* () {
          const w = world("ses_a")
          const { model } = yield* server(w)
          yield* model.wake("ses_a", { afterSeconds: 60, note: "KEPT" })
          const { entry } = yield* model.wake("ses_a", { afterSeconds: 300, note: "NOW" })
          yield* until(SABBATH + 2 * MINUTE)
          w.sessions.busy.add("ses_a")
          if (way === "its OS job") {
            yield* until(entry.dueAt - 500)
            expect(yield* model.due(entry.id)).toEqual({ outcome: "fired" })
          }
          yield* until(SABBATH + 6 * MINUTE)
          expect(notes(w)).toEqual([["NOW"]])
          w.sessions.busy.delete("ses_a")
          yield* until(RELEASE - SECOND)
          expect(notes(w)).toEqual([["NOW"]])
          yield* until(RELEASE + 10 * MINUTE)
          expect(notes(w)).toEqual([["NOW"], ["KEPT"]])
          expect(w.store.entries.size).toBe(0)
          expect(w.store.batches?.size ?? 0).toBe(0)
        }),
      ))
  }

  /** J1, A2, J3 and A4 come due over the rest, a minute apart; the server stops `stopAt` minutes into it and one starts at `startAt`. */
  const acrossStop = (stopAt: number, startAt: number, first: "start" | "row" | "OS job" = "start", busy = false) =>
    Effect.gen(function* () {
      const w = world("ses_a")
      const before = yield* server(w)
      const { job: j1 } = yield* before.model.job("ses_a", { command: "make one", note: "J1" })
      const { job: j3 } = yield* before.model.job("ses_a", { command: "make three", note: "J3" })
      MemoryRunner.running(w.runner, j1.id, SABBATH)
      MemoryRunner.running(w.runner, j3.id, SABBATH)
      const { entry: a2 } = yield* before.model.wake("ses_a", { afterSeconds: 120, note: "A2" })
      yield* before.model.wake("ses_a", { afterSeconds: 240, note: "A4" })
      yield* until(SABBATH + stopAt * MINUTE)
      yield* before.stop
      endAt(w, j1.id, SABBATH + MINUTE)
      endAt(w, j3.id, SABBATH + 3 * MINUTE)
      yield* until(startAt)
      if (busy) w.sessions.busy.add("ses_a")
      const { model } = yield* server(w)
      if (first === "OS job") yield* model.due(a2.id)
      if (first === "row") yield* settle
      yield* model.start
      yield* until(Math.max(startAt, RELEASE) - SECOND)
      if (startAt < RELEASE) expect(notes(w)).toEqual([])
      yield* until(Math.max(startAt, RELEASE) + 20 * MINUTE)
      expect(notes(w)).toEqual([["J1"], ["A2", "A4"], ["J3"]])
      expect(w.store.entries.size).toBe(0)
      expect(w.store.batches?.size ?? 0).toBe(0)
    })
  const starts: ReadonlyArray<readonly [string, number]> = [
    ["in the rest", SABBATH + 30 * MINUTE],
    ["at the rest's end", SPAN.end],
    ["half a minute after the rest's end", SPAN.end + 30 * SECOND],
    ["at the release", RELEASE],
    ["three hours after the rest", SPAN.end + 180 * MINUTE],
  ]
  for (const [when, startAt] of starts) {
    for (const [stopped, stopAt] of [["before the first", 0.5], ["between the two alarms", 2.5]] as const) {
      it.effect(`what came due over a rest goes in due order when its server stopped ${stopped} and starts ${when}`, () => runAt(SABBATH, acrossStop(stopAt, startAt)))
    }
  }
  for (const first of ["row", "OS job"] as const) {
    it.effect(`due order holds when an alarm's ${first} comes before the server's start is done`, () => runAt(SABBATH, acrossStop(0.5, SPAN.end + 180 * MINUTE, first)))
  }
  // "between the two alarms" leaves an alarm kept before the stop, beside later ones.
  for (const [when, startAt] of starts) {
    for (const [stopped, stopAt] of [["before the first", 0.5], ["between the two alarms", 2.5]] as const) {
      for (const first of ["start", "row", "OS job"] as const) {
        it.effect(`a turn running at a start ${when} receives nothing that came before it until the release, then all in due order (stopped ${stopped}, ${first} first)`, () =>
          runAt(SABBATH, acrossStop(stopAt, startAt, first, true)))
      }
    }
  }

  it.effect("beside a turn running at the start, only what comes due after it goes at once", () =>
    runAt(
      SABBATH,
      Effect.gen(function* () {
        const w = world("ses_a")
        const before = yield* server(w)
        const { job } = yield* before.model.job("ses_a", { command: "make late", note: "LATEJOB" })
        MemoryRunner.running(w.runner, job.id, SABBATH)
        yield* before.model.wake("ses_a", { afterSeconds: 120, note: "MISSED" })
        yield* before.model.wake("ses_a", { afterSeconds: 45 * 60, note: "LATE" })
        yield* until(SABBATH + MINUTE)
        yield* before.stop
        yield* until(SABBATH + 30 * MINUTE)
        w.sessions.busy.add("ses_a")
        const { model } = yield* server(w)
        yield* model.start
        yield* until(SABBATH + 40 * MINUTE)
        expect(notes(w)).toEqual([])
        endAt(w, job.id, SABBATH + 41 * MINUTE)
        yield* until(SABBATH + 50 * MINUTE)
        expect(notes(w)).toEqual([["LATEJOB"], ["LATE"]])
        yield* until(RELEASE + 10 * MINUTE)
        expect(notes(w)).toEqual([["LATEJOB"], ["LATE"], ["MISSED"]])
      }),
    ))

  for (const first of ["start", "row", "OS job"] as const) {
    for (const [to, busy, early] of [
      ["at once to a turn running at the start", true, [["J1"], ["A2"], ["J3"]]],
      ["at the release to an idle session", false, []],
    ] as const) {
      it.effect(`what came before the rest while no server ran goes in due order ${to} (${first} first)`, () =>
        runAt(
          SPAN.start - 60 * MINUTE,
          Effect.gen(function* () {
            const w = world("ses_a")
            const before = yield* server(w)
            // The job that ends in the rest is set first, so its place in the store is not its place in time.
            const { job: inRest } = yield* before.model.job("ses_a", { command: "make four", note: "INREST" })
            const { job: j3 } = yield* before.model.job("ses_a", { command: "make three", note: "J3" })
            const { job: j1 } = yield* before.model.job("ses_a", { command: "make one", note: "J1" })
            for (const job of [inRest, j3, j1]) MemoryRunner.running(w.runner, job.id, SPAN.start - 60 * MINUTE)
            const { entry: a2 } = yield* before.model.wake("ses_a", { afterSeconds: 20 * 60, note: "A2" })
            yield* until(SPAN.start - 55 * MINUTE)
            yield* before.stop
            endAt(w, j1.id, SPAN.start - 50 * MINUTE)
            endAt(w, j3.id, SPAN.start - 30 * MINUTE)
            endAt(w, inRest.id, SPAN.start + 30 * MINUTE)
            yield* until(SPAN.start + 60 * MINUTE)
            if (busy) w.sessions.busy.add("ses_a")
            const { model } = yield* server(w)
            if (first === "OS job") yield* model.due(a2.id)
            if (first === "row") yield* settle
            yield* model.start
            yield* until(SPAN.start + 65 * MINUTE)
            expect(notes(w)).toEqual(early.map((letter) => [...letter]))
            yield* until(RELEASE + 10 * MINUTE)
            expect(notes(w)).toEqual([["J1"], ["A2"], ["J3"], ["INREST"]])
            expect(w.store.entries.size).toBe(0)
            expect(w.store.batches?.size ?? 0).toBe(0)
          }),
        ))
    }
  }

  it.effect("a wake a stop left owed before the rest goes among the job ends at once to a turn running at the start", () =>
    runAt(
      SPAN.start - 60 * MINUTE,
      Effect.gen(function* () {
        const w = world("ses_a")
        const before = yield* server(w)
        const { job: j3 } = yield* before.model.job("ses_a", { command: "make three", note: "J3" })
        const { job: j1 } = yield* before.model.job("ses_a", { command: "make one", note: "J1" })
        const { entry: a2 } = yield* before.model.wake("ses_a", { afterSeconds: 20 * 60, note: "A2" })
        yield* before.stop
        endAt(w, j1.id, SPAN.start - 50 * MINUTE)
        endAt(w, j3.id, SPAN.start - 30 * MINUTE)
        // The state a stop leaves between the claim and the send.
        w.store.batches?.set("msg_owed", {
          delivery: "msg_owed", sessionID: "ses_a", directory: DIR, mode: "wake", text: "Note: A2", description: "A2", metadata: {},
          firedAt: a2.dueAt, members: [{ id: a2.id, kind: "alarm", mode: "wake", tick: a2.dueAt }],
        })
        yield* until(SPAN.start + 60 * MINUTE)
        w.sessions.busy.add("ses_a")
        const { model } = yield* server(w)
        yield* model.start
        yield* until(SPAN.start + 65 * MINUTE)
        expect(notes(w)).toEqual([["J1"], ["A2"], ["J3"]])
        yield* until(RELEASE + 10 * MINUTE)
        expect(notes(w)).toEqual([["J1"], ["A2"], ["J3"]])
        expect(w.store.batches?.size).toBe(0)
      }),
    ))

  it.effect("job ends alone from before the rest go at once to a turn running at the start, in the order they came", () =>
    runAt(
      SPAN.start - 60 * MINUTE,
      Effect.gen(function* () {
        const w = world("ses_a")
        const before = yield* server(w)
        const { job: inRest } = yield* before.model.job("ses_a", { command: "make three", note: "INREST" })
        const { job: j2 } = yield* before.model.job("ses_a", { command: "make two", note: "J2" })
        const { job: j1 } = yield* before.model.job("ses_a", { command: "make one", note: "J1" })
        yield* before.stop
        endAt(w, j1.id, SPAN.start - 50 * MINUTE)
        endAt(w, j2.id, SPAN.start - 30 * MINUTE)
        endAt(w, inRest.id, SPAN.start + 30 * MINUTE)
        yield* until(SPAN.start + 60 * MINUTE)
        w.sessions.busy.add("ses_a")
        const { model } = yield* server(w)
        yield* model.start
        yield* until(SPAN.start + 65 * MINUTE)
        expect(notes(w)).toEqual([["J1"], ["J2"]])
        yield* until(RELEASE + 10 * MINUTE)
        expect(notes(w)).toEqual([["J1"], ["J2"], ["INREST"]])
      }),
    ))

  for (const [step, back] of [["2 seconds", 2 * SECOND], ["5 seconds", 5 * SECOND], ["an hour", 60 * MINUTE]] as const) {
    it.effect(`a running turn receives at once what comes due after the start, also when the clock stepped back ${step}`, () =>
      runAt(
        SABBATH + 120 * MINUTE,
        Effect.gen(function* () {
          const w = world("ses_a")
          w.sessions.busy.add("ses_a")
          const { model } = yield* server(w)
          yield* model.start
          const { job } = yield* model.job("ses_a", { command: "make now", note: "JOB" })
          const at = SABBATH + 120 * MINUTE - back
          yield* TestClock.setTime(at)
          yield* model.wake("ses_a", { afterSeconds: 1, note: "ALARM" })
          yield* until(at + 1500)
          endAt(w, job.id, at + 1500)
          yield* model.due(job.id)
          yield* until(at + 30 * SECOND)
          expect(notes(w).toSorted()).toEqual([["ALARM"], ["JOB"]])
        }),
      ))
  }

  it.effect("a kept wake whose send a crash cut short is not joined by another, which would go under an id the inbox has", () =>
    runAt(
      SABBATH,
      Effect.gen(function* () {
        const w = world("ses_a")
        const first = yield* server(w)
        yield* first.model.wake("ses_a", { afterSeconds: 60, note: "SENT" })
        yield* first.model.wake("ses_a", { afterSeconds: 180, note: "UNSENT" })
        yield* until(SABBATH + 2 * MINUTE)
        yield* first.stop
        // The state a crash leaves between the send and its settling: the letter is in, the batch still owed.
        for (const [id, batch] of w.store.batches ?? []) {
          w.store.batches?.set(id, { ...batch, firedAt: RELEASE })
          w.sessions.inboxes.set("ses_a", [{ id: batch.delivery, resume: true, letter: { text: batch.text, description: batch.description, metadata: batch.metadata } }])
        }
        yield* until(RELEASE + 60 * MINUTE)
        const { model } = yield* server(w)
        yield* model.start
        yield* until(RELEASE + 90 * MINUTE)
        expect(notes(w)).toEqual([["SENT"], ["UNSENT"]])
      }),
    ))

  it.effect("an alarm cancelled while the rest keeps it is not told", () =>
    runAt(
      SABBATH,
      Effect.gen(function* () {
        const w = world("ses_a")
        const { model } = yield* server(w)
        const { entry } = yield* model.wake("ses_a", { afterSeconds: 60, note: "no longer wanted" })
        yield* until(SABBATH + 2 * MINUTE)
        expect(yield* model.cancel("ses_a", entry.id)).toEqual([entry.id])
        yield* until(RELEASE + 10 * MINUTE)
        expect(inbox(w)).toEqual([])
        expect(w.store.batches?.size ?? 0).toBe(0)
      }),
    ))

  it.effect("an alarm that starts a session starts none over the rest: it goes once at rest end + 1 minute", () =>
    runAt(
      SABBATH,
      Effect.gen(function* () {
        const w = world("ses_a")
        const { model } = yield* server(w)
        const { entry } = yield* model.wake("ses_a", { afterSeconds: 60, note: "nightly", newSession: { prompt: "Sum the night up." } })
        yield* until(SABBATH + 2 * MINUTE)
        expect((yield* model.due(entry.id)).outcome).toBe("pending")
        yield* until(RELEASE - SECOND)
        expect(w.sessions.started.size).toBe(0)
        yield* until(RELEASE + 10 * MINUTE)
        const prompts = [...w.sessions.started.values()].flatMap((started) => started.prompts)
        expect(prompts).toHaveLength(1)
        expect(prompts[0]?.text).not.toContain("no OpenCode server was running")
      }),
    ))

  const repeats: ReadonlyArray<{ readonly what: string; readonly ask: { readonly newSession?: { readonly prompt: string } }; readonly fires: (w: World) => number }> = [
    { what: "an alarm that repeats", ask: {}, fires: (w) => inbox(w).length },
    { what: "an alarm that repeats and starts a session each time", ask: { newSession: { prompt: "Look." } }, fires: (w) => w.sessions.started.size },
  ]
  for (const { what, ask, fires } of repeats) {
    it.effect(`${what} fires once at rest end for all it missed, then at its own times`, () =>
      runAt(
        SABBATH,
        Effect.gen(function* () {
          const w = world("ses_a")
          const { model } = yield* server(w)
          const HOUR = 60 * MINUTE
          const { entry } = yield* model.wake("ses_a", { afterSeconds: 60, everySeconds: 3600, note: "hourly", ...ask })
          const fired = () => fires(w)
          yield* until(RELEASE - SECOND)
          expect(fired()).toBe(0)
          yield* until(RELEASE)
          const due = SABBATH + MINUTE
          const next = due + (Math.floor((RELEASE - due) / HOUR) + 1) * HOUR
          yield* until(next - SECOND)
          expect(fired()).toBe(1)
          expect(w.store.entries.get(entry.id)).toMatchObject({ dueAt: next })
          yield* until(next)
          expect(fired()).toBe(2)
        }),
      ))
  }

  it.effect("with Vancouver configured, an idle wake inside Vancouver's rest and after Knowlton's is held", () =>
    withVancouver(
      runAt(
        AT_VANCOUVER,
        Effect.gen(function* () {
          expect(rest(AT_VANCOUVER, VANCOUVER).on).toBe(true)
          expect(rest(AT_VANCOUVER, KNOWLTON).on).toBe(false)
          const w = world("ses_a")
          const { model } = yield* server(w)
          yield* model.wake("ses_a", { afterSeconds: 60, note: "held in Vancouver's rest" })
          yield* until(AT_VANCOUVER + 2 * MINUTE)
          expect(inbox(w)).toEqual([])
        }),
      ),
    ))

  it.effect("with Vancouver configured, an idle wake inside Knowlton's rest and before Vancouver's is not held", () =>
    withVancouver(
      runAt(
        AT_KNOWLTON,
        Effect.gen(function* () {
          expect(rest(AT_KNOWLTON, KNOWLTON).on).toBe(true)
          expect(rest(AT_KNOWLTON, VANCOUVER).on).toBe(false)
          const w = world("ses_a")
          const { model } = yield* server(w)
          yield* model.wake("ses_a", { afterSeconds: 60, note: "not held before Vancouver's rest" })
          yield* until(AT_KNOWLTON + 2 * MINUTE)
          expect(inbox(w)).toHaveLength(1)
          expect(texts(w)[0]).toContain("not held before Vancouver's rest")
        }),
      ),
    ))
})
