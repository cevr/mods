// @reads all
// @reads-reason nonliteral subprocess arguments at scripts/no-herdr.test.ts: git grep over every tracked file, less the allowed globs
// The law that Herdr and Herdr Core (`herdr`, `herdr-core`, its `hc` binary) stay gone from the
// dotfiles (owner, 2026-11-30: Rex is the only pane host, on the Mac, the workbox and the phone): no
// tracked file names herdr, and none calls hc, outside the short list below.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, Path, Stream } from "effect"
import { expect, it } from "effect-bun-test"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { hangGuard } from "../tests/hang-guard.ts"

/**
 * Where the words may stay: research history, the measured perf notes, the files the owner's
 * orchestrator edits itself (claude/settings.json, zshrc, codex/config.toml), the vendored and
 * built trees (skills/.system, skills/rex, .build, the digest page's minified bundle) and this law.
 */
const ALLOWED = [
  "docs/research/**",
  "opencode/notes/**",
  "claude/settings.json",
  "zshrc",
  "codex/config.toml",
  "skills/.system/**",
  "skills/rex/**",
  ".build/**",
  "opencode/mods/digest/page/dist/**",
  "opencode/scripts/no-herdr.test.ts",
]

/** The repository's root, from this file's URL (opencode/scripts). */
const root = Effect.gen(function* () {
  const path = yield* Path.Path
  return yield* path.fromFileUrl(new URL("../..", import.meta.url))
})

/** `git grep` over the tracked text files, less the allowed ones: the matching lines (`file:line:text`). */
const grep = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const cwd = yield* root
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(ChildProcess.make("git", ["grep", "-I", "-n", ...args, "--", ".", ...ALLOWED.map((each) => `:(exclude,glob)${each}`)], {
      cwd,
      stdin: "ignore",
      forceKillAfter: "3 seconds",
    }))
    const [output, code] = yield* Effect.all([child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode], { concurrency: 2 })
    // Exit 1: no line matched; anything above it is a failed grep, never a pass.
    expect(Number(code)).toBeLessThanOrEqual(1)
    return output.split("\n").filter((line) => line !== "")
  }).pipe(Effect.scoped)

it.live.layer(BunServices.layer)("no tracked file names herdr or herdr-core", () =>
  Effect.gen(function* () {
    expect(yield* grep(["-i", "-e", "herdr"])).toEqual([])
  }),
  hangGuard("process-fixture"),
)

it.live.layer(BunServices.layer)("no tracked file calls the hc binary or names its units", () =>
  Effect.gen(function* () {
    expect(yield* grep(["-w", "-e", "hc"])).toEqual([])
  }),
  hangGuard("process-fixture"),
)
