// The box-per-subagent life-cycle laws (mods/box/BoxPerSubagent.tla), owed by units 2 and 3: model-based tests
// over seeded random interleavings of subagent and server steps, including restarts, create and remove failures.
import { describe, expect } from "bun:test"
import { Effect, Option } from "effect"
import { boxNameOf, secretName, type BoxSpec } from "./instabox.ts"
import { fakeInstabox } from "./fake.ts"
import { owedLaw } from "./owed.ts"
import { interleave, withBoxes, type Life, type World } from "./scenario.ts"
import type { BoxesService } from "./service.ts"

const SEEDS = [1, 2, 3, 4, 5, 6]

const lifeOf = (world: World, session: string): Option.Option<Life> => Option.fromUndefinedOr(world.life.get(session))
const isNonLive = (life: Life): boolean => life === "handback" || life === "cancelled" || life === "deleted"
const isNonLiveNow = (world: World, session: string): boolean => Option.match(lifeOf(world, session), { onNone: () => false, onSome: isNonLive })
const isLive = (life: Option.Option<Life>): boolean => Option.match(life, { onNone: () => false, onSome: (value) => value === "queued" || value === "running" || value === "waiting" })
const removeAttempted = (world: World, box: string): boolean => world.fake.calls.some((call) => call.op === "remove" && call.box === box)

const script = (seed: number) => ({
  createFails: (_spec: BoxSpec, attempt: number) => seed % 3 === 0 && attempt === 1,
  removeFails: (_box: string, attempt: number) => seed % 4 === 0 && attempt === 1,
})

const boxConfig = { secrets: [secretName("GH_TOKEN")] }

