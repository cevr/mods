// The scratch record's change mark (record-mark.ts) answers in place: a plugin's stop reads it inside one instant of the
// simulated world, so a call that waited on the platform would pass or fail by the disk's speed.
import { expect } from "bun:test"
import { Clock, Context, Effect, Exit, FileSystem, Layer, Option } from "effect"
import { hostServices } from "../../../sim/host-services.ts"
import { simulationTest } from "../../../sim/seed.ts"
import { RecordFile } from "../retention-index.ts"
import * as RecordMark from "./record-mark.ts"

simulationTest("the scratch record's mark is written and read without a wait, at the writer's clock, and a reopened one keeps it", Effect.scoped(
      Effect.gen(function* () {
        const record = `${yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: "record-mark-" })}/record.db`
        const opened = Effect.map(Layer.build(RecordMark.layerScratch(record)), Context.get(RecordFile))
        const clock = yield* Clock.Clock
        const calls = Effect.gen(function* () {
          const mark = yield* opened
          const before = yield* mark.changedAt(record)
          yield* mark.touch
          const again = yield* opened
          return [before, yield* again.changedAt(record)]
        }).pipe(Effect.provideService(Clock.Clock, { ...clock, currentTimeMillis: Effect.succeed(1234) }))
        // Started at once and looked at in the same tick: a fiber that waited on anything has no exit yet.
        const fiber = yield* Effect.forkChild(calls, { startImmediately: true })
        expect(Option.fromNullishOr(fiber.pollUnsafe())).toEqual(Option.some(Exit.succeed([Option.none(), Option.some(1234)])))
      }),
    ).pipe(Effect.provide(hostServices)))
