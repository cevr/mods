// `run`: one replicate a session. A checkout holding only the condition's tree, as one parentless commit with no
// history, ref or remote beside it (`checkoutAt`), in a scratch root, a scratch home seeded
// only from the condition's tree, the fork's server from source with the given plugins, ONE prompt bounded by wall
// time and turns; then the first request's system text, the exported sessions, the diff against the base, and the
// acceptance command's exit and output in a clean checkout of base + diff, all in the replicate's folder.
import { Array as Arr, Clock, Config, Context, Data, Duration, Effect, Fiber, FileSystem, Layer, Match, Option, Order, Path, Predicate, Random, Schedule, Schema, Stream } from "effect"
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import { Base64 } from "effect/encoding"
import { HttpBody, HttpClient, HttpClientRequest, HttpServer } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { forkLaunch, PROXY_VARIABLES, TERMINAL_VARIABLES } from "../../testbeds/gamut/gamut.ts"
import { anthropicAuthPlugin } from "../../testbeds/anthropic-auth.ts"
import { METHOD_ID } from "../../mods/anthropic-auth/oauth.ts"
import { LENT_PROVIDER, place, type Placed } from "./lend.ts"
import { startRelay } from "./relay.ts"
import { type Input, type PluginEntry, Record, type Task } from "./spec.ts"

type Json = typeof Schema.Json.Type

/** A step of a replicate failed before its record could be written. */
export class RunFailed extends Data.TaggedError("RunFailed")<{ readonly step: string; readonly message: string }> {}

const failed = (step: string) => (cause: { readonly message?: string }) => new RunFailed({ step, message: Option.getOrElse(Option.fromUndefinedOr(cause.message), () => step) })

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const encodeRecord = Schema.encodeSync(Schema.fromJsonString(Record))

/** One replicate to run. */
export interface Job {
  readonly task: Task
  readonly condition: string
  readonly commit: string
  readonly replicate: number
}

/** Every replicate of the input, task by task, condition by condition. */
export const jobsOf = (input: Input): ReadonlyArray<Job> =>
  input.tasks.flatMap((task) =>
    Object.entries(task.conditions).flatMap(([condition, commit]) => Arr.range(1, input.replicates).map((replicate) => ({ task, condition, commit, replicate }))),
  )

/** A command's exit and its whole output (stdout and stderr), bounded by `within`; past it the process group is killed and the exit is 124. */
export const exec = Effect.fn("textEval.exec")(function* (argv: ReadonlyArray<string>, cwd: string, env: Readonly<globalThis.Record<string, string>>, within: Duration.Duration) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const [command = "true", ...args] = argv
  const handle = yield* spawner.spawn(ChildProcess.make(command, args, { cwd, env, extendEnv: false, stdin: "ignore", forceKillAfter: "5 seconds" }))
  const output = yield* handle.all.pipe(Stream.decodeText(), Stream.mkString, Effect.forkScoped)
  const exit = yield* handle.exitCode.pipe(Effect.timeoutOption(within))
  return yield* Option.match(exit, {
    onNone: () => handle.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore, Effect.as({ exit: 124, output: "" })),
    onSome: (code) => Effect.map(Fiber.join(output), (text) => ({ exit: Number(code), output: text })),
  })
}, Effect.scoped)

/** A git command that must succeed: its output, trimmed. */
const git = (cwd: string, args: ReadonlyArray<string>, env: Readonly<globalThis.Record<string, string>>) =>
  exec(["git", ...args], cwd, env, Duration.minutes(10)).pipe(
    Effect.mapError(failed(`git ${args[0] ?? ""}`)),
    Effect.filterOrFail(
      (done) => done.exit === 0,
      (done) => new RunFailed({ step: `git ${args.join(" ")}`, message: done.output.trim() }),
    ),
    Effect.map((done) => done.output.trim()),
  )

/** The caller's terminal basics and proxy settings: the only caller variables a replicate sees. */
const callerEnv = Effect.forEach([...TERMINAL_VARIABLES, ...PROXY_VARIABLES], (name) =>
  Config.option(Config.String(name)).pipe(Effect.map((value) => Option.toArray(Option.map(Option.filter(value, (text) => text !== ""), (text) => [name, text] as const)))),
).pipe(Effect.map((pairs) => Object.fromEntries(pairs.flat())))

