/**
 * What a psychoscript cell reaches of the machine (psycho.ts): `node:fs` (its synchronous functions and its promises),
 * `node:path`, `Bun.file` and `Bun.write`, `fetch`, `process` and `performance.now`, each an Effect over the
 * platform's services. A relative path is under the session's directory. A synchronous function's Effect runs while
 * the program waits on it (psychoscript's `sync` host function), so `readFileSync` is the platform's read.
 *
 * @module
 */
import { tmpdir } from "node:os"
import { Clock, ConfigProvider, Effect, FileSystem, Option, Path, Schema, Stdio, Stream } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { Host, StreamingResponse } from "psychoscript/effect"
import { Crossing, crossing } from "./psycho-lift.ts"

/** The services the machine's globals run on. */
export type MachineServices = FileSystem.FileSystem | Path.Path | HttpClient.HttpClient | Stdio.Stdio

/** What a program hands a host function in an argument: JSON data, or bytes. */
type Arg = Schema.Json | Uint8Array

/** A failure as the program catches it: an Error with the platform's words. */
const caught = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.mapError(effect, crossing)

/** Whether a read asks for text: an encoding, as a name or as `{ encoding }`. */
const isText = Schema.is(Schema.Union([Schema.String, Schema.Struct({ encoding: Schema.String })]))
/** Whether a call's options set `recursive`, or `force`. */
const isRecursive = Schema.is(Schema.Struct({ recursive: Schema.Literal(true) }))
const isForced = Schema.is(Schema.Struct({ force: Schema.Literal(true) }))

/** The access modes and copy flags of `node:fs` a cell can name, the same on every platform. */
const CONSTANTS = { F_OK: 0, X_OK: 1, W_OK: 2, R_OK: 4, COPYFILE_EXCL: 1 }
/** Whether `mode` (a number, or nothing) asks for `flag`. */
const asks = (mode: Arg, flag: number) => (Number(mode ?? 0) & flag) !== 0
/** A call the platform cannot make as asked. */
const refused = (message: string) => Effect.fail(new Crossing({ name: "Error", message }))

/** A file's stat as the program reads it. */
const statOf = (info: FileSystem.File.Info) => ({
  size: Number(info.size),
  mtimeMs: Option.getOrElse(Option.map(info.mtime, (date) => date.getTime()), () => 0),
  isFile: Host.fn(() => info.type === "File"),
  isDirectory: Host.fn(() => info.type === "Directory"),
  isSymbolicLink: Host.fn(() => info.type === "SymbolicLink"),
})

/** The file operations, each on a path under `directory`. */
const filesIn = (directory: string) => {
  const at = (path: Arg) => Effect.map(Path.Path, (paths) => paths.resolve(directory, String(path)))
  const on = <A, R>(path: Arg, use: (fs: FileSystem.FileSystem, file: string) => Effect.Effect<A, { readonly message: string }, R>) =>
    caught(Effect.flatMap(Effect.all([FileSystem.FileSystem, at(path)]), ([fs, file]) => use(fs, file)))
  /** Writes `data` (text or bytes) to the file, or appends it. */
  const put = (path: Arg, data: Arg, flag: "w" | "a") =>
    on(path, (fs, file) => {
      if (data instanceof Uint8Array) return fs.writeFile(file, data, { flag })
      return fs.writeFileString(file, String(data), { flag })
    })
  return {
    read: (path: Arg, encoding: Arg) =>
      on(path, (fs, file): Effect.Effect<string | Uint8Array, { readonly message: string }> => {
        if (isText(encoding)) return fs.readFileString(file)
        return fs.readFile(file)
      }),
    write: (path: Arg, data: Arg) => put(path, data, "w"),
    append: (path: Arg, data: Arg) => put(path, data, "a"),
    exists: (path: Arg) => on(path, (fs, file) => fs.exists(file)),
    list: (path: Arg) => on(path, (fs, file) => fs.readDirectory(file)),
    make: (path: Arg, options: Arg) => on(path, (fs, file) => fs.makeDirectory(file, { recursive: isRecursive(options) })),
    stat: (path: Arg) => on(path, (fs, file) => Effect.map(fs.stat(file), statOf)),
    linkStat: (path: Arg) => on(path, (fs, file) => Effect.map(fs.lstat(file), statOf)),
    real: (path: Arg) => on(path, (fs, file) => fs.realPath(file)),
    access: (path: Arg, mode: Arg) => {
      if (asks(mode, CONSTANTS.X_OK)) return refused("access: a cell cannot check X_OK; run `test -x` with tools.shell")
      return on(path, (fs, file) => fs.access(file, { readable: asks(mode, CONSTANTS.R_OK), writable: asks(mode, CONSTANTS.W_OK) }))
    },
    copy: (from: Arg, to: Arg, mode: Arg) => {
      if (asks(mode, CONSTANTS.COPYFILE_EXCL)) return refused("copyFile: a cell cannot copy with COPYFILE_EXCL; run `cp -n` with tools.shell")
      return on(from, (fs, file) => Effect.flatMap(at(to), (target) => fs.copyFile(file, target)))
    },
    rename: (from: Arg, to: Arg) => on(from, (fs, file) => Effect.flatMap(at(to), (target) => fs.rename(file, target))),
    unlink: (path: Arg) => on(path, (fs, file) => fs.remove(file)),
    remove: (path: Arg, options: Arg) =>
      on(path, (fs, file) => {
        const force = isForced(options)
        if (isRecursive(options)) return removeTree(fs, file, force)
        return fs.remove(file, { force })
      }),
    /** A fresh directory named `prefix` and six characters; its path begins with `prefix` as given, as Node's does. */
    makeTemp: (prefix: Arg) => {
      const given = String(prefix)
      const name = given.slice(given.lastIndexOf("/") + 1)
      return on(given.slice(0, given.length - name.length), (fs, parent) =>
        Effect.map(fs.makeTempDirectory({ directory: parent, prefix: name }), (made) => `${given}${made.slice(-6)}`),
      )
    },
  }
}

