// The shell and job tools of a boxed subagent: every command runs in its box (runs.sh.ts), through Boxes.tool, never
// at home. The shell keeps the home tool's form: a foreground command waits up to its timeout and then moves to the
// background, a background one returns its handle at once (a timeout is then its deadline), check, wait, kill and list
// act on its handle, output is capped as at home (64 KiB a read, the last 20 lines when it moves), and the session is
// told when a background command ends. A job is the same run with the job tool's words: a deadline (its timeoutSeconds),
// JOB_DRIP, and a letter with its note when it ends.
import { Clock, Effect, Option, Ref } from "effect"
import type { SessionID } from "./instabox.ts"
import { boxPath, homePath, type Place, rootOf } from "./place.ts"
import { type Answer, BoxToolRefused, type InBox } from "./route.ts"
import { RUNNER } from "./runs.sh.ts"

/** The home shell tool's numbers (fork: packages/core/src/tool/plugin/shell.ts). */
export const DEFAULT_TIMEOUT_MS = 2 * 60 * 1_000
export const MAX_TIMEOUT_MS = 10 * 60 * 1_000
export const DEFAULT_WAIT_MS = 10 * 60 * 1_000
export const TAIL_LINES = 20
export const READ_LIMIT = 64 * 1024
/** How long one exec waits in the box for a run to end; a longer wait is several. */
const WAIT_STEP_MS = 60 * 1_000

export type RunState = "running" | "exited" | "killed"

/** A run as a handle reads it. */
export interface RunStatus {
  readonly state: RunState
  readonly exitCode: Option.Option<number>
  readonly runtimeMs: number
  readonly size: number
  readonly timedOut: boolean
  readonly output: string
}

const runner = (op: string, ...args: ReadonlyArray<string>) => ({ tool: "shell" as const, argv: ["sh", "-c", RUNNER, "sh", RUNNER, op, ...args] })

const STATUS_LINE = /^(running|exited|killed) (-|\d+) (\d+) (-|\d+) (\d+) ([01]) (\d+)$/

const numberOf = (text: string): Option.Option<number> => Option.liftPredicate(Number(text), (value) => text !== "-" && Number.isFinite(value))

const stateOf = (text: string): RunState => {
  if (text === "exited" || text === "killed") return text
  return "running"
}

/** The runner's status answer: its first line, then the output asked for. */
export const parseStatus = (stdout: string): Option.Option<RunStatus> => {
  const newline = stdout.indexOf("\n")
  const head = Option.getOrElse(Option.liftPredicate(stdout.slice(0, newline), () => newline >= 0), () => stdout)
  const output = Option.getOrElse(Option.liftPredicate(stdout.slice(newline + 1), () => newline >= 0), () => "")
  return Option.map(Option.fromNullishOr(STATUS_LINE.exec(head)), ([, state = "", code = "-", started = "0", ended = "-", size = "0", timedOut = "0", now = "0"]) => ({
    state: stateOf(state),
    exitCode: numberOf(code),
    runtimeMs: (Option.getOrElse(numberOf(ended), () => Number(now)) - Number(started)) * 1_000,
    size: Number(size),
    timedOut: timedOut === "1",
    output,
  }))
}

/** What a session's runs keep at home: how far each was read, which are watched. */
interface Kept {
  readonly seen: Map<string, number>
  readonly watched: Set<string>
}

export interface RunsOptions {
  /** Tell the session something (a background command or a job ended), as a queued notice that wakes it. */
  readonly notify: (session: SessionID, text: string) => Effect.Effect<void>
  /** Run a watcher in the background for as long as the plugin runs. */
  readonly fork: (effect: Effect.Effect<void>) => Effect.Effect<void>
}

export interface ShellInput {
  readonly action?: "run" | "check" | "wait" | "kill" | "list"
  readonly command?: string
  readonly workdir?: string
  readonly timeout?: number
  readonly description?: string
  readonly background?: boolean
  readonly detached?: boolean
  readonly id?: string
  readonly ms?: number
  readonly offset?: number
  readonly lines?: number
}

export interface JobInput {
  readonly action?: "run" | "check" | "wait" | "kill" | "list"
  readonly command?: string
  readonly cwd?: string
  readonly note?: string
  readonly heavy?: boolean
  readonly timeoutSeconds?: number
  readonly id?: string
  readonly ms?: number
}

const refuse = (message: string) => new BoxToolRefused({ message })

const required = (value: Option.Option<string>, words: string) => Option.match(value, { onNone: () => Effect.fail(refuse(words)), onSome: Effect.succeed })