describe("box-per-subagent life-cycle laws", () => {
  owedLaw("NoOrphanBox", "a box with no live subagent is eventually removed, also after a restart between create and the record", () =>
    Effect.gen(function* () {
      for (const seed of SEEDS) {
        yield* interleave(
          seed,
          (world) =>
            Effect.sync(() => {
              for (const session of world.sessions) {
                const box = boxNameOf(session)
                if (isNonLiveNow(world, session) && world.fake.boxes.has(box)) {
                  // A box still there after its subagent ended must be a failed removal, visible until retried.
                  expect(removeAttempted(world, box)).toBe(true)
                  expect(world.action).not.toBe("reconcile")
                }
              }
            }),
          script,
        )
      }
      // The record is written BEFORE create, and a restart after create cannot lose the box to the reaper.
      let service: Option.Option<BoxesService> = Option.none()
      let recordedAtCreate = false
      const fake = fakeInstabox({
        afterCreate: (name) => {
          if (name !== boxNameOf("ses_a")) return Effect.void
          return Option.match(service, {
            onNone: () => Effect.void,
            onSome: (boxes) =>
              boxes.state("ses_a").pipe(
                Effect.tap((state) =>
                  Effect.sync(() => {
                    recordedAtCreate = state.recorded
                  }),
                ),
                Effect.orDie,
                Effect.asVoid,
              ),
          })
        },
      })
      yield* withBoxes(fake, 1, (boxes) =>
        Effect.gen(function* () {
          service = Option.some(boxes)
          yield* boxes.request("ses_a", boxConfig)
          yield* boxes.reconcile()
          expect(recordedAtCreate).toBe(true)
          yield* boxes.restart()
          yield* boxes.sessionDeleted("ses_a")
          yield* boxes.reconcile()
          expect(fake.boxes.has(boxNameOf("ses_a"))).toBe(false)
        }),
      )
    }),
  )

  owedLaw("NoBoxlessRun", "a boxed subagent runs no tool anywhere but its box; with no ready box a call waits or fails with a named reason", () =>
    Effect.gen(function* () {
      for (const seed of SEEDS) {
        yield* interleave(
          seed,
          (world) =>
            Effect.sync(() => {
              expect(world.fake.home.size).toBe(0)
              const own = world.sessions.map((session) => boxNameOf(session))
              for (const call of world.fake.calls) {
                if (call.op === "exec") expect(Option.exists(Option.fromUndefinedOr(call.box), (box) => own.includes(box))).toBe(true)
              }
              if (Option.isSome(world.lastTool)) {
                const tool = world.lastTool.value
                if (tool.result.kind === "ran") expect(tool.box).toEqual(Option.some(boxNameOf(tool.session)))
                else expect(["box-creating", "box-paused", "box-not-ready", "cert-expired", "box-removing"]).toContain(tool.result.reason)
              }
            }),
          (seed) => ({
            ...script(seed),
            execFails: (box) => {
              if (seed % 3 === 0 && box === boxNameOf("ses_a")) return Option.some("cert-expired" as const)
              return Option.none()
            },
          }),
        )
      }
    }),
  )

  owedLaw("CapHolds", "at most N boxes exist or are being created, creates run concurrently up to N, and a failed create takes a new ticket at the back", () =>
    Effect.gen(function* () {
      for (const seed of SEEDS) {
        yield* interleave(
          seed,
          (world) =>
            Effect.sync(() => {
              expect(world.fake.boxes.size).toBeLessThanOrEqual(1)
              const ordered = world.order.filter((session, index) => world.order.indexOf(session) === index)
              for (let index = 0; index < ordered.length; index++) {
                const earlier = ordered[index]
                if (!earlier || !isLive(lifeOf(world, earlier))) continue
                if (world.fake.boxes.has(boxNameOf(earlier))) continue
                for (const later of ordered.slice(index + 1)) {
                  expect(world.fake.boxes.has(boxNameOf(later))).toBe(false)
                }
              }
            }),
          script,
        )
      }
    }),
  )

  owedLaw("HeldStartsHoldNoBox", "a subagent held by the pool has no box yet", () =>
    Effect.gen(function* () {
      for (const seed of SEEDS) {
        yield* interleave(
          seed,
          (world) =>
            Effect.gen(function* () {
              for (const session of world.sessions) {
                const life = lifeOf(world, session)
                if (!Option.exists(life, (value) => value === "held")) continue
                const box = boxNameOf(session)
                expect(world.fake.boxes.has(box)).toBe(false)
                expect(world.fake.created.some((spec) => spec.name === box)).toBe(false)
                const state = yield* world.boxes.state(session)
                expect(state.recorded).toBe(false)
                expect(Option.isNone(state.box)).toBe(true)
              }
            }),
          script,
        )
      }
    }),
  )

  owedLaw("OneBoxOneSubagent", "one box belongs to one subagent: never shared, never reused across subagents", () =>
    Effect.gen(function* () {
      for (const seed of SEEDS) {
        yield* interleave(
          seed,
          (world) =>
            Effect.sync(() => {
              const own = world.sessions.map((session) => boxNameOf(session))
              for (const name of world.fake.boxes.keys()) expect(own).toContain(name)
              for (const spec of world.fake.created) expect(own).toContain(spec.name)
              if (Option.isSome(world.lastTool)) {
                const tool = world.lastTool.value
                if (tool.result.kind === "ran") expect(tool.box).toEqual(Option.some(boxNameOf(tool.session)))
              }
            }),
          script,
        )
      }
      // A finished subagent's box that failed to remove is not handed to the next subagent.
      const fake = fakeInstabox({ removeFails: (_box, attempt) => attempt === 1 })
      yield* withBoxes(fake, 1, (boxes) =>
        Effect.gen(function* () {
          yield* boxes.request("ses_a", boxConfig)
          yield* boxes.reconcile()
          yield* boxes.cancel("ses_a")
          expect(fake.boxes.has(boxNameOf("ses_a"))).toBe(true)
          yield* boxes.request("ses_b", boxConfig)
          yield* boxes.reconcile()
          yield* boxes.reconcile()
          expect(fake.boxes.has(boxNameOf("ses_b"))).toBe(true)
          expect(fake.boxes.has(boxNameOf("ses_a"))).toBe(false)
          expect(fake.created.every((spec) => spec.name === boxNameOf("ses_a") || spec.name === boxNameOf("ses_b"))).toBe(true)
        }),
      )
    }),
  )

  owedLaw("RemovedMeansRemoved", "hand-back or cancel removes the box only after the pushed branch and request file are checked; a failed removal is retried and visible", () =>
    Effect.gen(function* () {
      for (const seed of SEEDS) {
        yield* interleave(
          seed,
          (world) =>
            Effect.sync(() => {
              expect(world.fake.removeViolations).toEqual([])
              for (const session of world.sessions) {
                const box = boxNameOf(session)
                if (isNonLiveNow(world, session) && world.fake.boxes.has(box)) expect(removeAttempted(world, box)).toBe(true)
              }
            }),
          script,
        )
      }
      const fake = fakeInstabox({ removeFails: (_box, attempt) => attempt === 1 })
      yield* withBoxes(fake, 1, (boxes) =>
        Effect.gen(function* () {
          yield* boxes.request("ses_a", boxConfig)
          yield* boxes.reconcile()
          yield* boxes.tool("ses_a", { tool: "write", path: "work/note.txt", content: "hi" })
          yield* boxes.handBack("ses_a")
          expect(fake.boxes.has(boxNameOf("ses_a"))).toBe(true)
          yield* boxes.reconcile()
          expect(fake.boxes.has(boxNameOf("ses_a"))).toBe(false)
          expect(fake.removeViolations).toEqual([])
        }),
      )
    }),
  )
})