/** What a wrapper (systemd-run --user) needs of the caller to reach the user's service manager; the replicate never sees them. */
export const WRAPPER_VARIABLES = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"] as const

/** The caller's `WRAPPER_VARIABLES` that are set. */
const wrapperCallerEnv = Effect.forEach(WRAPPER_VARIABLES, (name) =>
  Config.option(Config.String(name)).pipe(Effect.map((value) => Option.toArray(Option.map(Option.filter(value, (text) => text !== ""), (text) => [name, text] as const)))),
).pipe(Effect.map((pairs) => Object.fromEntries(pairs.flat())))

/**
 * A task's wrapper as an argv prefix that works with the replicate's bare environment: the wrapper gets the caller's
 * `WRAPPER_VARIABLES` (`systemd-run --user` fails at once without them), and the command it runs has them taken out
 * again, so the replicate's environment is the same on every host. No wrapper, no prefix.
 */
export const wrapperArgv = (wrapper: ReadonlyArray<string>, caller: Readonly<globalThis.Record<string, string>>): ReadonlyArray<string> =>
  Match.value(wrapper.length).pipe(
    Match.when(0, (): ReadonlyArray<string> => []),
    Match.orElse(() => ["env", ...Object.entries(caller).map(([name, value]) => `${name}=${value}`), ...wrapper, "env", ...WRAPPER_VARIABLES.flatMap((name) => ["-u", name])]),
  )

/** A scratch home's own parts: the XDG folders and a git identity, nothing else. */
const homeEnv = (home: string) => ({
  HOME: home,
  XDG_CONFIG_HOME: `${home}/.config`,
  XDG_DATA_HOME: `${home}/.local/share`,
  XDG_STATE_HOME: `${home}/.local/state`,
  XDG_CACHE_HOME: `${home}/.cache`,
  GIT_CONFIG_NOSYSTEM: "1",
})

/** A plugin entry with `{home}` in its option texts made the replicate's home. */
const withHome = (entry: PluginEntry, home: string): Json =>
  Match.value(entry).pipe(
    Match.when(Predicate.isString, (path) => path),
    Match.orElse((object) => ({ package: object.package, options: Schema.decodeSync(Schema.fromJsonString(Schema.Json))(encodeJson(object.options).replaceAll("{home}", home)) })),
  )

/** The provider's entry with its base URL on the relay. */
const relayedProvider = (entry: Option.Option<Json>, url: string): Json => {
  const object = Option.getOrElse(Option.filter(entry, Predicate.isObject), () => ({}))
  const settings = Option.getOrElse(Option.filter(Option.fromUndefinedOr(Object.entries(object).find(([name]) => name === "settings")?.[1]), Predicate.isObject), () => ({}))
  return { ...object, settings: { ...settings, baseURL: url } }
}

/** Whether a plugin entry is the one at `dir` (a path, or an object's package). */
export const isPlugin = (entry: PluginEntry, dir: string): boolean =>
  Match.value(entry).pipe(Match.when(Predicate.isString, (path) => path), Match.orElse((object) => object.package)).replace(/\/+$/, "") === dir

/**
 * The run's whole OpenCode config, as `OPENCODE_CONFIG_CONTENT`: nothing of it lands in the clone. With a lent login
 * (`lent`) the Anthropic auth plugin is loaded too, as every condition's server loads it: it alone sends an OAuth token.
 */
export const configOf = (input: Input, home: string, relay: string, lent = false): Json => {
  const providers: Readonly<globalThis.Record<string, Json>> = Option.getOrElse(Option.fromUndefinedOr(input.providers), () => ({}))
  const auth = Arr.filter([anthropicAuthPlugin], () => lent && !input.plugins.some((entry) => isPlugin(entry, anthropicAuthPlugin)))
  return {
    model: input.model.split("#")[0] ?? input.model,
    autoupdate: false,
    share: "disabled",
    plugins: [...input.plugins.map((entry) => withHome(entry, home)), ...auth],
    providers: { ...providers, [input.relay.provider]: relayedProvider(Option.fromUndefinedOr(providers[input.relay.provider]), relay) },
  }
}

