// @reads sim cmd/wake/fixtures/automation-probe/server.ts
// @reads-indirect sim/** cmd/wake/fixtures/automation-probe/**
// accept: one at a time (it bounds a real boot of the fork).
// R0 of the fold (mods/wake/SPEC.md): the automations the fold builds on are what the pin installs. One boot of the
// fork (OPENCODE_DEV, as every real acceptance run has it) through its SDK in a scratch home on a scripted model
// (tests/host-laws/real.ts, the host laws' own runner), with the trace probe
// (cmd/wake/fixtures/automation-probe/server.ts) loaded from config as the owner loads any plugin. Each step of
// the trace is one test: a plugin creates a code row for a session, lists it, the scheduler runs it at its time
// and the program's call of a plugin tool carries the row's id, the list then shows it done, and delete removes it.
//
// What the pin does not have, and no law of the fold may need: a run-now on the plugin's API
// (`ctx.experimental.automation` is create, list, delete; run-now is the HTTP route `automation.run` only).
import * as BunServices from "@effect/platform-bun/BunServices"
import { Config, Deferred, Effect, Fiber, FileSystem, Option, Path, Schema, Stream } from "effect"
import { describe, expect, it } from "effect-bun-test"
import { ChildProcessSpawner } from "effect/process"
import { NO_FREE_MODELS, releaseFlags } from "../../scripts/release-flags.ts"
import { KEPT, outcome } from "../../sim/law-names.ts"
import { hangGuard } from "../../tests/hang-guard.ts"
import { matchingInput, scratchInput } from "../../tests/read-path.ts"
import { checkoutBunCommand } from "../../tests/scratch-child.ts"
import { scratchRoot } from "../../tests/scratch.ts"
import { STEPS } from "./fixtures/automation-probe/server.ts"

/** How long the real boot may take before it is stopped. */
const BOOT = "6 minutes"
/** A path as a module specifier in source text. */
const quoted = Schema.encodeSync(Schema.fromJsonString(Schema.String))
const Result = Schema.fromJsonString(Schema.Struct({ lines: Schema.Array(Schema.String) }))

/** A child's whole output, as text. */
const text = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.mkString)

/** One real boot with the trace probe: its outcome lines, or one line saying why the run failed. */
const boot = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fork = yield* Config.String("OPENCODE_DEV")
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "automation-pin-" })
  const home = path.join(base, "home")
  yield* fs.makeDirectory(home)
  // The probe as a package the host loads from a scratch folder: its server module is the checkout's.
  const probe = path.join(base, "probe")
  yield* fs.makeDirectory(probe)
  yield* fs.writeFileString(path.join(probe, "package.json"), '{"name":"automation-law-probe","type":"module","exports":{"./server":"./server.ts"}}')
  yield* fs.writeFileString(path.join(probe, "server.ts"), `export { default } from ${quoted(matchingInput("cmd/wake/fixtures/automation-probe/server.ts"))}\n`)
  const scratch = {
    HOME: home,
    TMPDIR: scratchRoot(),
    SIM_REAL_BASE: base,
    SIM_REAL_PROBE: probe,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local/share"),
    XDG_STATE_HOME: path.join(home, ".local/state"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
  }
  const command = checkoutBunCommand("tests/host-laws/real.ts", {
    scratch,
    external: { SIM_REAL_FORK: path.resolve(fork) },
    values: { OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_FLAGS: releaseFlags(""), ...NO_FREE_MODELS },
  })
  // The child runs in a process group of its own; the scope's end stops the group.
  const child = yield* spawner.spawn(command)
  const output = yield* Effect.all([text(child.stdout), text(child.stderr)], { concurrency: 2 }).pipe(Effect.forkScoped)
  const code = yield* child.exitCode.pipe(Effect.timeoutOption(BOOT))
  const result = path.join(base, "result.json")
  const done = Option.isSome(code) && code.value === 0 && (yield* fs.exists(scratchInput(result)))
  if (!done) {
    const said = yield* Fiber.join(output).pipe(Effect.timeoutOption("5 seconds"))
    const [stdout, stderr] = Option.getOrElse(said, () => ["", ""])
    return [`the real run failed (exit ${Option.getOrElse(code, () => "none: it ran past its time")}):\n${stdout}\n${stderr}`]
  }
  return (yield* fs.readFileString(scratchInput(result)).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Result)))).lines
}).pipe(
  Effect.scoped,
  Effect.catch((error) => Effect.succeed([`the real run failed: ${String(error)}`])),
)

/** The one boot, shared by every step's test: the first test starts it, the rest wait for its lines. */
const shared = { boot: Option.none<Deferred.Deferred<ReadonlyArray<string>>>() }
const lines = Effect.gen(function* () {
  if (Option.isSome(shared.boot)) return yield* Deferred.await(shared.boot.value)
  const started = yield* Deferred.make<ReadonlyArray<string>>()
  shared.boot = Option.some(started)
  yield* Deferred.complete(started, boot)
  return yield* Deferred.await(started)
})

describe("the automation API a plugin sees on the pin", () => {
  for (const name of STEPS)
    it.live.layer(BunServices.layer)(
      name,
      () =>
        Effect.gen(function* () {
          expect(outcome(yield* lines, name)).toEqual([`${KEPT}${name}`])
        }),
      hangGuard("long-fork-scenario"),
    )
})
