// @reads scripts/kernel-eval/fake/*.txt
// The kernel eval's laws, with no model: every grader passes its task's reference result and fails its near miss and
// the untouched fixture; each failure class is named for the answer that shows it; every fake script parses into its
// task's turns; the host tools keep to the scratch directory and run a background command to its end; an episode on
// the Bun engine runs the real worker through the plugin, restores a binding after the harness kills it, and grades
// the files; the report lists every Luau failure verbatim and ranks the changes by count.
import { describe, expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { Effect, Exit, FileSystem, Option, Path } from "effect"
import { it } from "effect-bun-test"
import { emptyUsage, thinkingOf } from "../memory-eval/api.ts"
import { classify } from "./classify.ts"
import { type CellRecord, type EpisodeResult, LIMITS, runEpisode } from "./episode.ts"
import { loadScript, parseScript, positionOf } from "./model.ts"
import { report } from "./report.ts"
import { type Files, passed, TASKS } from "./tasks.ts"
import { globRegExp, hostTools, Recorder } from "./tools.ts"

const SEEN = { calls: [{ turn: 0, name: "shell", input: '{"command":"sh check.sh","background":true}', ok: true }], maxInFlight: 4 }

describe("the graders", () => {
  test.each(TASKS.map((task) => [task.id, task] as const))("%s: the reference passes, its near miss and the untouched fixture fail", (_id, task) => {
    const solved: Files = task.solve(task.fixture)
    expect(task.grade(solved, SEEN).filter((check) => !check.ok)).toEqual([])
    expect(passed(task.grade(task.spoil(solved), SEEN))).toBe(false)
    expect(passed(task.grade(task.fixture, SEEN))).toBe(false)
  })

  test("what a cell called counts: a second turn that reads the records again, or reads in sequence, fails", () => {
    const keep = TASKS.find((task) => task.id === "keep-value")!
    expect(passed(keep.grade(keep.solve(keep.fixture), { calls: [{ turn: 1, name: "read", input: '{"path":"records.txt"}', ok: true }], maxInFlight: 1 }))).toBe(false)
    const parallel = TASKS.find((task) => task.id === "parallel")!
    expect(passed(parallel.grade(parallel.solve(parallel.fixture), { calls: [], maxInFlight: 1 }))).toBe(false)
  })

  test("twelve tasks, each with a prompt that names no language", () => {
    expect(TASKS.length).toBe(12)
    for (const task of TASKS) for (const turn of task.turns) expect(turn).not.toMatch(/luau|typescript|javascript|\blua\b/i)
  })
})

describe("the failure classes", () => {
  test.each([
    ["tools.list is not a tool here", false, "missing-helper"],
    ["cell:1: attach: images are not available on this engine (luau); nothing was attached", false, "no-attach"],
    ["cell:2: attempt to call missing method 'wait' of table", false, "no-handles"],
    ["[new kernel; 0 bindings restored, 1 lost: people]\ncell:2: attempt to iterate over a nil value", true, "bindings-lost"],
    ["The kernel worker exited (SIGKILL)", false, "worker"],
    ["ParseError: cell:2: Unexpected '!='; did you mean '~='?", false, "syntax"],
    ["File not found: config/settings.json", false, "tool-failed"],
    ["cell:3: attempt to concatenate nil with string", false, "idiom"],
    ["something nobody foresaw", false, "other"],
  ] as const)("%s → %s", (answer, afterRestart, id) => {
    expect(classify(answer, afterRestart).id).toBe(id)
  })
})

describe("the fake model", () => {
  test("a script's turns and cells, and where a conversation stands", () => {
    const script = parseScript("=== turn\n--- cell\na = 1\n--- cell\nreturn a\n--- say\nDone.\n=== turn\n--- say\nNothing to do.\n")
    expect(script).toEqual([{ cells: ["a = 1", "return a"], say: "Done." }, { cells: [], say: "Nothing to do." }])
    expect(positionOf([{ role: "user", content: [{ type: "text", text: "go" }] }, { role: "assistant", content: [] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "" }] }])).toEqual({ turn: 0, step: 1 })
  })

  it.live.layer(BunServices.layer)("every task has a script per engine with one turn per prompt turn", () =>
    Effect.forEach(TASKS, (task) =>
      Effect.forEach(["bun", "luau"], (engine) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const text = yield* fs.readFileString(yield* path.fromFileUrl(new URL(`./fake/${task.id}.${engine}.txt`, import.meta.url)))
          expect(parseScript(text).length).toBe(task.turns.length)
          yield* loadScript(task.id, engine)
        }),
      ),
    ),
  )
})

