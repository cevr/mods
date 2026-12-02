// A host where agy is not set up (the workbox: no agy, or an older one): the workers read agy's
// /usage through the real command line, find it missing or refusing the plugin's flags, and stay
// quiet: the report says one line, the panel lists no login, a start is held saying why, and
// nothing is logged however often they are asked. The other contracts are the memory doubles.
import { describe, expect } from "bun:test"
import { Context, Duration, Effect, Layer, Logger, Option, Path, Ref, Schedule } from "effect"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
/** The one line the pool report gives for agy here. */
const NOT_SET_UP = "agy: not set up"
import { around, makeSeen } from "../memory/doubles.ts"
import * as Model from "../model.ts"
import * as ProcessAgents from "./agents.ts"
import * as ProcessCli from "./cli.ts"

const quiet = (argv: (fake: string) => ReadonlyArray<string>) => {
  const logged: Array<string> = []
  const logger = Logger.make(({ message }) => {
    logged.push(String(message))
  })
  // What was logged while it was asked, before the test ends the held start (whose end is logged once, as every worker's).
  return Effect.gen(function* () {
    const path = yield* Path.Path
    const fake = yield* path.fromFileUrl(new URL("../../../scenarios/fake-agy.ts", import.meta.url))
    const seen = yield* makeSeen
    yield* Ref.set(seen.logins, ["main"])
    const real = Layer.merge(ProcessCli.layer(argv(fake)), ProcessAgents.layer({ argv: argv(fake), prepare: () => Effect.void, env: {} }))
    // The real command line over the doubles' (the later layer's service wins).
    const services = yield* Layer.build(Layer.provideMerge(Model.layer(), Layer.merge(around(seen), real.pipe(Layer.provide(around(seen))))))
    const workers = Context.get(services, Model.Workers)
    // Each ask reads again in the background, as the pool's report and panel ask on every tick.
    const lines = yield* workers.lines.pipe(
      Effect.flatMap((said) => Effect.when(Effect.fail("pending"), Effect.succeed(said.length !== 1 || said[0] !== NOT_SET_UP)).pipe(Effect.as(said))),
      Effect.retry({ schedule: Schedule.spaced(Duration.millis(100)), times: 100 }),
      Effect.orDie,
    )
    expect(lines).toEqual([NOT_SET_UP])
    expect(yield* workers.accounts).toEqual([])
    const started = yield* workers.start({ parent: "ses_parent", description: "worker t r1", prompt: "1 + 1", cwd: Option.none(), model: Option.none() })
    expect(started.status).toBe("latched")
    expect(started.output).toContain("agy is not set up on this host")
    expect(yield* workers.lines).toEqual([NOT_SET_UP])
      return [...logged]
  }).pipe(Effect.scoped, Effect.provide(Logger.layer([logger])))
}

describe("agy not set up on a host", () => {
  platformTest(
    "with no agy binary, the report says one line, the panel none, a start is held, and nothing is logged",
    Effect.map(quiet(() => ["/nonexistent/loop-probe-agy"]), (logged) => expect(logged).toEqual([])),
    hangGuard("process-fixture"),
  )

  platformTest(
    "with an agy that refuses the plugin's flags, the same",
    Effect.map(quiet((fake) => ["env", "FAKE_AGY_OLD=1", "bun", fake]), (logged) => expect(logged).toEqual([])),
    hangGuard("process-fixture"),
  )
})