/** The handle the home shell tool returns, for a run in the box. */
const handleOf = (id: string, status: RunStatus, next: number, truncated: boolean, backgrounded: Option.Option<"start" | "limit">) => ({
  id,
  state: status.state,
  ...Option.match(status.exitCode, { onNone: () => ({}), onSome: (exitCode) => ({ exitCode }) }),
  ...Option.match(Option.liftPredicate(true, () => status.timedOut), { onNone: () => ({}), onSome: (timedOut) => ({ timedOut }) }),
  runtimeMs: status.runtimeMs,
  ...Option.match(backgrounded, { onNone: () => ({}), onSome: (by) => ({ backgrounded: by }) }),
  next,
  truncated,
  output: status.output,
})

const handleText = (handle: ReturnType<typeof handleOf>, logPath: string) => {
  const ended = Option.match(Option.fromUndefinedOr(handle.exitCode), { onNone: () => handle.state, onSome: (code) => `${handle.state} ${code}` })
  const lines = [`${handle.id} ${ended} (${Math.round(handle.runtimeMs / 1_000)} s, in the box)`]
  if (handle.state === "running")
    lines.push(
      `It keeps running in the box, and you will be notified when it ends. shell({ action: "check", id: "${handle.id}" }) checks it, shell({ action: "wait", id: "${handle.id}", ms: <ms> }) waits for it to end, shell({ action: "kill", id: "${handle.id}" }) stops it. Output is streaming to: ${logPath} (in the box)`,
    )
  if (handle.truncated) lines.push(`(output cut to its last ${READ_LIMIT / 1024} KiB; the whole log is ${logPath} in the box)`)
  return [handle.output, lines.join("\n")].filter((part) => part !== "").join("\n")
}

const clampedTimeout = (timeout: Option.Option<number>): number => Math.min(MAX_TIMEOUT_MS, Option.getOrElse(timeout, () => DEFAULT_TIMEOUT_MS))