describe("the host tools", () => {
  test("a glob reaches any folders with **, one with *, either with {a,b}", () => {
    expect(["notes/a.md", "notes/x/y/b.md", "notes/c.txt"].filter((path) => globRegExp("notes/**/*.md").test(path))).toEqual(["notes/a.md", "notes/x/y/b.md"])
    expect(globRegExp("data/*.{csv,tsv}").test("data/a.tsv")).toBe(true)
    expect(globRegExp("data/*.csv").test("data/x/a.csv")).toBe(false)
  })

  it.live.layer(BunServices.layer)("they keep to the scratch directory, refuse an ambiguous edit, and run a background command to its end", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "kernel-eval-tools-" })
        const recorder = new Recorder()
        const runtime = yield* hostTools(dir, recorder)
        const failure = (exit: Exit.Exit<unknown, { readonly message: string }>) => Exit.match(exit, { onSuccess: () => "", onFailure: (cause) => Option.getOrElse(Option.map(Exit.findErrorOption(exit), (error) => error.message), () => String(cause)) })
        expect(failure(yield* Effect.exit(runtime.call("read", { path: "../outside.txt" })))).toContain("outside the working directory")
        yield* runtime.call("write", { path: "a/b.txt", content: "x x" })
        expect(failure(yield* Effect.exit(runtime.call("edit", { path: "a/b.txt", oldString: "x", newString: "y" })))).toContain("Found 2 matches")
        expect((yield* runtime.call("glob", { pattern: "**/*.txt" })).output).toBe("a/b.txt")
        const started = yield* runtime.call("shell", { command: "printf one; sleep 0.2; printf two", background: true })
        expect(started.output).toMatchObject({ state: "running" })
        const waited = yield* runtime.call("shell", { action: "wait", id: "sh_1", ms: 10_000 })
        expect(waited.output).toMatchObject({ state: "exited", exitCode: 0, output: "onetwo" })
        expect(recorder.calls.map((call) => [call.name, call.ok])).toEqual([["read", false], ["write", true], ["edit", false], ["glob", true], ["shell", true], ["shell", true]])
      }),
    ),
  )
})

describe("an episode on the Bun engine", () => {
  it.live.layer(BunServices.layer)("the real worker through the plugin: a binding kept across the harness's kill, the files graded", () =>
    Effect.gen(function* () {
      const task = TASKS.find((each) => each.id === "restart")!
      const result = yield* runEpisode(task, "bun", yield* loadScript(task.id, "bun"), [], LIMITS)
      expect(result.restarts).toBe(1)
      expect(result.cells.map((cell) => cell.ok)).toEqual([true, true])
      // The Bun host stores the list after each cell and gives it back to the new worker: nothing is named lost.
      expect(result.cells[1]?.answer).not.toContain("lost")
      expect(result.passed).toBe(true)
      expect(result.description).toStartWith("Run TypeScript in a persistent kernel")
    }),
  )
})

describe("the report", () => {
  const cell = (index: number, code: string, answer: string, afterRestart = false): CellRecord => ({ turn: 0, index, code, answer, ok: false, ms: 5, afterRestart, failure: Option.some(classify(answer, afterRestart)) })
  const episode = (task: string, engine: "bun" | "luau", cells: ReadonlyArray<CellRecord>, ok: boolean): EpisodeResult => ({
    task,
    engine,
    model: "fake",
    passed: ok,
    checks: [{ name: "out.txt", ok, detail: "out.txt: 1, expected 2" }],
    stop: "done",
    stopDetail: "",
    cells,
    calls: [],
    maxInFlight: 1,
    requests: 2,
    usage: emptyUsage(),
    wallMs: 1000,
    restarts: 0,
    description: "",
    transcript: [],
  })

  test("every Luau failure verbatim, the changes ranked by count, the tasks only Bun passed", () => {
    const text = report(
      [
        episode("a", "bun", [], true),
        episode("a", "luau", [cell(0, "return tools.list()", "tools.list is not a tool here"), cell(1, "return tools.docs('read')", "tools.docs is not a tool here")], false),
        episode("b", "luau", [cell(0, "if x != 1 then end", "ParseError: cell:1: Unexpected '!='")], true),
      ],
      "Model: test.",
    )
    expect(text).toContain("~~~~\nreturn tools.docs('read')\n~~~~")
    expect(text).toContain("~~~~\nParseError: cell:1: Unexpected '!='\n~~~~")
    expect(text.indexOf("1. **a helper the engine lacks")).toBeLessThan(text.indexOf("2. **syntax"))
    expect(text).toContain("Shown by: a cell 1, a cell 2.")
    expect(text).toContain("- a: out.txt: 1, expected 2 (stop: done)")
  })
})

describe("the real model's request", () => {
  test("asks for adaptive thinking at effort medium, as the fork's Anthropic protocol builds it", () => {
    expect(thinkingOf(Option.some("medium"))).toEqual({ thinking: { type: "adaptive" }, output_config: { effort: "medium" } })
    expect(thinkingOf(Option.none())).toEqual({})
  })
})