/** A free loopback port: the system's pick for a listener opened and closed at once. */
const freePort = Effect.scoped(
  Effect.map(Layer.build(BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 })), (services) => Number(HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address).split(":").at(-1))),
)

const hex = (count: number) => Effect.map(Effect.forEach(Arr.range(1, count), () => Random.nextIntBetween(0, 16)), (digits) => digits.map((digit) => (digit % 16).toString(16)).join(""))

/** A new repository at `dir` with `base` and `commit` fetched from `repository` and nothing checked out; answers their hashes. */
const fetchedAt = Effect.fn("textEval.fetchedAt")(function* (repository: string, base: string, commit: string, dir: string, env: Readonly<globalThis.Record<string, string>>) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(dir, { recursive: true })
  yield* git(dir, ["init", "-q", "-b", "work"], env)
  const fetched = (ref: string) => git(dir, ["fetch", "-q", "--no-tags", repository, ref], env).pipe(Effect.andThen(git(dir, ["rev-parse", "FETCH_HEAD"], env)))
  const baseSha = yield* fetched(base)
  const commitSha = yield* fetched(commit)
  yield* fs.remove(`${dir}/.git/FETCH_HEAD`, { force: true })
  return { baseSha, commitSha }
})

/** The fixed author and committer of a checkout's one start commit: the same for every condition, so its hash names only the tree. */
const START_IDENTITY = {
  GIT_AUTHOR_NAME: "eval",
  GIT_AUTHOR_EMAIL: "eval@localhost",
  GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "eval",
  GIT_COMMITTER_EMAIL: "eval@localhost",
  GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
}

/**
 * A replicate's checkout, `${root}/work`: a new repository whose object store holds only the condition's tree, as one
 * parentless commit on `work` (no parent, no other ref, no reflog, no remote, no alternates, no unreachable object), so
 * no git command in it reaches text its condition removed. The base and the condition are fetched into a source
 * repository beside it, which lends the tree's objects for one repack and is removed before this returns. Answers the
 * base's and the condition's hashes, the start commit, the condition's files and the files it changes against the base.
 */
export const checkoutAt = Effect.fn("textEval.checkoutAt")(function* (repository: string, base: string, commit: string, root: string, env: Readonly<globalThis.Record<string, string>>) {
  const fs = yield* FileSystem.FileSystem
  const source = `${root}/source`
  const work = `${root}/work`
  const { baseSha, commitSha } = yield* fetchedAt(repository, base, commit, source, env)
  const files = yield* git(source, ["ls-tree", "-r", "--name-only", commitSha], env)
  const text = yield* git(source, ["diff", "--name-only", baseSha, commitSha], env)
  const tree = yield* git(source, ["rev-parse", `${commitSha}^{tree}`], env)
  yield* fs.makeDirectory(work, { recursive: true })
  yield* git(work, ["init", "-q", "-b", "work", "--template="], env)
  const borrowing = { ...env, ...START_IDENTITY, GIT_ALTERNATE_OBJECT_DIRECTORIES: `${source}/.git/objects` }
  const start = yield* git(work, ["commit-tree", tree, "-m", "start"], borrowing)
  yield* git(work, ["-c", "core.logAllRefUpdates=false", "update-ref", "refs/heads/work", start], borrowing)
  yield* git(work, ["repack", "-a", "-d", "-q"], borrowing)
  yield* fs.remove(source, { recursive: true })
  yield* git(work, ["-c", "core.logAllRefUpdates=false", "checkout", "-q", "-f"], env)
  yield* fs.remove(`${work}/.git/logs`, { recursive: true, force: true })
  return { work, baseSha, commitSha, start, files: lines(files), text: lines(text) }
})

/**
 * The replicate's work as a patch against the base, as a full-history clone gives it (`git add -A`, then
 * `git diff --cached --binary <base>` in the checkout, its index, attributes and config): the base's objects come from
 * a checkout of the base made at `${root}/accept` (where the acceptance runs after), lent to that one diff and never
 * copied in. Runs once the session has ended.
 */
