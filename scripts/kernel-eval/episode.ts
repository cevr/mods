// One episode: a task on one engine. The kernel plugin's composition root on the stand-in host
// (cmd/kernel/host.fixture.ts) with the real worker of the engine (the Bun worker, or the Luau worker binary behind the
// line-JSON adapter), the kernel's description and input as the plugin's request hooks give them for that engine, the
// eval's host tools (tools.ts) as the kernel's runtime, and the model's turns driven through the kernel tool's own
// `execute`. Every cell, its answer, its time, every request's tokens are recorded; the files the episode leaves are
// graded (tasks.ts).
import { Array as Arr, Clock, Duration, Effect, Exit, FileSystem, Match, Option, Path, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { start } from "../../cmd/kernel/host.fixture.ts"
import { addUsage, type Block, emptyUsage, type Message, type Usage } from "../memory-eval/api.ts"
import { classify, type FailureClass } from "./classify.ts"
import { type Model, ModelFailed } from "./model.ts"
import { type Call, type Check, type Files, passed, type Task } from "./tasks.ts"
import { hostTools, Recorder } from "./tools.ts"

export type Engine = "bun" | "luau"

/** An episode's bounds: past any of them it stops. */
export interface Limits {
  readonly maxCells: number
  readonly maxRequests: number
  /** Tokens of every kind summed over the episode's requests (input, output, cache writes and reads). */
  readonly maxTokens: number
  readonly maxMinutes: number
}

export const LIMITS: Limits = { maxCells: 25, maxRequests: 30, maxTokens: 600_000, maxMinutes: 12 }

export interface CellRecord {
  readonly turn: number
  readonly index: number
  readonly code: string
  readonly answer: string
  readonly ok: boolean
  readonly ms: number
  /** The first cells of the turn after the harness killed the worker. */
  readonly afterRestart: boolean
  readonly failure: Option.Option<FailureClass>
}

export type Stop = "done" | "cells" | "requests" | "tokens" | "time" | "model"

export interface EpisodeResult {
  readonly task: string
  readonly engine: Engine
  readonly model: string
  readonly passed: boolean
  readonly checks: ReadonlyArray<Check>
  readonly stop: Stop
  readonly stopDetail: string
  readonly cells: ReadonlyArray<CellRecord>
  readonly calls: ReadonlyArray<Call>
  readonly maxInFlight: number
  readonly requests: number
  readonly usage: Usage
  readonly wallMs: number
  readonly restarts: number
  readonly description: string
  readonly transcript: ReadonlyArray<Message>
}

const SYSTEM = (dir: string) =>
  `You are a coding agent. Your working directory is ${dir}; every file the user names is there. Do what the user asks using your tools. When the task is done, reply with one short sentence saying so.`

const CodeInput = Schema.Struct({ code: Schema.String, reset: Schema.optional(Schema.Boolean) })

const tokensOf = (usage: Usage) => usage.input + usage.output + usage.cacheWrite + usage.cacheRead

/** The plugin options that put a session on `engine`. */
export const optionsOf = (engine: Engine, worker: ReadonlyArray<string>) =>
  Match.value(engine).pipe(
    Match.when("luau", () => ({ engine: "luau", worker: [...worker] })),
    Match.orElse(() => ({})),
  )

/** How long the harness lets the plugin hear a killed worker's exit before the next request. */
const RESTART_SETTLE_MS = 500

/** Kills the session's worker once: the child of this process that is the Bun worker's program or the Luau binary. */
export const killWorker = Effect.fn("kernelEval.killWorker")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const listing = yield* spawner
    .string(ChildProcess.make("sh", ["-c", "echo $PPID; ps -A -o pid=,ppid=,command="], { forceKillAfter: "3 seconds" }))
    .pipe(Effect.orElseSucceed(() => ""))
  const [self = "", ...rows] = listing.split("\n")
  const workers = rows.flatMap((row) => {
    const [pid = "", ppid = "", ...command] = row.trim().split(/\s+/)
    return Arr.filter([pid], () => ppid === self.trim() && /worker\/program\.ts|atlas-kernel/.test(command.join(" ")))
  })
  yield* Effect.forEach(workers, (pid) => spawner.exitCode(ChildProcess.make("kill", ["-KILL", pid], { forceKillAfter: "3 seconds" })).pipe(Effect.ignore), { discard: true })
  // The plugin hears the exit within milliseconds; a model's next request takes far longer than this.
  yield* Effect.sleep(Duration.millis(RESTART_SETTLE_MS))
  return workers.length
})

/** Every file under `dir` but the scratch home, with its text. */
const filesOf = Effect.fn("kernelEval.filesOf")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const entries = yield* fs.readDirectory(dir, { recursive: true }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const kept = entries.filter((entry) => !entry.startsWith(".home"))
  const read = yield* Effect.forEach(kept, (entry) =>
    fs.readFileString(path.join(dir, entry)).pipe(
      Effect.map((text) => [[entry, text] as const]),
      Effect.orElseSucceed(() => []),
    ),
  )
  return new Map(read.flat()) satisfies Files
})

const writeFixture = Effect.fn("kernelEval.writeFixture")(function* (dir: string, fixture: Files) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* Effect.forEach(
    [...fixture],
    ([file, text]) => fs.makeDirectory(path.dirname(path.join(dir, file)), { recursive: true }).pipe(Effect.andThen(fs.writeFileString(path.join(dir, file), text))),
    { discard: true },
  )
  yield* fs.makeDirectory(path.join(dir, ".home"), { recursive: true })
})

