// The eval's host tools: read, write, edit, glob, grep and shell over one episode's scratch directory, as the
// kernel's runtime offers them to a cell (host.fixture.ts `Runtime`). Each takes the input the real tool takes (the
// inputs of scripts/memory-eval/kernel-inputs.ts) with the real tool's description (mods/kernel/catalog.fixture.ts).
// A path outside the directory fails. The shell runs `sh -c` in the directory with HOME there too; its answer is
// the shell tool's handle, and `background: true` starts a command the actions `check`, `wait`, `kill` and
// `list` act on, as the fork's shell tool does. Every call is recorded (`Recorder`) with the turn it fell in and
// how many calls ran at once.
import { Array as Arr, Clock, Deferred, Duration, Effect, Exit, Fiber, FileSystem, Match, Option, Order, Path, Ref, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import type { Json } from "../../mods/kernel/frame.ts"
import { catalog } from "../../mods/kernel/catalog.fixture.ts"
import { type Runtime, toolFailure } from "../../cmd/kernel/host.fixture.ts"
import type { Call } from "./tasks.ts"

/** A command's output the shell keeps in its answer, at most. */
const MAX_OUTPUT_CHARS = 1_000_000
/** A foreground command's limit when the call names none (ms). */
const SHELL_LIMIT_MS = 120_000
const PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

/** The calls of one episode as they happen. */
export class Recorder {
  turn = 0
  inFlight = 0
  maxInFlight = 0
  readonly calls: Array<Call> = []
}

const object = (properties: { readonly [key: string]: Json }, required: ReadonlyArray<string>): Json => ({ type: "object", properties, required: [...required] })
const STRING = { type: "string" }
const NUMBER = { type: "number" }
const BOOLEAN = { type: "boolean" }

const INPUTS = {
  read: object({ path: STRING, offset: NUMBER, limit: NUMBER }, ["path"]),
  write: object({ path: STRING, content: STRING }, ["path", "content"]),
  edit: object({ path: STRING, oldString: STRING, newString: STRING, replaceAll: BOOLEAN }, ["path", "oldString", "newString"]),
  glob: object({ pattern: STRING, path: STRING }, ["pattern"]),
  grep: object({ pattern: STRING, path: STRING, include: STRING }, ["pattern"]),
  shell: object({ command: STRING, workdir: STRING, timeout: NUMBER, description: STRING, background: BOOLEAN }, ["command"]),
} satisfies { readonly [name: string]: Json }

/** The tools as the runtime lists them: each one's real description and its input schema. */
export const REACHED = Object.entries(INPUTS).map(([name, input]) => ({
  name,
  description: Option.getOrElse(Option.map(Arr.findFirst(catalog, (tool) => tool.id === name), (tool) => tool.description), () => name),
  input,
}))

const ReadInput = Schema.Struct({ path: Schema.String, offset: Schema.optional(Schema.Number), limit: Schema.optional(Schema.Number) })
const WriteInput = Schema.Struct({ path: Schema.String, content: Schema.String })
const EditInput = Schema.Struct({ path: Schema.String, oldString: Schema.String, newString: Schema.String, replaceAll: Schema.optional(Schema.Boolean) })
const GlobInput = Schema.Struct({ pattern: Schema.String, path: Schema.optional(Schema.String) })
const GrepInput = Schema.Struct({ pattern: Schema.String, path: Schema.optional(Schema.String), include: Schema.optional(Schema.String) })
const ShellInput = Schema.Struct({
  command: Schema.optional(Schema.String),
  workdir: Schema.optional(Schema.String),
  timeout: Schema.optional(Schema.Number),
  background: Schema.optional(Schema.Boolean),
  action: Schema.optional(Schema.Literals(["check", "wait", "kill", "list"])),
  id: Schema.optional(Schema.String),
  ms: Schema.optional(Schema.Number),
})

/** A glob as a regular expression over relative paths: `**` any folders, `*` and `?` within one, `{a,b}` either. */
export const globRegExp = (pattern: string): RegExp => {
  const source = pattern
    .replace(/[.+^$()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "<ANY_DIRS>")
    .replace(/\*\*/g, "<ANY>")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\{([^}]*)\}/g, (_all, inner: string) => `(?:${inner.split(",").join("|")})`)
    .replaceAll("<ANY_DIRS>", "(?:.*/)?")
    .replaceAll("<ANY>", ".*")
  return new RegExp(`^${source}$`)
}

interface Background {
  readonly id: string
  readonly command: string
  readonly started: number
  readonly output: Ref.Ref<string>
  readonly exit: Deferred.Deferred<number>
  readonly fiber: Fiber.Fiber<void>
}

