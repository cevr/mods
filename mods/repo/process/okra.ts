// Okra over the installed okra binary: each operation is one `okra repo`
// command, its JSON or its words read back. okra's failures print
// "[CODE] message" on stderr and exit 1; `path` of an uncached spec is
// NOT_CACHED, read here as a miss. Before its first command the layer checks
// that okra starts and is at least MIN_VERSION, once per layer.
import { Effect, Layer, Option, Schema } from "effect"
import { type CleanAsk, type Fetched, type Listing, Okra, OkraMissing, RepoFailed, specText } from "../service.ts"
import { INSTALL } from "../tool.ts"

/** The okra this mod reads: the native binary whose `repo fetch -json` answers { path, size, ref, fresh }. */
export const MIN_VERSION = [0, 14, 0] as const

export interface Options {
  /** The okra binary, by name on PATH or by path. */
  readonly binary: string
  /** Added to this process's environment: HOME places okra's cache (`$HOME/.cache/repo`); Git's config may rewrite its remotes. */
  readonly env?: Readonly<Record<string, string>>
}

interface Ran {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

const FetchedJson = Schema.Struct({ path: Schema.String, ref: Schema.NullOr(Schema.String), size: Schema.Number, fresh: Schema.Boolean })
const ListJson = Schema.Struct({
  repos: Schema.Array(
    Schema.Struct({
      spec: Schema.Struct({ registry: Schema.String, name: Schema.String, version: Schema.optional(Schema.NullOr(Schema.String)) }),
      fetchedAt: Schema.String,
      lastAccessedAt: Schema.String,
      sizeBytes: Schema.Number,
      path: Schema.String,
    }),
  ),
  total: Schema.Number,
  totalSize: Schema.Number,
})

/** The failure okra printed: its last "[CODE] message" line, else its last words. */
export const failureOf = (ran: Ran) => {
  const lines = ran.stderr.split("\n").map((line) => line.trim()).filter((line) => line !== "")
  const coded = lines.toReversed().map((line) => /^\[([A-Z_]+)\] (.*)$/.exec(line)).find((match) => match !== null)
  return coded
    ? new RepoFailed({ code: coded[1]!, message: coded[2]! })
    : new RepoFailed({ code: "OKRA", message: lines.slice(-5).join("\n") || ran.stdout.trim() || `okra exited ${ran.code}` })
}

const missing = (binary: string, why: string) => new OkraMissing({ message: `okra is not installed (${binary}: ${why}). Install it with \`${INSTALL}\`.` })

/** Whether `version` ("okra v0.14.0") is at least MIN_VERSION; none when it names no version. */
export const recent = (version: string) =>
  Option.map(Option.fromNullishOr(/v?(\d+)\.(\d+)\.(\d+)/.exec(version)), (match) => {
    const parts = match.slice(1, 4).map(Number)
    const at = parts.findIndex((part, i) => part !== MIN_VERSION[i])
    return at === -1 || parts[at]! > MIN_VERSION[at]!
  })

export const layer = (options: Options): Layer.Layer<Okra> =>
  Layer.sync(Okra, () => {
      const env = { ...process.env, ...options.env }
      const spawn = (args: ReadonlyArray<string>) =>
        Effect.tryPromise({
          try: async (): Promise<Ran> => {
            const child = Bun.spawn([options.binary, ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
            const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
            return { code: await child.exited, stdout, stderr }
          },
          catch: (cause) => missing(options.binary, cause instanceof Error ? cause.message : String(cause)),
        })
      let started = false
      const check = (
        spawn(["--version"]).pipe(
          Effect.flatMap((ran) => {
            const version = ran.stdout.trim()
            return Option.match(recent(version), {
              onNone: () => Effect.fail(missing(options.binary, `it answers no version to --version: ${version || ran.stderr.trim()}`)),
              onSome: (ok) =>
                ok
                  ? Effect.void
                  : Effect.fail(new OkraMissing({ message: `${version} is older than okra v${MIN_VERSION.join(".")}, which this tool reads. Update it with \`${INSTALL}\`.` })),
            })
          }),
        )
      )
      // Only a passed check is kept: okra installed meanwhile answers the next call.
      const checked = Effect.suspend(() => (started ? Effect.void : Effect.tap(check, () => Effect.sync(() => void (started = true)))))
      const okra = (args: ReadonlyArray<string>) => Effect.andThen(checked, spawn(["repo", ...args]))
      const answer = (args: ReadonlyArray<string>) => okra(args).pipe(Effect.flatMap((ran) => (ran.code === 0 ? Effect.succeed(ran) : Effect.fail(failureOf(ran)))))
      const decoded = <S extends Schema.Codec<unknown>>(schema: S, args: ReadonlyArray<string>) =>
        answer(args).pipe(
          Effect.flatMap((ran) =>
            Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(ran.stdout.trim()).pipe(
              Effect.mapError((error) => new RepoFailed({ code: "OKRA_JSON", message: `okra repo ${args[0]} answered what this tool cannot read: ${error.message}` })),
            ),
          ),
        )
      return {
        fetch: (spec, force) => decoded(FetchedJson, ["fetch", spec, "-json", ...(force ? ["-force"] : [])]).pipe(Effect.map((fetched): Fetched => ({ ...fetched }))),
        path: (spec) =>
          okra(["path", spec]).pipe(
            Effect.flatMap((ran) => {
              if (ran.code === 0) return Effect.succeed(Option.some(ran.stdout.trim()))
              const failure = failureOf(ran)
              return failure.code === "NOT_CACHED" ? Effect.succeed(Option.none<string>()) : Effect.fail(failure)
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
            ...Option.match(ask.days, { onNone: () => [], onSome: (days) => ["-days", String(days)] }),
            ...Option.match(ask.maxSize, { onNone: () => [], onSome: (size) => ["-max-size", size] }),
            ...(ask.dryRun ? ["-dry-run"] : ["-yes"]),
          ]).pipe(Effect.map((ran) => [ran.stderr.trim(), ran.stdout.trim()].filter((part) => part !== "").join("\n"))),
      }
  })