/**
 * Removes `file` and all it holds, under the host's temporary directory only: `file` itself and what it links to must
 * both be there once every link is resolved. Elsewhere it is refused, for a shell command shows what it deletes and the
 * permission rules read it.
 */
const removeTree = (fs: FileSystem.FileSystem, file: string, force: boolean) =>
  Effect.gen(function* () {
    const paths = yield* Path.Path
    const target = yield* Effect.option(fs.realPath(file))
    // Nothing there, or a link to nothing: there is no tree, and the plain removal says so or takes the link.
    if (Option.isNone(target)) return yield* fs.remove(file, { force })
    const root = `${yield* fs.realPath(tmpdir())}${paths.sep}`
    const here = paths.join(yield* fs.realPath(paths.dirname(file)), paths.basename(file))
    if (![here, target.value].every((each) => each.startsWith(root)))
      return yield* refused(`rm: a cell removes a directory with { recursive: true } only under ${tmpdir()}, and ${target.value} is not there; use tools.shell`)
    return yield* fs.remove(here, { recursive: true, force })
  })

/** Wraps what a cell does to the machine: `sync` while the program stands still for it, `async` when it goes on. */
export type Reach = <A, E, R>(work: Effect.Effect<A, E, R>, type: "sync" | "async") => Effect.Effect<A, E | Crossing, R>

/** A file function as a cell calls it: its arguments, and its answer or failure. */
type FileFunction = (args: ReadonlyArray<Arg>) => Effect.Effect<unknown, Crossing, FileSystem.FileSystem | Path.Path>
/**
 * The functions Node's `node:fs` and `node:fs/promises` have, by name. Written out, not read from the runtime: a save
 * that holds a running continuation resumes only on a worker with the same host functions, whatever its Bun version.
 */
const NODE_FUNCTIONS = [
  "access", "accessSync", "appendFile", "appendFileSync", "chmod", "chmodSync", "chown", "chownSync", "close", "closeSync", "copyFile",
  "copyFileSync", "cp", "cpSync", "createReadStream", "createWriteStream", "exists", "existsSync", "fchmod", "fchmodSync", "fchown",
  "fchownSync", "fdatasync", "fdatasyncSync", "fstat", "fstatSync", "fsync", "fsyncSync", "ftruncate", "ftruncateSync", "futimes",
  "futimesSync", "glob", "globSync", "lchmod", "lchmodSync", "lchown", "lchownSync", "link", "linkSync", "lstat", "lstatSync", "lutimes",
  "lutimesSync", "mkdir", "mkdirSync", "mkdtemp", "mkdtempDisposable", "mkdtempDisposableSync", "mkdtempSync", "open", "openAsBlob",
  "openAsBlobSync", "openSync", "opendir", "opendirSync", "read", "readFile", "readFileSync", "readSync", "readdir", "readdirSync",
  "readlink", "readlinkSync", "readv", "readvSync", "realpath", "realpathSync", "rename", "renameSync", "rm", "rmSync", "rmdir",
  "rmdirSync", "stat", "statSync", "statfs", "statfsSync", "symlink", "symlinkSync", "truncate", "truncateSync", "unlink", "unlinkSync",
  "unwatchFile", "utimes", "utimesSync", "watch", "watchFile", "write", "writeFile", "writeFileSync", "writeSync", "writev", "writevSync",
]

