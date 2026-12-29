// @reads-indirect mods/wake/*.ts
// The Sabbath's hold is not for a session whose turn runs: it is served as before the rest held alarms and job ends,
// the same letters at the same step in the same order. Its notices are kept for the running turn's next request, where the
// model before sent them at once, so there the same notes are told as many times. The model of the commit before (`git show`) runs the same
// worlds beside this one's, over this checkout's other files. Once those have moved on so far that the old model no
// longer runs over them, this file has done its work.
import * as BunServices from "@effect/platform-bun/BunServices"
import { resolveSync } from "bun"
import { describe, expect } from "bun:test"
import { Array as Arr, Effect, FileSystem, Logger, Match, Option, Schedule, Schema } from "effect"
import { it } from "effect-bun-test"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { TestClock } from "effect/testing"
import * as Model from "../model.ts"
import * as MemoryChecks from "./checks.ts"
import { DIR, endAt, inbox, MINUTE, nowOf, runAt, SECOND, server, settle, SPAN, until, world, type World } from "./quiet-world.ts"
import * as MemoryRunner from "./runner.ts"

/** The commit before the rest held alarms and job ends. */
const BASE = "8c385270ead563108bdbd360f3d563e1ed74b93c"

/** The model as `BASE` has it, beside this checkout's other files: its imports are resolved from here. */
const baseModel = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const files = yield* FileSystem.FileSystem
  const shown = yield* spawner.string(ChildProcess.make("git", ["show", `${BASE}:mods/wake/model.ts`], { forceKillAfter: "5 seconds" }))
  const home = yield* files.realPath("mods/wake")
  const file = `${yield* files.makeTempDirectoryScoped({ prefix: "wake-base-" })}/model.ts`
  yield* files.writeFileString(file, shown.replace(/ from "([^"]+)"/g, (_all, name: string) => ` from "${resolveSync(name, home)}"`))
  const base: typeof Model = yield* Effect.promise(() => import(file))
  return base
})

type Op =
  | { readonly op: "wake"; readonly after: number; readonly every: Option.Option<number>; readonly mode: "wake" | "notify" }
  | { readonly op: "monitor"; readonly every: number; readonly checks: number }
  | { readonly op: "job" }
  | { readonly op: "end"; readonly job: number; readonly ago: number; readonly told: boolean }
  | { readonly op: "OS job"; readonly wake: number }
  | { readonly op: "stop" }
  | { readonly op: "start"; readonly unread: number; readonly rowFirst: boolean }
  | { readonly op: "clock"; readonly by: number }
  | { readonly op: "refuse"; readonly on: boolean }
  | { readonly op: "pass" }
interface Step {
  readonly wait: number
  readonly does: Op
}

type Started = Effect.Success<ReturnType<typeof server>>

interface Life {
  readonly from: typeof Model
  readonly w: World
  readonly wakes: Array<string>
  readonly jobs: Array<string>
  up: Option.Option<Started>
}

/** What `run` does with the model of the server that is up; nothing while none is. */
const onModel = <E>(life: Life, run: (model: Started["model"]) => Effect.Effect<unknown, E>) =>
  Option.match(life.up, { onNone: () => Effect.void, onSome: ({ model }) => Effect.asVoid(run(model)) })

const begin = (life: Life, unread: number, rowFirst: boolean) =>
  Effect.gen(function* () {
    if (Option.isSome(life.up)) return
    life.w.unreadable.left = unread
    const started = yield* server(life.w, DIR, life.from)
    if (rowFirst) yield* settle
    yield* started.model.start
    life.up = Option.some(started)
  })

const act = (life: Life, note: string, does: Op) => {
  const { w, wakes, jobs } = life
  return Match.value(does).pipe(
    Match.discriminatorsExhaustive("op")({
      pass: () => Effect.void,
      refuse: ({ on }) =>
        Effect.sync(() => {
          w.sessions.refusing.delete("ses_a")
          if (on) w.sessions.refusing.set("ses_a", "not now")
        }),
      clock: ({ by }) => Effect.flatMap(nowOf, (now) => TestClock.setTime(now + by)),
      start: ({ unread, rowFirst }) => begin(life, unread, rowFirst),
      stop: () => Effect.andThen(Option.match(life.up, { onNone: () => Effect.void, onSome: (up) => up.stop }), Effect.sync(() => void (life.up = Option.none()))),
      wake: ({ after, every, mode }) =>
        onModel(life, (model) =>
          Effect.map(model.wake("ses_a", { afterSeconds: after, everySeconds: Option.getOrUndefined(every), note, mode }), ({ entry }) => wakes.push(entry.id))),
      monitor: ({ every, checks }) =>
        onModel(life, (model) => {
          w.checks.answers.set(note, [...Array.from({ length: checks }, () => MemoryChecks.check(0, "red")), MemoryChecks.check(0, "green")])
          return Effect.map(model.monitor("ses_a", { command: note, intervalSeconds: every, until: "green", note }), ({ entry }) => wakes.push(entry.id))
        }),
      job: () =>
        onModel(life, (model) =>
          Effect.gen(function* () {
            const { job } = yield* model.job("ses_a", { command: note, note })
            MemoryRunner.running(w.runner, job.id, yield* nowOf)
            jobs.push(job.id)
          })),
      end: ({ job, ago, told }) =>
        Effect.gen(function* () {
          const running = jobs.slice(job, job + 1).filter((id) => w.runner.jobs.get(id)?.run.state === "running")
          for (const id of running) {
            endAt(w, id, (yield* nowOf) - ago)
            if (told) yield* onModel(life, (model) => model.due(id))
          }
        }),
      "OS job": ({ wake }) => Effect.forEach(wakes.slice(wake, wake + 1), (id) => onModel(life, (model) => model.due(id)), { discard: true }),
    }),
  )
}

