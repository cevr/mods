// Main cannot stay red unseen (scripts/merge-check.ts `baseNote`): the deep run after each land keeps its failed files
// per commit (`gate.ts --deep`), and the next merge check names the base's reds on its selection, or that no deep run
// is recorded. From 2026-12-16 ~05:00Z to 16:39Z cmd/prime/prime-dock-held.sim.test.tsx was red on main through three
// green land gates.
import { expect, test } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, FileSystem, Option, Stream } from "effect"
import { it } from "effect-bun-test"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { baseNote, encodeHealth, failedFiles } from "./merge-check.ts"

const DOCK = "cmd/prime/prime-dock-held.sim.test.tsx"

const JUNIT = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="3" failures="1">
  <testsuite name="mods/a.test.ts" file="mods/a.test.ts" tests="1" assertions="1" failures="0" skipped="0" time="0.1">
    <testcase name="ok" file="mods/a.test.ts" />
  </testsuite>
  <testsuite name="${DOCK}" file="./${DOCK}" tests="2" assertions="2" failures="1" skipped="0" time="0.2">
    <testcase name="bad" file="${DOCK}"><failure type="AssertionError" message="x" /></testcase>
  </testsuite>
</testsuites>`

test("a junit report's failed files are read from the repository's root", () => {
  expect(failedFiles(JUNIT)).toEqual([DOCK])
  expect(failedFiles("")).toEqual([])
})

test("the note names the base's reds on the selection, the ones outside it, a green base and an absent record", () => {
  const red = { health: { commit: "f592ddf355d7ee095656e6d056ca3ce69df08fdc", failed: [DOCK, "mods/b.test.ts"] }, behind: 0 }
  expect(baseNote("1dd77e09", Option.some(red), [DOCK])).toBe(`BASE RED: the deep run at the base f592ddf3 failed on 1 selected: ${DOCK}; 1 more outside the selection`)
  expect(baseNote("1dd77e09", Option.some({ ...red, behind: 3 }), [])).toBe("BASE RED: the deep run at f592ddf3, 3 commits before the base failed 2 more outside the selection")
  expect(baseNote("1dd77e09", Option.some({ health: { commit: "f592ddf3", failed: [] }, behind: 0 }), [DOCK])).toBe("deep run green at the base f592ddf3")
  expect(baseNote("1dd77e09", Option.none(), [DOCK])).toBe("no deep run recorded at the base 1dd77e09")
})

/** A command's stdout and exit code, from this checkout. */
const output = (command: string, args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make(command, args, { stdin: "ignore", env, extendEnv: true, forceKillAfter: "3 seconds" }))
    const [said, code] = yield* Effect.all([handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode], { concurrency: 2 })
    return { said, code: Number(code) }
  }).pipe(Effect.scoped)

it.live.layer(BunServices.layer)("the merge check reports a base red on its selection from the deep run kept at the base", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "base-health-" })
    const head = (yield* output("git", ["rev-parse", "HEAD"])).said.trim()
    yield* fs.writeFileString(`${dir}/${head}.json`, encodeHealth({ commit: head, failed: [DOCK] }))
    const run = yield* output(process.execPath, ["scripts/gate.ts", "--merge", "HEAD", "--dry-run"], { GATE_HEALTH_DIR: dir })
    expect(run.code).toBe(0)
    // A @reads all test is in every merge check's set, so the base's red on it is named.
    expect(run.said).toContain(`BASE RED: the deep run at the base ${head.slice(0, 8)} failed on 1 selected: ${DOCK}`)
  }).pipe(Effect.scoped), 120_000)