/** `functions` as module `name`'s, and each function Node has and a cell lacks as one that says so when it is called. */
const moduleOf = (name: string, functions: Readonly<Record<string, FileFunction>>, type: "sync" | "async", reach: Reach) => {
  const has = Object.keys(functions).sort().join(", ")
  const lacks = (missing: string): FileFunction => () => refused(`${name} has no ${missing} in a cell. It has: ${has}. For anything else use tools.shell`)
  const missing = NODE_FUNCTIONS.filter((each) => !Object.hasOwn(functions, each))
  return {
    ...Object.fromEntries(missing.map((each) => [each, Host.fn(lacks(each))])),
    ...Object.fromEntries(Object.entries(functions).map(([each, run]) => [each, Host.fn((args: ReadonlyArray<Arg>) => reach(run(args), type), { type })])),
    constants: CONSTANTS,
  }
}

/** `node:fs` (its synchronous functions) and `node:fs/promises` as far as cells use them; `reach` wraps each operation. */
export const fsOf = (directory: string, reach: Reach) => {
  const files = filesIn(directory)
  const functions = {
    readFile: ([path, encoding]) => files.read(path, encoding),
    writeFile: ([path, data]) => files.write(path, data),
    appendFile: ([path, data]) => files.append(path, data),
    readdir: ([path]) => files.list(path),
    mkdir: ([path, options]) => files.make(path, options),
    mkdtemp: ([prefix]) => files.makeTemp(prefix),
    stat: ([path]) => files.stat(path),
    lstat: ([path]) => files.linkStat(path),
    realpath: ([path]) => files.real(path),
    access: ([path, mode]) => files.access(path, mode),
    copyFile: ([from, to, mode]) => files.copy(from, to, mode),
    rename: ([from, to]) => files.rename(from, to),
    unlink: ([path]) => files.unlink(path),
    rm: ([path, options]) => files.remove(path, options),
  } satisfies Readonly<Record<string, FileFunction>>
  const synchronous = Object.fromEntries(Object.entries(functions).map(([name, run]) => [`${name}Sync`, run]))
  const promises = moduleOf("node:fs/promises", functions, "async", reach)
  return { sync: { ...moduleOf("node:fs", { ...synchronous, existsSync: ([path]) => files.exists(path) }, "sync", reach), promises }, promises }
}

/** `node:path`, a relative path resolved under `directory`. */
export const pathOf = (directory: string) => ({
  join: Host.fn((parts) => Effect.map(Path.Path, (paths) => paths.join(...parts.map(String)))),
  resolve: Host.fn((parts) => Effect.map(Path.Path, (paths) => paths.resolve(directory, ...parts.map(String)))),
  dirname: Host.fn(([path]) => Effect.map(Path.Path, (paths) => paths.dirname(String(path)))),
  basename: Host.fn(([path, suffix]) =>
    Effect.map(Path.Path, (paths) =>
      Option.match(Option.fromNullishOr(suffix), { onNone: () => paths.basename(String(path)), onSome: (each) => paths.basename(String(path), String(each)) }),
    ),
  ),
  extname: Host.fn(([path]) => Effect.map(Path.Path, (paths) => paths.extname(String(path)))),
  relative: Host.fn(([from, to]) => Effect.map(Path.Path, (paths) => paths.relative(String(from), String(to)))),
  isAbsolute: Host.fn(([path]) => Effect.map(Path.Path, (paths) => paths.isAbsolute(String(path)))),
  sep: Host.getter(() => Effect.map(Path.Path, (paths) => paths.sep)),
})

/** `Bun.file` and `Bun.write`, over the same file operations. */
export const bunFilesOf = (directory: string, reach: Reach) => {
  const files = filesIn(directory)
  const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Json))
  return {
    file: Host.fn(([path]) => ({
      text: Host.fn(() => reach(files.read(path, "utf8"), "async"), { type: "async" }),
      json: Host.fn(() => reach(Effect.flatMap(files.read(path, "utf8"), (text) => caught(decodeJson(String(text)))), "async"), { type: "async" }),
      exists: Host.fn(() => reach(files.exists(path), "async"), { type: "async" }),
      bytes: Host.fn(() => reach(files.read(path, false), "async"), { type: "async" }),
      size: Host.getter(() => Effect.map(files.stat(path), (stat) => stat.size)),
    })),
    write: Host.fn(([path, data]) => reach(Effect.as(files.write(path, data), String(data).length), "async"), { type: "async" }),
  }
}