const whole = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown))

/** What the session has after each step, by `from`'s model: every letter whole, its wake's id by the order it was set in. */
const served = (from: typeof Model, at: number, steps: ReadonlyArray<Step>) =>
  runAt(
    at,
    Effect.gen(function* () {
      const w = world("ses_a")
      w.sessions.busy.add("ses_a")
      const life: Life = { from, w, wakes: [], jobs: [], up: Option.none() }
      yield* begin(life, 0, false)
      // The turn that runs makes a request every few seconds; the model before had nothing to do then.
      const request = Effect.suspend(() => onModel(life, (model) => Effect.when(Effect.suspend(() => model.rides("ses_a", false)), Effect.sync(() => "rides" in model))))
      yield* Effect.forkScoped(Effect.repeat(request, Schedule.spaced(10 * SECOND)))
      const seen: Array<string> = []
      const see = (step: string) => {
        for (const letter of inbox(w).slice(seen.length)) seen.push(`${step}: ${whole([letter.resume, letter.letter])}`)
      }
      for (const [index, { wait, does }] of steps.entries()) {
        yield* until((yield* nowOf) + wait)
        see(`before step ${index}`)
        yield* act(life, `N${index}`, does)
        yield* settle
        see(`step ${index}`)
      }
      const ids = [...life.wakes, ...life.jobs]
      return seen.map((letter) => ids.reduce((text, id, index) => text.replaceAll(id, `#${index}`), letter))
    }),
  ).pipe(Effect.provide(Logger.layer([])))

const sameAsBase = (base: typeof Model, at: number, steps: ReadonlyArray<Step>, world: string) =>
  Effect.gen(function* () {
    const before = yield* served(base, at, steps)
    expect({ world, letters: yield* served(Model, at, steps) }).toEqual({ world, letters: before })
    return before.length
  })

/** A seeded stream of whole numbers below `n` (mulberry32). */
const drawer = (seed: number) => {
  let state = seed
  return (n: number) => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) % n
  }
}

/** Each note told and how many times, over all letters. */
const notesIn = (letters: ReadonlyArray<string>) => letters.flatMap((letter) => [...letter.matchAll(/Note: (N\d+)/g)].map(([, note]) => note)).toSorted()

type Mode = "wake" | "notify"
const WAKES: ReadonlyArray<Mode> = ["wake", "wake", "wake", "wake"]
const MIXED: ReadonlyArray<Mode> = ["wake", "wake", "wake", "notify"]

const randomSteps = (seed: number, modes: ReadonlyArray<Mode>): ReadonlyArray<Step> => {
  const draw = drawer(seed)
  const waits = [0, SECOND, 30 * SECOND, MINUTE, 7 * MINUTE, 60 * MINUTE, 5 * 60 * MINUTE]
  const pick = (): Op => {
    const which = draw(20)
    if (which < 5) return { op: "wake", after: 1 + draw(4 * 3600), mode: modes[draw(4)] ?? "wake", every: Option.liftPredicate(3600, () => draw(3) === 0) }
    if (which < 6) return { op: "monitor", every: 15 + draw(600), checks: draw(20) }
    if (which < 9) return { op: "job" }
    if (which < 13) return { op: "end", job: draw(5), ago: draw(3) * draw(20 * MINUTE), told: draw(2) === 0 }
    if (which < 14) return { op: "OS job", wake: draw(5) }
    if (which < 16) return { op: "stop" }
    if (which < 18) return { op: "start", unread: draw(3) * draw(2), rowFirst: draw(2) === 0 }
    if (which < 19) return { op: "clock", by: [-2 * SECOND, -5 * SECOND, -60 * MINUTE, 60 * MINUTE][draw(4)] ?? 0 }
    return { op: "refuse", on: draw(3) === 0 }
  }
  const steps = Array.from({ length: 40 }, (): Step => ({ wait: waits[draw(waits.length)] ?? 0, does: pick() }))
  const last: ReadonlyArray<Op> = [{ op: "refuse", on: false }, { op: "start", unread: 0, rowFirst: false }, { op: "pass" }]
  return [...steps, ...last.map((does): Step => ({ wait: 45 * MINUTE, does }))]
}

