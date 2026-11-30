// @reads all
// @reads-reason dynamically loaded module at tests/kernel/run.ts: the child tests/primaries/run.ts loads the fork's SDK through loadKernelSdk, the approved loader
// The orchestrator as the one primary agent, in real OpenCode across a restart that adds the plugin: one run of the
// fork through its SDK (tests/primaries/run.ts) in a scratch home, on a scripted model. Without the plugin the host
// offers build and plan, and a root on build, one on plan and one an agent cycle moved to plan each take a turn on a
// model the owner picked. With it the agent list offers the orchestrator alone; each of those roots answers its next
// prompt as the orchestrator, with its section, recorded on the session and on the model picked for it; plan's mode
// texts, which reached the requests before, reach none; and the roles and general start as before. It needs
// OPENCODE_DEV (the fork); the TUI's side is tests/orchestrator-tab.test.ts.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Config, Effect, Fiber, FileSystem, Option, Path, Schema, Stream } from "effect"
import { describe, expect, it } from "effect-bun-test"
import { ChildProcessSpawner } from "effect/process"
import { PLAN_SELECTED, PLAN_UNSELECTED } from "../mods/orchestrate/primary.ts"
import { ORCHESTRATOR } from "../mods/orchestrate/role.ts"
import { externalInput, scratchInput } from "./read-path.ts"
import { checkoutBunCommand } from "./scratch-child.ts"
import { PICKED, Result } from "./primaries/result.ts"
import { hangGuard } from "./hang-guard.ts"

/** How long the real run may take before it is stopped. */
const LIMIT = "2 minutes"

const text = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.mkString)

/** The run's result, from one real run; a failed run fails with its output. */
const boot = (fork: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "primaries-e2e-" })
    const home = path.join(base, "home")
    const temp = path.join(base, "tmp")
    yield* fs.makeDirectory(home)
    yield* fs.makeDirectory(temp)
    const command = checkoutBunCommand("tests/primaries/run.ts", {
      scratch: {
        HOME: home,
        TMPDIR: temp,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        XDG_DATA_HOME: path.join(home, ".local/share"),
        XDG_STATE_HOME: path.join(home, ".local/state"),
        XDG_CACHE_HOME: path.join(home, ".cache"),
        PRIMARIES_BASE: base,
      },
      external: { PRIMARIES_FORK: path.resolve(fork) },
      checkout: { PRIMARIES_PLUGIN: "cmd/orchestrate" },
      values: { OPENCODE_DISABLE_MODELS_FETCH: "1" },
    })
    // The child runs in a process group of its own; the scope's end stops the group.
    const child = yield* spawner.spawn(command)
    const output = yield* Effect.all([text(child.stdout), text(child.stderr)], { concurrency: 2 }).pipe(Effect.forkScoped)
    const code = yield* child.exitCode.pipe(Effect.timeoutOption(LIMIT))
    const result = scratchInput(path.join(base, "result.json"))
    if (Option.isSome(code) && code.value === 0 && (yield* fs.exists(result)))
      return yield* fs.readFileString(result).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Result))))
    const said = Option.getOrElse(yield* Fiber.join(output).pipe(Effect.timeoutOption("5 seconds")), () => ["", ""])
    return yield* Effect.die(`the real run failed (exit ${Option.getOrElse(code, () => "none: it ran past its time")}):\n${said.join("\n")}`)
  }).pipe(Effect.scoped)

describe("the orchestrator, the one primary agent, in real OpenCode", () => {
  it.live.layer(BunServices.layer)(
    "the agent list offers only the orchestrator, and a root on build or plan answers its next prompt as it, on its own model",
    () =>
      Effect.gen(function* () {
        const fork = yield* Config.option(Config.String("OPENCODE_DEV"))
        if (Option.isNone(fork)) return yield* Effect.logWarning("tests/primaries.test.ts: skipped. Set OPENCODE_DEV to the fork.")
        const result = yield* boot(fork.value)
        expect(result.offered.before).toEqual(expect.arrayContaining(["build", "plan"]))
        expect(result.offered.after).toEqual([ORCHESTRATOR])
        const shown = { agent: ORCHESTRATOR, model: PICKED }
        expect(result.moved).toEqual({ build: shown, plan: shown, tabbed: shown })
        // One request each (the model answers in one step), carrying the section.
        expect(result.sectioned).toEqual({ build: [true], plan: [true], tabbed: [true] })
        expect(result.planMode.before).toBeGreaterThan(0)
        expect(result.planMode.after).toBe(0)
        expect(result.kept).toEqual({ implementor: "implementor", verifier: "verifier", worker: "worker", general: "general" })
      }),
    hangGuard("fork-turn"),
  )

  it.live.layer(BunServices.layer)("the plan texts primary.ts cuts are the fork's own, word for word", () =>
    Effect.gen(function* () {
      const fork = yield* Config.option(Config.String("OPENCODE_DEV"))
      if (Option.isNone(fork)) return yield* Effect.logWarning("tests/primaries.test.ts: skipped. Set OPENCODE_DEV to the fork.")
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const plan = yield* fs.readFileString(externalInput(path.join(path.resolve(fork.value), "packages/core/src/plugin/plan.ts")))
      for (const words of [PLAN_SELECTED.from, PLAN_SELECTED.to, PLAN_UNSELECTED]) expect([words, plan.includes(words)]).toEqual([words, true])
    }),
  )
})