export const patchOf = Effect.fn("textEval.patchOf")(function* (repository: string, baseSha: string, root: string, work: string, env: Readonly<globalThis.Record<string, string>>) {
  const accept = `${root}/accept`
  yield* fetchedAt(repository, baseSha, baseSha, accept, env)
  yield* git(accept, ["checkout", "-q", "-B", "work", baseSha], env)
  yield* git(work, ["add", "-A"], env)
  const patch = yield* exec(["git", "diff", "--cached", "--binary", baseSha], work, { ...env, GIT_ALTERNATE_OBJECT_DIRECTORIES: `${accept}/.git/objects` }, Duration.minutes(5))
  return yield* Effect.filterOrFail(
    Effect.succeed(patch),
    (done) => done.exit === 0,
    (done) => new RunFailed({ step: "git diff", message: done.output.trim() }),
  ).pipe(Effect.map((done) => done.output))
})

const lines = (text: string) => text.split("\n").filter((line) => line !== "")

/**
 * While the scope lasts, each folder can be entered by a name but listed by no one (mode 311: its owner still creates
 * in it by name); after, its mode as it was. The runner keeps the names it made in `manifest.tsv` and the records.
 */
export const unlisted = (dirs: ReadonlyArray<string>) =>
  Effect.forEach(
    Arr.dedupe(dirs),
    (dir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(dir, { recursive: true })
        const mode = (yield* fs.stat(dir)).mode & 0o777
        yield* Effect.acquireRelease(fs.chmod(dir, 0o311), () => fs.chmod(dir, mode).pipe(Effect.ignore))
      }),
    { discard: true },
  )

/** Every file under `dir`, relative to it. */
const filesUnder = Effect.fn("textEval.filesUnder")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem
  const names = yield* fs.readDirectory(dir, { recursive: true })
  const kinds = yield* Effect.forEach(names, (name) => Effect.map(fs.stat(`${dir}/${name}`), (info) => ({ name, file: info.type === "File" })), { concurrency: 8 })
  return Arr.sort(kinds.flatMap((each) => Arr.filter([each.name], () => each.file)), Order.String)
})

/** The scratch home: XDG folders, a git identity, and the condition's home folder (when its tree has one) copied in. */
const seedHome = Effect.fn("textEval.seedHome")(function* (task: Task, work: string, home: string) {
  const fs = yield* FileSystem.FileSystem
  yield* Effect.forEach([".config/opencode", ".local/share", ".local/state", ".cache"], (dir) => fs.makeDirectory(`${home}/${dir}`, { recursive: true }), { discard: true })
  yield* fs.writeFileString(`${home}/.gitconfig`, "[user]\n\tname = eval\n\temail = eval@localhost\n[init]\n\tdefaultBranch = main\n")
  const folder = Option.map(Option.fromUndefinedOr(task.home), (name) => `${work}/${name}`)
  yield* Effect.forEach(Option.toArray(folder), (from) => Effect.when(fs.copy(from, home, { overwrite: true }), fs.exists(from)), { discard: true })
  const seeded = yield* Effect.forEach(Option.toArray(folder), (from) => Effect.map(fs.exists(from), (there) => Arr.filter([from], () => there)))
  return yield* Effect.map(Effect.forEach(seeded.flat(), filesUnder), (lists) => lists.flat().map((name) => `~/${name}`))
})

const CredentialInput = Schema.fromJsonString(
  Schema.Struct({
    integrationID: Schema.String,
    label: Schema.String,
    activate: Schema.Boolean,
    value: Schema.Struct({ type: Schema.Literal("oauth"), methodID: Schema.String, refresh: Schema.String, access: Schema.String, expires: Schema.Int }),
  }),
)

/**
 * Hands the lent login to a replicate's server through its own API, in its body (never a command line): the Anthropic
 * auth plugin's own sign-in (`claude-max`), so the plugin sends it as Claude Code does, with no refresh token, so
 * neither the server nor the plugin can refresh it.
 */
const handOver = (url: string, authorization: string, lent: Placed) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const body = Schema.encodeSync(CredentialInput)({ integrationID: LENT_PROVIDER, label: "lent", activate: true, value: { type: "oauth", methodID: METHOD_ID, refresh: "", access: lent.access, expires: lent.expires } })
    const response = yield* client
      .execute(HttpClientRequest.post(`${url}/api/credential`, { headers: { authorization }, body: HttpBody.text(body, "application/json") }))
      .pipe(Effect.mapError(() => new RunFailed({ step: "lend", message: "the scratch server did not answer the lent login's hand-over" })))
    return yield* Effect.filterOrFail(Effect.succeed(response.status), (status) => status === 200, (status) => new RunFailed({ step: "lend", message: `the scratch server refused the lent login (${status})` }))
  })

