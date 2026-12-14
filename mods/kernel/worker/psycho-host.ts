/**
 * What a psychoscript cell reaches of the machine (psycho.ts): `node:fs` (its synchronous functions and its promises),
 * `node:path`, `Bun.file` and `Bun.write`, `fetch`, `process` and `performance.now`, each an Effect over the
 * platform's services. A relative path is under the session's directory. A synchronous function's Effect runs while
 * the program waits on it (psychoscript's `sync` host function), so `readFileSync` is the platform's read.
 *
 * @module
 */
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
const Recursive = Schema.Struct({ recursive: Schema.optionalKey(Schema.Boolean) })
const recursiveOf = (options: Arg) => Option.getOrElse(Option.flatMap(Schema.decodeUnknownOption(Recursive)(options), (each) => Option.fromUndefinedOr(each.recursive)), () => false)

/** A file's stat as the program reads it. */
const statOf = (info: FileSystem.File.Info) => ({
  size: Number(info.size),
  mtimeMs: Option.getOrElse(Option.map(info.mtime, (date) => date.getTime()), () => 0),
  isFile: Host.fn(() => info.type === "File"),
  isDirectory: Host.fn(() => info.type === "Directory"),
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
    make: (path: Arg, options: Arg) => on(path, (fs, file) => fs.makeDirectory(file, { recursive: recursiveOf(options) })),
    stat: (path: Arg) => on(path, (fs, file) => Effect.map(fs.stat(file), statOf)),
  }
}

/** `node:fs` and `node:fs/promises` as far as cells use them: reads, writes, listings and stats. */
export const fsOf = (directory: string) => {
  const files = filesIn(directory)
  const promises = {
    readFile: Host.fn(([path, encoding]) => files.read(path, encoding), { type: "async" }),
    writeFile: Host.fn(([path, data]) => files.write(path, data), { type: "async" }),
    appendFile: Host.fn(([path, data]) => files.append(path, data), { type: "async" }),
    readdir: Host.fn(([path]) => files.list(path), { type: "async" }),
    mkdir: Host.fn(([path, options]) => files.make(path, options), { type: "async" }),
    stat: Host.fn(([path]) => files.stat(path), { type: "async" }),
  }
  const sync = {
    readFileSync: Host.fn(([path, encoding]) => files.read(path, encoding)),
    writeFileSync: Host.fn(([path, data]) => files.write(path, data)),
    appendFileSync: Host.fn(([path, data]) => files.append(path, data)),
    existsSync: Host.fn(([path]) => files.exists(path)),
    readdirSync: Host.fn(([path]) => files.list(path)),
    mkdirSync: Host.fn(([path, options]) => files.make(path, options)),
    statSync: Host.fn(([path]) => files.stat(path)),
    promises,
  }
  return { sync, promises }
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
export const bunFilesOf = (directory: string) => {
  const files = filesIn(directory)
  const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Json))
  return {
    file: Host.fn(([path]) => ({
      text: Host.fn(() => files.read(path, "utf8"), { type: "async" }),
      json: Host.fn(() => Effect.flatMap(files.read(path, "utf8"), (text) => caught(decodeJson(String(text)))), { type: "async" }),
      exists: Host.fn(() => files.exists(path), { type: "async" }),
      bytes: Host.fn(() => files.read(path, false), { type: "async" }),
      size: Host.getter(() => Effect.map(files.stat(path), (stat) => stat.size)),
    })),
    write: Host.fn(([path, data]) => Effect.as(files.write(path, data), String(data).length), { type: "async" }),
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
export const fetchOf = (inFlight: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = (work) => work) =>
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

/** `process` as far as cells use it: its directory, environment, platform, output streams, and `exit`, which ends the worker. */
export const processOf = (directory: string, exit: (code: number) => Effect.Effect<void>) => ({
  cwd: Host.fn(() => directory),
  exit: Host.fn(([code]) => exit(Number(code ?? 0))),
  env: Host.getter(() => caught(environment)),
  platform: process.platform,
  stdout: { write: Host.fn(([data]) => caught(Effect.flatMap(Stdio.Stdio, (stdio) => Stream.run(Stream.make(written(data)), stdio.stdout({ endOnDone: false }))))) },
  stderr: { write: Host.fn(([data]) => caught(Effect.flatMap(Stdio.Stdio, (stdio) => Stream.run(Stream.make(written(data)), stdio.stderr({ endOnDone: false }))))) },
})

/** `performance.now()`: milliseconds since `origin` (nanoseconds), as the clock reads them. */
export const performanceOf = (origin: bigint) => ({
  now: Host.fn(() => Effect.map(Clock.currentTimeNanos, (now) => Number(now - origin) / 1_000_000)),
})