/** The runtime of one episode in `dir`; background commands live as long as `scope`. */
export const hostTools = Effect.fn("kernelEval.hostTools")(function* (dir: string, recorder: Recorder) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const scope = yield* Effect.scope
  const shells = new Map<string, Background>()
  const fail = (message: string) => Effect.fail(toolFailure(message))
  const env = { HOME: path.join(dir, ".home"), PATH, LANG: "en_US.UTF-8" }

  /** A path the call names, made absolute in the directory; one outside it fails. */
  const inside = (given: string) => {
    const absolute = path.resolve(dir, given)
    return Match.value(absolute === dir || absolute.startsWith(dir + path.sep)).pipe(
      Match.when(true, () => Effect.succeed(absolute)),
      Match.orElse(() => fail(`${given} is outside the working directory ${dir}`)),
    )
  }
  const decode = <A, I>(schema: Schema.Codec<A, I>, input: Json) => Schema.decodeUnknownEffect(schema)(input).pipe(Effect.mapError((error) => toolFailure(`invalid input: ${error.message}`)))
  const readText = (file: string) => fs.readFileString(file).pipe(Effect.mapError(() => toolFailure(`File not found: ${path.relative(dir, file)}`)))

  /** Every file under `root`, relative to the directory, the scratch home left out. */
  const filesUnder = (root: string) =>
    fs.readDirectory(root, { recursive: true }).pipe(
      Effect.map((entries) => entries.map((entry) => path.relative(dir, path.join(root, entry))).filter((entry) => !entry.startsWith(".home"))),
      Effect.flatMap((entries) => Effect.filter(entries, (entry) => fs.stat(path.join(dir, entry)).pipe(Effect.map((info) => info.type === "File"), Effect.orElseSucceed(() => false)))),
      Effect.map((entries) => Arr.sort(entries, Order.String)),
      Effect.mapError(() => toolFailure(`No such directory: ${path.relative(dir, root)}`)),
    )

  const read = Effect.fn("kernelEval.read")(function* (input: Json) {
    const given = yield* decode(ReadInput, input)
    const text = yield* readText(yield* inside(given.path))
    const all = text.split("\n")
    const from = Math.max(0, Option.getOrElse(Option.fromUndefinedOr(given.offset), () => 1) - 1)
    return all.slice(from, from + Option.getOrElse(Option.fromUndefinedOr(given.limit), () => all.length)).join("\n")
  })
  const write = Effect.fn("kernelEval.write")(function* (input: Json) {
    const given = yield* decode(WriteInput, input)
    const file = yield* inside(given.path)
    yield* fs.makeDirectory(path.dirname(file), { recursive: true }).pipe(Effect.orDie)
    yield* fs.writeFileString(file, given.content).pipe(Effect.orDie)
    return `Wrote ${given.content.length} characters to ${path.relative(dir, file)}`
  })
  const edit = Effect.fn("kernelEval.edit")(function* (input: Json) {
    const given = yield* decode(EditInput, input)
    const file = yield* inside(given.path)
    const text = yield* readText(file)
    const count = text.split(given.oldString).length - 1
    if (given.oldString === "" || count === 0) return yield* fail("oldString not found in content")
    if (count > 1 && given.replaceAll !== true) return yield* fail(`Found ${count} matches for oldString. Provide more surrounding lines to identify the match, or set replaceAll`)
    yield* fs.writeFileString(file, Match.value(given.replaceAll === true).pipe(Match.when(true, () => text.split(given.oldString).join(given.newString)), Match.orElse(() => text.replace(given.oldString, () => given.newString)))).pipe(Effect.orDie)
    return `Edited ${path.relative(dir, file)}`
  })
  const glob = Effect.fn("kernelEval.glob")(function* (input: Json) {
    const given = yield* decode(GlobInput, input)
    const root = yield* inside(Option.getOrElse(Option.fromUndefinedOr(given.path), () => "."))
    const matcher = globRegExp(given.pattern)
    const found = (yield* filesUnder(root)).filter((file) => matcher.test(path.relative(root, path.join(dir, file))))
    return Match.value(found.length).pipe(Match.when(0, () => "No files found"), Match.orElse(() => found.join("\n")))
  })
  const grep = Effect.fn("kernelEval.grep")(function* (input: Json) {
    const given = yield* decode(GrepInput, input)
    const root = yield* inside(Option.getOrElse(Option.fromUndefinedOr(given.path), () => "."))
    const pattern = yield* Effect.try({ try: () => new RegExp(given.pattern), catch: () => toolFailure(`invalid pattern: ${given.pattern}`) })
    const include = Option.map(Option.fromUndefinedOr(given.include), globRegExp)
    const files = (yield* filesUnder(root)).filter((file) => Option.match(include, { onNone: () => true, onSome: (matcher) => matcher.test(path.basename(file)) }))
    const hits = yield* Effect.forEach(files, (file) =>
      fs.readFileString(path.join(dir, file)).pipe(
        Effect.map((text) => text.split("\n").flatMap((line, index) => Arr.filter([`${file}:${index + 1}: ${line}`], () => pattern.test(line)))),
        Effect.orElseSucceed(() => []),
      ),
    )
    const flat = hits.flat()
    return Match.value(flat.length).pipe(Match.when(0, () => "No matches found"), Match.orElse(() => flat.slice(0, 500).join("\n")))
  })

  /** The shell's handle of a command, as JSON. */
  const handleOf = (id: string, state: string, exitCode: Option.Option<number>, runtimeMs: number, output: string): Json => ({
    id,
    state,
    ...Option.match(exitCode, { onNone: () => ({}), onSome: (code) => ({ exitCode: code }) }),
    runtimeMs,
    output: output.slice(-MAX_OUTPUT_CHARS),
    next: output.length,
    truncated: output.length > MAX_OUTPUT_CHARS,
  })

  /** Starts `command` in the directory: its output gathered into a reference, its exit into a deferred. */
  const launch = Effect.fn("kernelEval.launch")(function* (command: string, cwd: string) {
    const id = `sh_${shells.size + 1}`
    const started = yield* Clock.currentTimeMillis
    const output = yield* Ref.make("")
    const exit = yield* Deferred.make<number>()
    const running = Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make("sh", ["-c", command], { cwd, env, extendEnv: false, stdin: "ignore", forceKillAfter: "3 seconds" }))
        yield* handle.all.pipe(Stream.decodeText(), Stream.runForEach((chunk) => Ref.update(output, (text) => text + chunk)))
        yield* Deferred.succeed(exit, Number(yield* handle.exitCode))
      }),
    ).pipe(Effect.catchCause(() => Deferred.succeed(exit, 127)), Effect.asVoid)
    const fiber = yield* Effect.forkIn(running, scope)
    const shell: Background = { id, command, started, output, exit, fiber }
    shells.set(id, shell)
    return shell
  })

  /** The handle of `shell` after waiting up to `ms` for its end. */
  const report = Effect.fn("kernelEval.report")(function* (shell: Background, ms: number) {
    const code = yield* Deferred.await(shell.exit).pipe(Effect.timeoutOption(Duration.millis(ms)))
    const now = yield* Clock.currentTimeMillis
    const output = yield* Ref.get(shell.output)
    return handleOf(shell.id, Option.match(code, { onNone: () => "running", onSome: () => "exited" }), code, now - shell.started, output)
  })

  const shellOf = (id: Option.Option<string>) =>
    Option.match(Option.flatMap(id, (key) => Option.fromUndefinedOr(shells.get(key))), {
      onNone: () => fail(`no shell ${Option.getOrElse(id, () => "(no id)")}`),
      onSome: (shell) => Effect.succeed(shell),
    })

  const shell = Effect.fn("kernelEval.shell")(function* (input: Json) {
    const given = yield* decode(ShellInput, input)
    const id = Option.fromUndefinedOr(given.id)
    return yield* Match.value(Option.getOrElse(Option.fromUndefinedOr(given.action), () => "run")).pipe(
      Match.when("check", () => Effect.flatMap(shellOf(id), (found) => report(found, 0))),
      Match.when("wait", () => Effect.flatMap(shellOf(id), (found) => report(found, Option.getOrElse(Option.fromUndefinedOr(given.ms), () => SHELL_LIMIT_MS)))),
      Match.when("kill", () => Effect.flatMap(shellOf(id), (found) => Fiber.interrupt(found.fiber).pipe(Effect.andThen(Deferred.succeed(found.exit, 137)), Effect.andThen(report(found, 0))))),
      Match.when("list", () => Effect.forEach([...shells.values()], (found) => report(found, 0)).pipe(Effect.map((all): Json => all))),
      Match.orElse(() =>
        Effect.gen(function* () {
          const command = yield* Option.match(Option.fromUndefinedOr(given.command), { onNone: () => fail("command is required"), onSome: Effect.succeed })
          const cwd = yield* inside(Option.getOrElse(Option.fromUndefinedOr(given.workdir), () => "."))
          const started = yield* launch(command, cwd)
          const limit = Match.value(given.background === true).pipe(Match.when(true, () => 0), Match.orElse(() => Option.getOrElse(Option.fromUndefinedOr(given.timeout), () => SHELL_LIMIT_MS)))
          return yield* report(started, limit)
        }),
      ),
    )
  })

  const answers = new Map<string, (input: Json) => Effect.Effect<Json, ReturnType<typeof toolFailure>>>([
    ["read", read],
    ["write", write],
    ["edit", edit],
    ["glob", glob],
    ["grep", grep],
    ["shell", shell],
  ])

  const call = (name: string, input: Json) =>
    Effect.gen(function* () {
      const answer = yield* Option.match(Option.fromUndefinedOr(answers.get(name)), { onNone: () => fail(`no tool ${name}`), onSome: Effect.succeed })
      recorder.inFlight += 1
      recorder.maxInFlight = Math.max(recorder.maxInFlight, recorder.inFlight)
      const exit = yield* Effect.exit(answer(input))
      recorder.inFlight -= 1
      recorder.calls.push({ turn: recorder.turn, name, input: encodeJson(input), ok: Exit.isSuccess(exit) })
      return yield* Exit.match(exit, { onFailure: Effect.failCause, onSuccess: (output) => Effect.succeed({ output }) })
    })

  return { tools: REACHED, call } satisfies Runtime
})