/** Waits until the server's info route answers with the run's secret. */
const ready = (url: string, authorization: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    return yield* client.execute(HttpClientRequest.get(`${url}/api/info`, { headers: { authorization } })).pipe(
      Effect.filterOrFail((response) => response.status === 200, () => new RunFailed({ step: "ready", message: "not yet" })),
      Effect.timeout("2 seconds"),
      Effect.retry({ schedule: Schedule.spaced("250 millis"), times: 480 }),
      Effect.mapError(() => new RunFailed({ step: "ready", message: `the server at ${url} did not answer within 2 minutes` })),
      Effect.asVoid,
    )
  })

/** The last `count` non-empty lines of a text. */
const lastLines = (text: string, count: number) => text.split("\n").filter((line) => line.trim() !== "").slice(-count).join("\n")

/**
 * The replicate's server, started from `argv` with its whole output in `log`, answering at `url`. A server that exits
 * before it answers fails the replicate at once, and a failure either way quotes the log's last lines: the server's
 * own error, never a bare timeout.
 */
export const startServer = Effect.fn("textEval.startServer")(function* (argv: ReadonlyArray<string>, cwd: string, env: Readonly<globalThis.Record<string, string>>, log: string, url: string, authorization: string) {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const [command = "bun", ...args] = argv
  const server = yield* spawner.spawn(ChildProcess.make(command, args, { cwd, env, extendEnv: false, stdin: "ignore", forceKillAfter: "5 seconds" }))
  const logging = yield* server.all.pipe(Stream.run(fs.sink(log)), Effect.ignore, Effect.forkScoped)
  const logTail = Effect.map(fs.readFileString(log).pipe(Effect.orElseSucceed(() => "")), (text) => lastLines(text, 20))
  const exited = server.exitCode.pipe(
    Effect.orElseSucceed(() => -1),
    Effect.flatMap((code) =>
      Effect.flatMap(Fiber.join(logging).pipe(Effect.andThen(logTail)), (tail) => Effect.fail(new RunFailed({ step: "server", message: `the server exited with ${Number(code)} before it answered; its log ends:\n${tail}` }))),
    ),
  )
  yield* Effect.raceFirst(ready(url, authorization), exited).pipe(
    Effect.catchTag("RunFailed", (failure) =>
      Match.value(failure.step).pipe(
        Match.when("ready", () => Effect.flatMap(logTail, (tail) => Effect.fail(new RunFailed({ step: "ready", message: `${failure.message}; its log ends:\n${tail}` })))),
        Match.orElse(() => Effect.fail(failure)),
      ),
    ),
  )
})

const SessionList = Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) }))
const Exported = Schema.Struct({ info: Schema.Struct({ tokens: Schema.optional(Schema.Struct({ input: Schema.Number, output: Schema.Number })) }) })

/** Input and output tokens over every exported session. */
const tokensOf = (transcripts: ReadonlyArray<Json>) => {
  const each = Arr.getSomes(transcripts.map((transcript) => Option.flatMap(Schema.decodeUnknownOption(Exported)(transcript), (exported) => Option.fromUndefinedOr(exported.info.tokens))))
  return { input: Arr.reduce(each, 0, (sum, tokens) => sum + tokens.input), output: Arr.reduce(each, 0, (sum, tokens) => sum + tokens.output) }
}

/** The server's own log files under the scratch home, joined. */
const serverLogs = Effect.fn("textEval.serverLogs")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const folder = `${home}/.local/share/opencode/log`
  const names = yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed(() => []))
  const texts = yield* Effect.forEach(Arr.sort(names.filter((name) => name.endsWith(".log")), Order.String), (name) => fs.readFileString(`${folder}/${name}`).pipe(Effect.orElseSucceed(() => "")))
  return texts.join("\n")
})

/** The replicate's folder under the run's output. */
export const runDir = (out: string, job: Pick<Job, "task" | "condition" | "replicate">) => `${out}/runs/${job.task.id}/${job.condition}/${job.replicate}`

