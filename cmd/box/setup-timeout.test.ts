// The setup time limit's option: the subagent tool's box schema names setupTimeoutSeconds, configOf keeps it, and an
// out-of-range value is refused with a named reason before any box is asked for.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Effect, FileSystem, Path, Schema } from "effect"
import { gitInit } from "../../tests/git-repo.ts"
import { runner, type Run } from "@dotfiles/opencode-box/process/run"
import { BoxAsk, BoxField, configOf } from "./server.ts"

const ok = (run: Run, cwd: string, ...argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const ran = yield* run(cwd, argv)
    if (ran.exitCode !== 0) return yield* Effect.die(argv.join(" ") + ": " + ran.stderr)
    return new TextDecoder().decode(ran.stdout).trim()
  })

describe("the setup time limit option", () => {
  it.live("the box option docs name setupTimeoutSeconds, it decodes, and configOf keeps and validates it", () =>
    Effect.gen(function* () {
      const document = Schema.toJsonSchemaDocument(Schema.Struct({ box: BoxField }))
      const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(document.schema)
      expect(json).toContain("setupTimeoutSeconds")
      expect(json).toContain("3600")
      const asked = Schema.decodeUnknownSync(BoxAsk)({ workspace: "/tmp/x", setup: "true", setupTimeoutSeconds: 900 })
      expect(asked.setupTimeoutSeconds).toBe(900)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const run = yield* runner
      const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "box-timeout-fields-" }))
      const workspace = path.join(dir, "workspace")
      yield* fs.makeDirectory(workspace, { recursive: true })
      yield* Effect.sync(() => gitInit(workspace, ["-q", "-b", "unit"]))
      yield* ok(run, workspace, "git", "config", "user.name", "Home")
      yield* ok(run, workspace, "git", "config", "user.email", "home@example.invalid")
      yield* fs.writeFileString(path.join(workspace, "a.txt"), "one\n")
      yield* ok(run, workspace, "git", "add", "a.txt")
      yield* ok(run, workspace, "git", "commit", "-q", "-m", "first")
      const config = yield* configOf(run, { workspace, setup: "true", setupTimeoutSeconds: 900 })
      expect(config.setupTimeoutSeconds).toBe(900)
      const refused = yield* Effect.flip(configOf(run, { workspace, setup: "true", setupTimeoutSeconds: 3601 }))
      expect(refused.message).toContain("1 to 3600")
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )
})
