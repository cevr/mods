// The record survives the home process: a new supervisor over the same file and the same provider adopts the
// boxes the old one recorded, reaps them when their subagent ends, retries a removal the old one failed, and
// recreates a box whose create the old process never finished.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Effect, FileSystem, Option, Schema } from "effect"
import { boxNameOf, secretName } from "../instabox.ts"
import { fakeInstabox, type FakeInstabox } from "../fake.ts"
import { BoxRecord, type RecordStore } from "../record.ts"
import { Boxes, type BoxesService } from "../service.ts"
import { layer } from "../supervisor.ts"
import { fileOf, make } from "./record.ts"

const config = { secrets: [secretName("GH_TOKEN")] }
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(BoxRecord))

/** A record file in a scratch folder removed with the test's scope. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "box-record-" })
  const file = `${dir}/opencode-box/record.json`
  return { file, store: yield* make(file) }
})

const recordAt = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return yield* decode(yield* fs.readFileString(file))
  })

/** One home process: a fresh supervisor over the record and the provider; nothing else carries over. */
const home = <A, E, R>(store: RecordStore["Service"], fake: FakeInstabox, body: (boxes: BoxesService) => Effect.Effect<A, E, R>) =>
  Effect.provide(
    Effect.gen(function* () {
      return yield* body(yield* Boxes)
    }),
    layer(fake, { cap: 2, record: store }),
  )

describe("box record across a home restart", () => {
  it.effect("the record lives in the state folder", () =>
    Effect.sync(() => {
      expect(fileOf(Option.some("/state"), "/home/someone")).toBe("/state/opencode-box/record.json")
      expect(fileOf(Option.none(), "/home/someone")).toBe("/home/someone/.local/state/opencode-box/record.json")
      expect(fileOf(Option.some(""), "/home/someone")).toBe("/home/someone/.local/state/opencode-box/record.json")
    }),
  )

  it.effect("a new process adopts the recorded box (written before create, owner-only) and reaps it when its subagent ends", () =>
    Effect.gen(function* () {
      const { file, store } = yield* scratch
      const seen: Array<boolean> = []
      const fake = fakeInstabox({
        afterCreate: (name) =>
          Effect.map(Effect.orDie(store.read), (record) => {
            seen.push(record.boxes.some((entry) => entry.name === name && entry.phase === "creating"))
          }),
      })
      yield* home(store, fake, (boxes) => Effect.andThen(boxes.request("ses_a", config), boxes.reconcile()))
      expect(seen).toEqual([true])
      expect(fake.boxes.has(boxNameOf("ses_a"))).toBe(true)
      const fs = yield* FileSystem.FileSystem
      expect(((yield* fs.stat(file)).mode & 0o777).toString(8)).toBe("600")
      yield* home(store, fake, (boxes) =>
        Effect.gen(function* () {
          const before = yield* boxes.state("ses_a")
          expect(before.recorded).toBe(true)
          expect(before.box).toEqual(Option.some(boxNameOf("ses_a")))
          yield* boxes.reconcile()
          expect((yield* boxes.state("ses_a")).status).toBe("running")
          expect(fake.created.length).toBe(1)
          yield* boxes.sessionDeleted("ses_a")
        }),
      )
      expect(fake.boxes.has(boxNameOf("ses_a"))).toBe(false)
      expect(fake.removeViolations).toEqual([])
      expect((yield* recordAt(file)).boxes).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.effect("a removal the old process failed stays recorded and the new process retries it", () =>
    Effect.gen(function* () {
      const { file, store } = yield* scratch
      const fake = fakeInstabox({ removeFails: (_box, attempt) => attempt === 1 })
      yield* home(store, fake, (boxes) =>
        Effect.gen(function* () {
          yield* boxes.request("ses_a", config)
          yield* boxes.reconcile()
          yield* boxes.handBack("ses_a")
        }),
      )
      expect(fake.boxes.has(boxNameOf("ses_a"))).toBe(true)
      expect((yield* recordAt(file)).boxes.map((entry) => [entry.phase, entry.ending, entry.failed])).toEqual([["removing", "handback", true]])
      yield* home(store, fake, (boxes) => boxes.reconcile())
      expect(fake.boxes.has(boxNameOf("ses_a"))).toBe(false)
      expect((yield* recordAt(file)).boxes).toEqual([])
      expect(fake.removeViolations).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.effect("a create the old process recorded but never made is made by the new one, at the back of the queue", () =>
    Effect.gen(function* () {
      const { store } = yield* scratch
      const fake = fakeInstabox()
      // The old process recorded ses_a's box and queued ses_b, then died before its create call.
      yield* store.write({
        held: [],
        queue: [{ session: "ses_b", config: { secrets: [] } }],
        boxes: [{ session: "ses_a", name: boxNameOf("ses_a"), config: { secrets: [] }, phase: "creating", ending: "live", failed: false }],
      })
      yield* home(store, fake, (boxes) => boxes.reconcile())
      expect(fake.created.map((spec) => spec.name)).toEqual([boxNameOf("ses_b"), boxNameOf("ses_a")])
      expect(fake.boxes.size).toBe(2)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.effect("an unreadable record fails the home instead of forgetting its boxes", () =>
    Effect.gen(function* () {
      const { file, store } = yield* scratch
      yield* store.write({ held: [], queue: [], boxes: [] })
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(file, "{ not json")
      const exit = yield* Effect.exit(home(store, fakeInstabox(), () => Effect.void))
      expect(exit._tag).toBe("Failure")
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )
})