/** One replicate, start to record. */
export const runOne = Effect.fn("textEval.runOne")(function* (input: Input, job: Job, scratch: string, keep: boolean, lent: boolean) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = runDir(input.out, job)
  yield* fs.makeDirectory(dir, { recursive: true })
  const root = path.join(scratch, yield* hex(12))
  const work = `${root}/work`
  const home = `${root}/home`
  yield* fs.writeFileString(`${input.out}/manifest.tsv`, `${[job.task.id, job.condition, job.replicate, root].join("\t")}\n`, { flag: "a" })
  const caller = yield* callerEnv
  const env = { ...caller, ...homeEnv(home), ...Option.getOrElse(Option.fromUndefinedOr(job.task.env), () => ({})) }
  const { baseSha, commitSha, start, files, text } = yield* checkoutAt(input.repository, job.task.base, job.commit, root, env)
  const homeFiles = yield* seedHome(job.task, work, home)
  const wrapper = wrapperArgv(Option.getOrElse(Option.fromUndefinedOr(job.task.wrapper), () => []), yield* wrapperCallerEnv)
  const wall = Duration.minutes(job.task.wallMinutes)
  const setup = yield* Option.match(Option.fromUndefinedOr(job.task.setup), {
    onNone: () => Effect.succeed({ exit: 0, output: "" }),
    onSome: (command) => exec([...wrapper, "/bin/sh", "-c", command], work, env, wall),
  })
  yield* fs.writeFileString(`${dir}/setup.txt`, setup.output)
  const lease = yield* Effect.when(Effect.flatMap(Clock.currentTimeMillis, (now) => place(input.out, now, Duration.toMillis(wall))), Effect.succeed(lent)).pipe(Effect.map(Option.flatten), Effect.mapError(failed("lend")))
  const session = yield* Effect.scoped(sessionOf(input, job, { dir, work, home, env, wrapper, wall, lease }))
  const logs = yield* serverLogs(home)
  yield* fs.writeFileString(`${dir}/opencode.log`, logs)
  yield* fs.writeFileString(`${dir}/diff.patch`, yield* patchOf(input.repository, baseSha, root, work, env))
  yield* fs.writeFileString(`${dir}/commits.txt`, yield* git(work, ["log", "--format=%s", `${start}..HEAD`], env))
  const accepted = yield* acceptance(job, { dir, root, env, wrapper, wall })
  const record: Record = {
    task: job.task.id,
    condition: job.condition,
    replicate: job.replicate,
    base: baseSha,
    commit: commitSha,
    refs: [job.task.base, job.commit],
    work,
    home,
    out: input.out,
    scratch,
    repository: input.repository,
    files: [...files, ...homeFiles],
    text,
    sessions: session.sessions,
    requests: session.seen.requests,
    turns: session.seen.turns,
    capped: session.seen.capped,
    timedOut: session.exit === 124,
    runExit: session.exit,
    setupExit: setup.exit,
    acceptanceExit: accepted.exit,
    applied: accepted.applied,
    pluginErrors: logs.split("\n").filter((line) => line.includes('message="failed to load plugin"')).length,
    inputTokens: session.tokens.input,
    outputTokens: session.tokens.output,
  }
  yield* fs.writeFileString(`${dir}/record.json`, `${encodeRecord(record)}\n`)
  yield* Effect.when(fs.remove(root, { recursive: true, force: true }), Effect.succeed(!keep))
  return record
})

interface Places {
  readonly dir: string
  readonly work: string
  readonly home: string
  readonly env: Readonly<globalThis.Record<string, string>>
  readonly wrapper: ReadonlyArray<string>
  readonly wall: Duration.Duration
  /** The lent login this replicate's server gets, if any. */
  readonly lease: Option.Option<Placed>
}