/** The runs of one plugin process, over every boxed session. */
export const makeRuns = Effect.fnUntraced(function* (options: RunsOptions) {
  const kept = new Map<SessionID, Kept>()
  const counter = yield* Ref.make(0)
  const keptOf = (session: SessionID): Kept =>
    Option.getOrElse(Option.fromUndefinedOr(kept.get(session)), () => {
      const made: Kept = { seen: new Map(), watched: new Set() }
      kept.set(session, made)
      return made
    })

  const newId = (prefix: string) =>
    Effect.gen(function* () {
      const count = yield* Ref.updateAndGet(counter, (value) => value + 1)
      const now = yield* Clock.currentTimeMillis
      return `${prefix}_box${now.toString(36)}${count.toString(36)}`
    })

  const status = (run: InBox, id: string, offset: number, lines: number, limit: number) =>
    Effect.gen(function* () {
      const ran = yield* run(runner("status", id, String(offset), String(lines), String(limit)))
      if (ran.exitCode === 3) return yield* refuse(`no run ${id} in this subagent's box`)
      return yield* Option.match(parseStatus(ran.stdout), {
        onNone: () => Effect.fail(refuse(`the box answered no status for ${id}: ${ran.stderr.trim()}`)),
        onSome: Effect.succeed,
      })
    })

  /** Wait in the box up to `ms` (0: until it ends) for a run to end, one bounded exec at a time. */
  const waitFor = (run: InBox, id: string, ms: number) =>
    Effect.gen(function* () {
      let left = ms
      for (;;) {
        const step = Math.min(WAIT_STEP_MS, Option.getOrElse(Option.liftPredicate(left, () => ms > 0), () => WAIT_STEP_MS))
        yield* run(runner("wait", id, String(step)))
        const now = yield* status(run, id, 0, 1, 1)
        left -= step
        if (now.state !== "running" || (ms > 0 && left <= 0)) return now
      }
    })

  /** Tell the session when a run ends; the run counts as running (hand-back waits for it) until then. */
  const watch = (session: SessionID, run: InBox, id: string, said: (status: RunStatus) => string) =>
    Effect.gen(function* () {
      const mine = keptOf(session)
      if (mine.watched.has(id)) return
      mine.watched.add(id)
      yield* options.fork(
        waitFor(run, id, 0).pipe(
          Effect.flatMap(() => status(run, id, 0, TAIL_LINES, READ_LIMIT)),
          Effect.flatMap((ended) => options.notify(session, said(ended))),
          Effect.ignore,
          Effect.ensuring(Effect.sync(() => mine.watched.delete(id))),
        ),
      )
    })

  const cwdOf = (place: Place, given: Option.Option<string>) =>
    Option.match(given, {
      onNone: () => Effect.succeed(rootOf(place)),
      onSome: (path) =>
        Option.match(boxPath(place, path), {
          onNone: () => Effect.fail(refuse(`box: ${path} is a home path; a boxed subagent's commands run in its box, under ${place.directory}`)),
          onSome: Effect.succeed,
        }),
    })

  const start = (run: InBox, id: string, cwd: string, deadlineSeconds: number, command: string, description: string, env: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const started = yield* run(runner("start", id, cwd, String(Math.ceil(deadlineSeconds)), command, description, ...env))
      if (started.exitCode !== 0) return yield* refuse(`the box could not start the command: ${started.stderr.trim()}`)
    })

  const logOf = (id: string) => `.box/runs/${id}/log`

  const shellEnded = (id: string, description: string) => (ended: RunStatus) =>
    [
      `Shell ${id}${Option.getOrElse(Option.map(Option.liftPredicate(description, (text) => text !== ""), (text) => ` (${text})`), () => "")} ended in the box: ${ended.state}${Option.getOrElse(Option.map(ended.exitCode, (code) => ` ${code}`), () => "")}.`,
      ended.output,
    ].join("\n")

  /** A handle's read: from the offset asked (else where the last read ended), or its last lines. */
  const reading = (session: SessionID, run: InBox, id: string, input: ShellInput) =>
    Effect.gen(function* () {
      const mine = keptOf(session)
      const lines = Option.getOrElse(Option.fromUndefinedOr(input.lines), () => 0)
      const offset = Option.getOrElse(Option.fromUndefinedOr(input.offset), () => Option.getOrElse(Option.fromUndefinedOr(mine.seen.get(id)), () => 0))
      const read = yield* status(run, id, offset, lines, READ_LIMIT)
      const next = Option.getOrElse(Option.liftPredicate(read.size, () => lines > 0), () => offset + new TextEncoder().encode(read.output).length)
      mine.seen.set(id, next)
      const handle = handleOf(id, read, next, read.size > next || (lines === 0 && offset > 0), Option.none())
      return { output: handle, content: handleText(handle, logOf(id)) } satisfies Answer
    })

  const foreground = (session: SessionID, run: InBox, id: string, input: ShellInput) =>
    Effect.gen(function* () {
      const timeout = clampedTimeout(Option.fromUndefinedOr(input.timeout))
      const after = yield* waitFor(run, id, timeout)
      if (after.state === "running") {
        const tail = yield* status(run, id, 0, TAIL_LINES, READ_LIMIT)
        keptOf(session).seen.set(id, tail.size)
        yield* watch(session, run, id, shellEnded(id, Option.getOrElse(Option.fromUndefinedOr(input.description), () => "")))
        const handle = handleOf(id, tail, tail.size, tail.size > new TextEncoder().encode(tail.output).length, Option.some("limit"))
        return { output: handle, content: handleText(handle, logOf(id)) } satisfies Answer
      }
      const from = Math.max(0, after.size - READ_LIMIT)
      const all = yield* status(run, id, from, 0, READ_LIMIT)
      keptOf(session).seen.set(id, all.size)
      const handle = handleOf(id, all, all.size, from > 0, Option.none())
      return { output: handle, content: handleText(handle, logOf(id)) } satisfies Answer
    })

  const runShell = (session: SessionID, run: InBox, place: Place, input: ShellInput) =>
    Effect.gen(function* () {
      const command = yield* required(Option.fromUndefinedOr(input.command), 'Run needs the command: { action: "run", command }.')
      const cwd = yield* cwdOf(place, Option.fromUndefinedOr(input.workdir))
      const id = yield* newId("sh")
      const description = Option.getOrElse(Option.fromUndefinedOr(input.description), () => "")
      const env = [`OPENCODE_SESSION_ID=${session}`]
      if (input.background !== true) {
        yield* start(run, id, cwd, 0, command, description, env)
        return yield* foreground(session, run, id, input)
      }
      yield* start(run, id, cwd, Option.getOrElse(Option.fromUndefinedOr(input.timeout), () => 0) / 1_000, command, description, env)
      yield* watch(session, run, id, shellEnded(id, description))
      const now = yield* status(run, id, 0, 0, 0)
      const handle = handleOf(id, now, 0, false, Option.some("start"))
      return { output: handle, content: handleText(handle, logOf(id)) } satisfies Answer
    })

  const listed = (run: InBox) =>
    Effect.gen(function* () {
      const ran = yield* run(runner("list"))
      return ran.stdout
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => {
          const [id = "", state = "running", code = "-", started = "0", size = "0", description = "", command = ""] = line.split("\t")
          return { id, state: stateOf(state), exitCode: numberOf(code), started: Number(started) * 1_000, size: Number(size), description, command }
        })
    })

  /** The shell tool, in the box. */
  const shell = (session: SessionID, run: InBox, place: Place, input: ShellInput): Effect.Effect<Answer, BoxToolRefused> =>
    Effect.gen(function* () {
      const action = Option.getOrElse(Option.fromUndefinedOr(input.action), () => "run" as const)
      if (action === "run") return yield* runShell(session, run, place, input)
      if (action === "list") {
        const runs = yield* listed(run)
        const now = yield* Clock.currentTimeMillis
        const shells = runs
          .filter((each) => each.id.startsWith("sh_"))
          .map((each) => ({
            id: each.id,
            state: each.state,
            ...Option.match(each.exitCode, { onNone: () => ({}), onSome: (exitCode) => ({ exitCode }) }),
            runtimeMs: now - each.started,
            size: each.size,
            started: each.started,
            background: true,
            description: each.description,
            command: each.command,
          }))
        const text = shells.map((each) => `${each.id} ${each.state} ${each.command}`).join("\n")
        return { output: { shells }, content: Option.getOrElse(Option.liftPredicate(text, (words) => words !== ""), () => "No shells in this subagent's box.") } satisfies Answer
      }
      const id = yield* required(Option.fromUndefinedOr(input.id), `Give the shell's id: { action: "${action}", id }.`)
      if (action === "wait") yield* waitFor(run, id, Option.getOrElse(Option.fromUndefinedOr(input.ms), () => DEFAULT_WAIT_MS))
      if (action === "kill") yield* run(runner("kill", id))
      return yield* reading(session, run, id, input)
    })

  const jobText = (id: string, now: RunStatus, note: string) =>
    [
      `job ${id}: ${now.state}${Option.getOrElse(Option.map(now.exitCode, (code) => ` ${code}`), () => "")}${Option.getOrElse(Option.map(Option.liftPredicate(true, () => now.timedOut), () => " (timed out)"), () => "")}, ${Math.round(now.runtimeMs / 1_000)} s, in the box.`,
      ...Option.toArray(Option.liftPredicate(`Note: ${note}`, () => note !== "")),
      now.output,
    ].filter((line) => line !== "").join("\n")

  /** The job tool, in the box. `timeoutSeconds` and `maxTimeoutSeconds` are the home job tool's. */
  const job = (session: SessionID, run: InBox, place: Place, input: JobInput, limits: { readonly timeoutSeconds: number; readonly maxTimeoutSeconds: number }): Effect.Effect<Answer, BoxToolRefused> =>
    Effect.gen(function* () {
      const action = Option.getOrElse(Option.fromUndefinedOr(input.action), () => "run" as const)
      if (action === "list") {
        const runs = (yield* listed(run)).filter((each) => each.id.startsWith("job_"))
        const text = runs.map((each) => `${each.id} ${each.state}${Option.getOrElse(Option.map(each.exitCode, (code) => ` ${code}`), () => "")} ${each.command}`).join("\n")
        return { content: Option.getOrElse(Option.liftPredicate(text, (words) => words !== ""), () => "No jobs in this subagent's box.") } satisfies Answer
      }
      if (action === "run") {
        const command = yield* required(Option.fromUndefinedOr(input.command), "run needs the command.")
        const cwd = yield* cwdOf(place, Option.fromUndefinedOr(input.cwd))
        const id = yield* newId("job")
        const note = Option.getOrElse(Option.fromUndefinedOr(input.note), () => "")
        const deadline = Math.min(limits.maxTimeoutSeconds, Option.getOrElse(Option.fromUndefinedOr(input.timeoutSeconds), () => limits.timeoutSeconds))
        yield* start(run, id, cwd, deadline, command, note, [`OPENCODE_SESSION_ID=${session}`, "JOB_DRIP=@run/drip"])
        yield* watch(session, run, id, (ended) => `The job ended.\n${jobText(id, ended, note)}`)
        return {
          content: `job ${id} runs in the box, in ${homePath(place, cwd)}, for at most ${deadline} s: ${command}\nWhen it ends, a letter with its exit code, duration, log tail and your note starts a turn in this session.`,
        } satisfies Answer
      }
      const id = yield* required(Option.fromUndefinedOr(input.id), `${action} needs the job's id.`)
      if (action === "wait") yield* waitFor(run, id, Option.getOrElse(Option.fromUndefinedOr(input.ms), () => DEFAULT_WAIT_MS))
      if (action === "kill") yield* run(runner("kill", id))
      const now = yield* status(run, id, 0, TAIL_LINES, READ_LIMIT)
      return { content: jobText(id, now, "") } satisfies Answer
    })

  /** Whether a session has a run in its box that has not ended: hand-back waits for it. */
  const running = (session: SessionID): boolean => keptOf(session).watched.size > 0

  return { shell, job, running }
})

export type Runs = Effect.Success<ReturnType<typeof makeRuns>>