describe("a session whose turn runs is served as before the hold (D)", () => {
  const HOUR = 60 * MINUTE
  const start = (unread = 0, rowFirst = false): Op => ({ op: "start", unread, rowFirst })
  /** Two jobs and an alarm come due before the rest with no server running, a job in it, and one starts an hour into it. */
  const missed = (does: Op): ReadonlyArray<Step> => [
    ...(["job", "job", "job"] as const).map((op): Step => ({ wait: 0, does: { op } })),
    { wait: 0, does: { op: "wake", after: 20 * 60, every: Option.none(), mode: "wake" } },
    { wait: 0, does: { op: "stop" } },
    { wait: 10 * MINUTE, does: { op: "end", job: 2, ago: 0, told: false } },
    { wait: 20 * MINUTE, does: { op: "end", job: 1, ago: 0, told: false } },
    { wait: HOUR, does: { op: "end", job: 0, ago: 0, told: false } },
    { wait: 30 * MINUTE, does },
    { wait: 5 * MINUTE, does: { op: "pass" } },
    { wait: 30 * HOUR, does: { op: "pass" } },
  ]
  const hourly = (down: number): ReadonlyArray<Step> => [
    { wait: 0, does: { op: "wake", after: 3600, every: Option.some(3600), mode: "wake" } },
    { wait: HOUR - 30 * SECOND, does: { op: "stop" } },
    { wait: down, does: start() },
    { wait: 24 * HOUR, does: { op: "pass" } },
  ]
  const ahead = (by: number): ReadonlyArray<Step> => [
    { wait: 0, does: { op: "wake", after: 600, every: Option.none(), mode: "wake" } },
    { wait: 0, does: { op: "stop" } },
    { wait: 0, does: { op: "clock", by } },
    { wait: 0, does: start() },
    { wait: 0, does: { op: "clock", by: -by } },
    { wait: 15 * MINUTE, does: { op: "pass" } },
  ]
  const cases: ReadonlyArray<readonly [string, number, ReadonlyArray<Step>, number]> = [
    ["what came before a start in the rest, all of it at once", SPAN.start - HOUR, missed(start()), 4],
    ["the same with the alarm's row before the start is done", SPAN.start - HOUR, missed(start(0, true)), 4],
    ["the same when a job's record cannot be read at first", SPAN.start - HOUR, missed(start(1)), 4],
    ["the same when no job's record can be read at first", SPAN.start - HOUR, missed(start(3)), 4],
    ["an hourly alarm that missed one of its times in the rest", SPAN.start + 2 * HOUR, hourly(MINUTE), 25],
    ["an alarm due after a start whose clock was 5 seconds ahead", SPAN.start + 2 * HOUR, ahead(10 * MINUTE + 5 * SECOND), 1],
    ["an alarm due after a start whose clock was an hour ahead", SPAN.start + 2 * HOUR, ahead(HOUR), 1],
  ]
  for (const [what, at, steps, letters] of cases)
    it.effect(what, () =>
      Effect.gen(function* () {
        expect(yield* sameAsBase(yield* baseModel, at, steps, what)).toBe(letters)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)))

  it.effect(
    "30 random worlds, each across a rest's edges",
    () =>
      Effect.gen(function* () {
        const base = yield* baseModel
        const counts = yield* Effect.forEach(Arr.range(1, 30), (seed) => sameAsBase(base, SPAN.start - 4 * HOUR + (seed % 8) * 5 * HOUR, randomSteps(seed, WAKES), `seed ${seed}`))
        expect(Arr.reduce(counts, 0, (sum, count) => sum + count)).toBeGreaterThan(900)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000,
  )

  it.effect(
    "the same worlds with notices among the alarms: every note as many times",
    () =>
      Effect.gen(function* () {
        const base = yield* baseModel
        for (const seed of Arr.range(1, 30)) {
          const [at, steps] = [SPAN.start - 4 * HOUR + (seed % 8) * 5 * HOUR, randomSteps(seed, MIXED)]
          const before = notesIn(yield* served(base, at, steps))
          expect({ seed, notes: notesIn(yield* served(Model, at, steps)) }).toEqual({ seed, notes: before })
        }
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000,
  )
})