/** The server, the one prompt, and the exported sessions; the server stops when the scope closes. */
const sessionOf = Effect.fn("textEval.sessionOf")(function* (input: Input, job: Job, places: Places) {
  const fs = yield* FileSystem.FileSystem
  const relay = yield* startRelay(input.relay.upstream, places.dir, job.task.turns, Option.map(places.lease, (lent) => lent.lease.until))
  const lent = Option.isSome(places.lease)
  const port = yield* freePort
  const password = yield* hex(32)
  const launch = forkLaunch(input.fork, "bun")
  const url = `http://127.0.0.1:${port}`
  const env = {
    ...places.env,
    ...launch.env,
    OPENCODE_DB: `${places.home}/.local/share/opencode/opencode.db`,
    OPENCODE_CONFIG_DIR: `${places.home}/.config/opencode`,
    OPENCODE_CONFIG_CONTENT: encodeJson(configOf(input, places.home, relay.url, lent)),
    // The auth plugin sends an OAuth request only to Anthropic's origin or this one, keeping its path: the relay's.
    ...Object.fromEntries(Arr.filter([["ANTHROPIC_BASE_URL", relay.origin] as const], () => lent)),
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_SERVER_PASSWORD: password,
    OPENCODE_PASSWORD: password,
  }
  const authorization = `Basic ${Base64.encode(`opencode:${password}`)}`
  yield* startServer([...places.wrapper, ...launch.base, "serve", "--hostname", "127.0.0.1", "--port", String(port)], places.work, env, `${places.dir}/server.log`, url, authorization)
  yield* Effect.forEach(Option.toArray(places.lease), (lent) => handOver(url, authorization, lent), { discard: true })
  const cli = (args: ReadonlyArray<string>, within: Duration.Duration) => exec([...launch.base, ...args], places.work, env, within)
  const run = yield* cli(["run", "--server", url, "--auto", "--format", "json", "--model", input.model, ...Option.match(Option.fromUndefinedOr(input.agent), { onNone: () => [], onSome: (agent) => ["--agent", agent] }), job.task.prompt], places.wall)
  yield* fs.writeFileString(`${places.dir}/run.jsonl`, run.output)
  const listed = yield* cli(["api", "GET", "/api/session", "--server", url], Duration.minutes(1))
  const sessions = Option.match(Schema.decodeUnknownOption(SessionList)(listed.output), { onNone: () => [], onSome: (list) => list.data.map((each) => each.id) })
  const transcripts = yield* Effect.forEach(sessions, (id) =>
    Effect.map(cli(["session", "export", id, "--server", url], Duration.minutes(2)), (exported) => Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(exported.output)),
  )
  const kept = Arr.getSomes(transcripts)
  yield* fs.writeFileString(`${places.dir}/transcript.json`, `${encodeJson(kept)}\n`)
  return { exit: run.exit, sessions, seen: yield* relay.seen, tokens: tokensOf(kept) }
})

/** The acceptance command in the clean checkout of the base `patchOf` made, with the replicate's diff applied. */
const acceptance = Effect.fn("textEval.acceptance")(function* (
  job: Job,
  places: { readonly dir: string; readonly root: string; readonly env: Readonly<globalThis.Record<string, string>>; readonly wrapper: ReadonlyArray<string>; readonly wall: Duration.Duration },
) {
  const fs = yield* FileSystem.FileSystem
  const checkout = `${places.root}/accept`
  const patch = `${places.dir}/diff.patch`
  const empty = (yield* fs.readFileString(patch)).trim() === ""
  const apply = yield* Match.value(empty).pipe(
    Match.when(true, () => Effect.succeed({ exit: 0, output: "" })),
    Match.orElse(() => exec(["git", "apply", "--index", "--binary", patch], checkout, places.env, Duration.minutes(5))),
  )
  const setup = yield* Option.match(Option.fromUndefinedOr(job.task.setup), {
    onNone: () => Effect.succeed({ exit: 0, output: "" }),
    onSome: (command) => exec([...places.wrapper, "/bin/sh", "-c", command], checkout, places.env, places.wall),
  })
  const accepted = yield* Match.value(apply.exit).pipe(
    Match.when(0, () => exec([...places.wrapper, "/bin/sh", "-c", job.task.acceptance], checkout, places.env, places.wall)),
    Match.orElse(() => Effect.succeed({ exit: 125, output: `the diff did not apply:\n${apply.output}` })),
  )
  yield* fs.writeFileString(`${places.dir}/acceptance.txt`, `${setup.output}${accepted.output}`)
  return { exit: accepted.exit, applied: apply.exit === 0 }
})
