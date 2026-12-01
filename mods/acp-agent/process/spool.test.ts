// The spool two plugin instances serve: a call none of them owns.
import { describe, expect } from "bun:test"
import { Clock, Context, Duration, Effect, FileSystem, Layer, Option, Path, Ref, Schedule } from "effect"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { Spool } from "../service.ts"
import { callFile, decodeReply, encodeCall, replyFile } from "../spool.ts"
import * as ProcessSpool from "./spool.ts"

describe("the spool two instances serve", () => {
  platformTest(
    "a call no instance owns is answered once, and only after the wait",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "acp-spool-" })
      const answered = yield* Ref.make(0)
      const serveOne = Effect.gen(function* () {
        const services = yield* Layer.build(ProcessSpool.layer(dir, Duration.seconds(1)))
        yield* Context.get(services, Spool).serve(
          () => Effect.succeed(false),
          (call) => Ref.update(answered, (count) => count + 1).pipe(Effect.as({ id: call.id, ok: false, text: "This cell belongs to no running agy worker." })),
        )
      })
      yield* serveOne
      yield* serveOne
      const call = { id: "c1", conversationId: "conv-gone", code: "1" }
      const written = yield* Clock.currentTimeMillis
      yield* fs.writeFileString(path.join(dir, callFile(call.id)), encodeCall(call))
      const reply = path.join(dir, replyFile(call.id))

      const text = yield* fs.readFileString(reply).pipe(Effect.retry({ schedule: Schedule.spaced(Duration.millis(100)), times: 60 }))
      expect(Option.map(decodeReply(text), (said) => said.text)).toEqual(Option.some("This cell belongs to no running agy worker."))
      // Not before the wait; and once: the call is gone, claimed by one rename, so no other instance can answer it.
      expect((yield* Clock.currentTimeMillis) - written).toBeGreaterThanOrEqual(1000)
      expect(yield* fs.exists(path.join(dir, callFile(call.id)))).toBe(false)
      expect(yield* Ref.get(answered)).toBe(1)
    }),
    hangGuard("short-fixture"),
  )
})