/** The state of a running episode. */
class Progress {
  requests = 0
  restarts = 0
  afterRestart = false
  stop: Stop = "done"
  stopDetail = ""
  readonly usage = emptyUsage()
  readonly cells: Array<CellRecord> = []
  readonly messages: Array<Message> = []
}

/** Runs `task` on `engine` with `model`; `worker` is the Luau worker's argv. */
export const runEpisode = Effect.fn("kernelEval.runEpisode")(function* (task: Task, engine: Engine, model: Model, worker: ReadonlyArray<string>, limits: Limits) {
  const began = yield* Clock.currentTimeMillis
  const host = yield* start(optionsOf(engine, worker))
  const dir = host.work
  yield* writeFixture(dir, task.fixture)
  const recorder = new Recorder()
  const runtime = yield* hostTools(dir, recorder)
  const offered = yield* host.offer("ses_1", runtime.tools)
  const tools = [{ name: "kernel", description: offered.kernel, input_schema: offered.schema }]
  const progress = new Progress()
  const session = `kernel-eval-${task.id}-${engine}-${began}`

  /** One cell: the kernel tool's answer, recorded. */
  const cell = Effect.fn("kernelEval.cell")(function* (use: Extract<Block, { type: "tool_use" }>) {
    const input = Schema.decodeUnknownOption(CodeInput)(use.input)
    if (use.name !== "kernel" || Option.isNone(input)) return { type: "tool_result" as const, tool_use_id: use.id, content: `Tool is not available or its input is malformed: ${use.name}`, is_error: true }
    const at = yield* Clock.currentTimeMillis
    const exit = yield* Effect.exit(host.call(input.value.code, { runtime, reset: input.value.reset === true }))
    const ms = (yield* Clock.currentTimeMillis) - at
    const answer = Exit.match(exit, { onSuccess: (text) => text, onFailure: (cause) => Option.getOrElse(Option.map(Exit.findErrorOption(exit), (error) => error.message), () => String(cause)) })
    const ok = Exit.isSuccess(exit)
    progress.cells.push({
      turn: recorder.turn,
      index: progress.cells.length,
      code: input.value.code,
      answer,
      ok,
      ms,
      afterRestart: progress.afterRestart,
      failure: Option.liftPredicate(classify(answer, progress.afterRestart), () => !ok),
    })
    return { type: "tool_result" as const, tool_use_id: use.id, content: answer, is_error: !ok }
  })

  /** Why the episode must stop now, if it must. */
  const over = Effect.fn("kernelEval.over")(function* () {
    const now = yield* Clock.currentTimeMillis
    return Arr.findFirst(
      [
        ["cells", progress.cells.length >= limits.maxCells, `${limits.maxCells} cells`],
        ["requests", progress.requests >= limits.maxRequests, `${limits.maxRequests} requests`],
        ["tokens", tokensOf(progress.usage) >= limits.maxTokens, `${limits.maxTokens} tokens`],
        ["time", now - began >= limits.maxMinutes * 60_000, `${limits.maxMinutes} minutes`],
      ] as const,
      ([, reached]) => reached,
    )
  })

  /** One owner turn: the model's replies until it answers without a call, or a bound stops it. Whether to go on. */
  const turn = Effect.fn("kernelEval.turn")(function* (text: string) {
    progress.messages.push({ role: "user", content: [{ type: "text", text }] })
    while (true) {
      const bound = yield* over()
      if (Option.isSome(bound)) {
        progress.stop = bound.value[0]
        progress.stopDetail = `stopped at ${bound.value[2]}`
        return false
      }
      const reply = yield* model.next({ system: SYSTEM(dir), tools, messages: progress.messages, session })
      progress.requests += 1
      addUsage(progress.usage, reply.usage)
      progress.messages.push({ role: "assistant", content: [...reply.content] })
      const uses = reply.content.filter((block): block is Extract<Block, { type: "tool_use" }> => block.type === "tool_use")
      if (uses.length === 0) return true
      const results = yield* Effect.forEach(uses, cell)
      progress.messages.push({ role: "user", content: results })
      progress.afterRestart = false
    }
  })

  const turns = yield* Effect.forEach(Arr.map(task.turns, (text, index) => [text, index] as const), ([text, index]) =>
    Effect.gen(function* () {
      if (progress.stop !== "done") return
      recorder.turn = index
      const went = yield* turn(text)
      if (!went) return
      if (Option.contains(task.restartAfter, index)) {
        progress.restarts += yield* killWorker()
        progress.afterRestart = true
      }
    }),
  ).pipe(
    Effect.catchTag("ModelFailed", (failed: ModelFailed) =>
      Effect.gen(function* () {
        progress.stop = "model"
        progress.stopDetail = failed.message
        if (failed.halt) return yield* failed
      }),
    ),
  )
  void turns
  const files = yield* filesOf(dir)
  const checks = task.grade(files, { calls: recorder.calls, maxInFlight: recorder.maxInFlight })
  const ended = yield* Clock.currentTimeMillis
  return {
    task: task.id,
    engine,
    model: model.name,
    passed: passed(checks),
    checks,
    stop: progress.stop,
    stopDetail: progress.stopDetail,
    cells: progress.cells,
    calls: recorder.calls,
    maxInFlight: recorder.maxInFlight,
    requests: progress.requests,
    usage: progress.usage,
    wallMs: ended - began,
    restarts: progress.restarts,
    description: offered.kernel,
    transcript: progress.messages,
  } satisfies EpisodeResult
}, Effect.scoped)