/** A request's options as `fetch` takes them. */
const Init = Schema.Struct({
  method: Schema.optionalKey(Schema.Literals(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"])),
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  body: Schema.optionalKey(Schema.String),
})
const initOf = Schema.decodeUnknownOption(Init)

/** `fetch(url, init)`: the platform's HTTP client, its response streamed to the program as a `Response`; `inFlight` wraps each request. */
export const fetchOf = (inFlight: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E | Crossing, R> = (work) => work) =>
  Host.fn(
    ([url, init]) =>
      inFlight(Effect.gen(function* () {
        const options = Option.getOrElse(initOf(init), () => Init.make({}))
        const base = HttpClientRequest.make(options.method ?? "GET")(String(url), { headers: options.headers ?? {} })
        const request = Option.match(Option.fromUndefinedOr(options.body), { onNone: () => base, onSome: (body) => HttpClientRequest.bodyText(base, body) })
        const response = yield* caught(Effect.flatMap(HttpClient.HttpClient, (client) => client.execute(request)))
        return yield* Option.match(HttpClientResponse.toWeb(response), {
          onNone: () => Effect.fail(new Crossing({ name: "Error", message: "fetch: the HTTP client gave no web Response" })),
          onSome: (web) => Effect.succeed(new StreamingResponse(web)),
        })
      })),
    { type: "async" },
  )

/** The names a configuration node holds: a record's keys. */
const namesIn = (node: ConfigProvider.Node): ReadonlyArray<string> => {
  if (node._tag === "Record") return [...node.keys]
  return []
}

/** The process's environment, by name, as the platform's configuration reads it. */
const environment = Effect.gen(function* () {
  const provider = yield* ConfigProvider.ConfigProvider
  const root = yield* provider.load([])
  const names = Option.match(Option.fromUndefinedOr(root), { onNone: () => [], onSome: namesIn })
  const entries = yield* Effect.forEach(names, (name) =>
    Effect.map(provider.load([name]), (node) => Option.map(Option.filter(Option.fromUndefinedOr(node), (each) => each._tag === "Value"), (each) => [name, each.value] as const)),
  )
  return Object.fromEntries(entries.flatMap(Option.toArray))
})

/** Text or bytes written to a stream of the process, as the program hands them. */
const written = (data: Arg) => {
  if (data instanceof Uint8Array) return data
  return String(data)
}
const asText = (data: Arg) => {
  if (data instanceof Uint8Array) return new TextDecoder().decode(data)
  return String(data)
}

/** Writes `data` by `write`, unless `own` took it as text. */
const unlessOwn = <E, R>(own: (text: string) => Effect.Effect<boolean>, data: Arg, write: Effect.Effect<void, E, R>) =>
  Effect.flatMap(own(asText(data)), (took) => caught(Effect.asVoid(Effect.when(write, Effect.succeed(!took)))))

/**
 * `process` as far as cells use it: its directory, environment, platform, output streams, and `exit`, which ends the
 * worker. A write goes to the process's stream unless `own` took its text.
 */
export const processOf = (directory: string, exit: (code: number) => Effect.Effect<void>, own: (text: string) => Effect.Effect<boolean>) => ({
  cwd: Host.fn(() => directory),
  exit: Host.fn(([code]) => exit(Number(code ?? 0))),
  env: Host.getter(() => caught(environment)),
  platform: process.platform,
  stdout: { write: Host.fn(([data]) => unlessOwn(own, data, Effect.flatMap(Stdio.Stdio, (stdio) => Stream.run(Stream.make(written(data)), stdio.stdout({ endOnDone: false }))))) },
  stderr: { write: Host.fn(([data]) => unlessOwn(own, data, Effect.flatMap(Stdio.Stdio, (stdio) => Stream.run(Stream.make(written(data)), stdio.stderr({ endOnDone: false }))))) },
})

/** `performance.now()`: milliseconds since `origin` (nanoseconds), as the clock reads them. */
export const performanceOf = (origin: bigint) => ({
  now: Host.fn(() => Effect.map(Clock.currentTimeNanos, (now) => Number(now - origin) / 1_000_000)),
})
