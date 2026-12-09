// Okra over the installed okra binary: each operation is one `okra repo`
// command, its JSON or its words read back. okra's failures print
// "[CODE] message" on stderr and exit 1; `path` of an uncached spec is
// NOT_CACHED, read here as a miss. Before its first command the layer finds
// the first of its candidate binaries that starts and checks that it is at
// least MIN_VERSION; only a passed check is kept, so okra installed meanwhile
// answers the next call.
import { Effect, Layer, Match, Option, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { type CleanAsk, type Listing, Okra, OkraMissing, RepoFailed } from "../service.ts"
import { INSTALL } from "../tool.ts"

/** The okra this mod reads: the native binary whose `repo fetch -json` answers { path, size, ref, fresh }. */
export const MIN_VERSION = [0, 14, 0] as const

export interface Options {
  /** The okra binaries to try, in order: by name on PATH or by path. The first that starts is used. */
  readonly binaries: ReadonlyArray<string>
  /** Added to this process's environment: HOME places okra's cache (`$HOME/.cache/repo`); Git's config may rewrite its remotes. */
  readonly env?: Readonly<Record<string, string>>
}

interface Ran {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

const FetchedJson = Schema.Struct({ path: Schema.String, ref: Schema.OptionFromNullOr(Schema.String), size: Schema.Number, fresh: Schema.Boolean })
const SpecJson = Schema.Struct({ registry: Schema.String, name: Schema.String, version: Schema.OptionFromNullOr(Schema.String) })
const ListJson = Schema.Struct({
  repos: Schema.Array(Schema.Struct({ spec: SpecJson, fetchedAt: Schema.String, lastAccessedAt: Schema.String, sizeBytes: Schema.Number, path: Schema.String })),
  total: Schema.Number,
  totalSize: Schema.Number,
})

/** okra's spec text for an entry's JSON spec (okra ergo/repo/spec.ergo `Text`): `owner/repo[@ref]` on GitHub, `<registry>:<name>[@version]` elsewhere. */
export const specText = (spec: typeof SpecJson.Type) => {
  const prefix = Match.value(spec.registry).pipe(
    Match.when("github", () => ""),
    Match.orElse((registry) => `${registry}:`),
  )
  return `${prefix}${spec.name}${Option.match(spec.version, { onNone: () => "", onSome: (version) => `@${version}` })}`
}

const CODED = /^\[([A-Z_]+)\] (.*)$/

/** The failure okra printed: its last "[CODE] message" line, else its last words. */
export const failureOf = (ran: Ran) => {
  const lines = ran.stderr.split("\n").map((line) => line.trim()).filter((line) => line !== "")
  const coded = lines.toReversed().flatMap((line) => Option.toArray(Option.fromNullishOr(CODED.exec(line))))
  return Option.match(Option.fromIterable(coded), {
    onSome: ([, code, message]) => new RepoFailed({ code: `${code}`, message: `${message}` }),
    onNone: () => new RepoFailed({ code: "OKRA", message: [lines.slice(-5).join("\n"), ran.stdout.trim(), `okra exited ${ran.code}`].find((text) => text !== "") ?? "" }),
  })
}

/** Whether `version` ("okra v0.14.0") is at least MIN_VERSION; none when it names no version. */
export const recent = (version: string) =>
  Option.map(Option.fromNullishOr(/v?(\d+)\.(\d+)\.(\d+)/.exec(version)), (match) => {
    const parts = match.slice(1, 4).map(Number)
    const at = parts.findIndex((part, i) => part !== MIN_VERSION[i])
    return at === -1 || (parts[at] ?? 0) > (MIN_VERSION[at] ?? 0)
  })

const missing = (binaries: ReadonlyArray<string>, why: string) =>
  new OkraMissing({ message: `okra is not installed (${binaries.join(", ")}: ${why}). Install it with \`${INSTALL}\`.` })

export const layer = (options: Options): Layer.Layer<Okra, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Layer.effect(
    Okra,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const text = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.mkString)
      /** Runs `binary args` to its end: its exit code and output; a binary that does not start fails with why. */
      const spawn = (binary: string, args: ReadonlyArray<string>) =>
        Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawner.spawn(ChildProcess.make(binary, [...args], { env: { ...options.env }, extendEnv: true, stdin: "ignore", forceKillAfter: "5 seconds" }))
            const [stdout, stderr, code] = yield* Effect.all([text(child.stdout), text(child.stderr), child.exitCode], { concurrency: "unbounded" })
            return { code: Number(code), stdout, stderr } satisfies Ran
          }),
        ).pipe(Effect.mapError((error) => `${error}`))
      /** The first candidate that starts and answers a recent enough version. */
      const find = Effect.gen(function* () {
        const reasons: Array<string> = []
        for (const binary of options.binaries) {
          const ran = yield* Effect.option(Effect.tapError(spawn(binary, ["--version"]), (why) => Effect.sync(() => reasons.push(why))))
          if (Option.isSome(ran)) {
            const version = ran.value.stdout.trim()
            const ok = yield* Option.match(recent(version), {
              onNone: () => Effect.fail(missing([binary], `it answers no version to --version: ${version}`)),
              onSome: Effect.succeed,
            })
            if (!ok) return yield* new OkraMissing({ message: `${version} is older than okra v${MIN_VERSION.join(".")}, which this tool reads. Update it with \`${INSTALL}\`.` })
            return binary
          }
        }
        return yield* missing(options.binaries, reasons.at(-1) ?? "no binary given")
      })
      const found: Array<string> = []
      const binary = Effect.suspend(() =>
        Option.match(Option.fromIterable(found), {
          onSome: (known) => Effect.succeed(known),
          onNone: () => Effect.tap(find, (chosen) => Effect.sync(() => found.push(chosen))),
        }),
      )
      const okra = (args: ReadonlyArray<string>) =>
        Effect.flatMap(binary, (chosen) => spawn(chosen, ["repo", ...args]).pipe(Effect.mapError((why) => missing([chosen], why))))
      const answer = (args: ReadonlyArray<string>) =>
        okra(args).pipe(Effect.filterOrFail((ran) => ran.code === 0, failureOf))
      const decoded = <S extends Schema.Top>(schema: S, args: ReadonlyArray<string>) =>
        answer(args).pipe(
          Effect.flatMap((ran) =>
            Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(ran.stdout.trim()).pipe(
              Effect.mapError((error) => new RepoFailed({ code: "OKRA_JSON", message: `okra repo ${args[0]} answered what this tool cannot read: ${error.message}` })),
            ),
          ),
        )
      return Okra.of({
        fetch: (spec, force) => decoded(FetchedJson, ["fetch", spec, "-json", ...Option.toArray(Option.liftPredicate("-force", () => force))]),
        path: (spec) =>
          okra(["path", spec]).pipe(
            Effect.flatMap((ran) => {
              if (ran.code === 0) return Effect.succeed(Option.some(ran.stdout.trim()))
              const failure = failureOf(ran)
              if (failure.code === "NOT_CACHED") return Effect.succeed(Option.none<string>())
              return Effect.fail(failure)
            }),
          ),
        list: decoded(ListJson, ["list", "-json"]).pipe(
          Effect.map((listing): Listing => ({ ...listing, repos: listing.repos.map(({ spec, ...entry }) => ({ ...entry, spec: specText(spec) })) })),
        ),
        // A spec not cached prints "Not found" on stderr and exits 0 with nothing on stdout.
        remove: (spec) => answer(["remove", spec]).pipe(Effect.map((ran) => Option.liftPredicate(ran.stdout.trim(), (path) => path !== ""))),
        clean: (ask: CleanAsk) =>
          answer([
            "clean",
            ...Option.match(ask.days, { onNone: () => [], onSome: (days) => ["-days", `${days}`] }),
            ...Option.match(ask.maxSize, { onNone: () => [], onSome: (size) => ["-max-size", size] }),
            Match.value(ask.dryRun).pipe(
              Match.when(true, () => "-dry-run"),
              Match.orElse(() => "-yes"),
            ),
          ]).pipe(Effect.map((ran) => [ran.stderr.trim(), ran.stdout.trim()].filter((part) => part !== "").join("\n"))),
      })
    }),
  )
