// The repo tool's handler: each action is one call of okra's cache (Okra),
// answered in words for the agent and as data in the metadata. It runs no
// clean of its own: okra prunes at each fetch, and a clean runs only when the
// agent asks for one.
import { Effect, Match, Option, Schema } from "effect"
import { Okra, type OkraFailure } from "./service.ts"
import type { RepoInput } from "./tool.ts"

/** An action that needs a spec was given none. */
export class SpecMissing extends Schema.TaggedError<SpecMissing>()("SpecMissing", { action: Schema.String }) {}

/** A spec okra would place outside its cache (a "." or ".." segment, a root or a backslash) or read as a flag. */
export class SpecRefused extends Schema.TaggedError<SpecRefused>()("SpecRefused", { spec: Schema.String }) {}

/** A clean that names neither days nor maxSize. */
export class CleanUnbounded extends Schema.TaggedError<CleanUnbounded>()("CleanUnbounded", {}) {}

export type Failure = OkraFailure | SpecMissing | SpecRefused | CleanUnbounded

/** The words the agent reads, and the same answer as data. */
export interface Answer {
  readonly text: string
  readonly metadata: object
}

const READ_ONLY = "A shared read-only cache: read it, never edit or build inside it (copy it out first)."

const MB = 1048576
const KB = 1024

/** Bytes as okra writes them: B, KB or MB. */
export const bytes = (size: number) => {
  if (size >= MB) return `${(size / MB).toFixed(1)} MB`
  if (size >= KB) return `${(size / KB).toFixed(1)} KB`
  return `${size} B`
}

const specOf = (input: RepoInput) =>
  Option.fromNullishOr(input.spec).pipe(
    Option.map((spec) => spec.trim()),
    Option.filter((spec) => spec !== ""),
    Option.match({
      onNone: () => Effect.fail(new SpecMissing({ action: input.action })),
      onSome: (spec) => Effect.filterOrFail(Effect.succeed(spec), safe, () => new SpecRefused({ spec })),
    }),
  )

/** Whether okra keeps `spec` inside its cache: okra joins a spec's name and version to the cache's path as given. */
export const safe = (spec: string) =>
  !/^[-/]/.test(spec) && !spec.includes("\\") && spec.split(/[/:@]/).every((segment) => segment !== "." && segment !== "..")

const notCached = (spec: string) => `Not cached: ${spec}. Fetch it with { action: "fetch", spec: "${spec}" }.`

const fetchAnswer = (input: RepoInput) =>
  Effect.gen(function* () {
    const spec = yield* specOf(input)
    const fetched = yield* (yield* Okra).fetch(spec, input.force === true)
    const how = Match.value(fetched.fresh).pipe(
      Match.when(true, () => "fetched"),
      Match.orElse(() => "cached, updated if unpinned"),
    )
    const ref = Option.getOrElse(fetched.ref, () => "none")
    return {
      text: [fetched.path, `${spec}: ${how}; ref ${ref}; ${bytes(fetched.size)}.`, READ_ONLY].join("\n"),
      metadata: { path: fetched.path, ref, size: fetched.size, fresh: fetched.fresh },
    } satisfies Answer
  })

const pathAnswer = (input: RepoInput) =>
  Effect.gen(function* () {
    const spec = yield* specOf(input)
    return Option.match(yield* (yield* Okra).path(spec), {
      onNone: (): Answer => ({ text: notCached(spec), metadata: { cached: false } }),
      onSome: (path): Answer => ({ text: `${path}\n${READ_ONLY}`, metadata: { cached: true, path } }),
    })
  })

const listAnswer = Effect.gen(function* () {
  const listing = yield* (yield* Okra).list
  const lines = listing.repos.map((entry) => `${entry.spec}  ${bytes(entry.sizeBytes)}  last used ${entry.lastAccessedAt}  ${entry.path}`)
  return { text: [`${listing.total} cached, ${bytes(listing.totalSize)}.`, ...lines].join("\n"), metadata: listing } satisfies Answer
})

const removeAnswer = (input: RepoInput) =>
  Effect.gen(function* () {
    const spec = yield* specOf(input)
    return Option.match(yield* (yield* Okra).remove(spec), {
      onNone: (): Answer => ({ text: `Not cached: ${spec}; nothing removed.`, metadata: { removed: false } }),
      onSome: (path): Answer => ({ text: `Removed ${spec} (${path}).`, metadata: { removed: true, path } }),
    })
  })

const cleanAnswer = (input: RepoInput) =>
  Effect.gen(function* () {
    const days = Option.fromNullishOr(input.days)
    const maxSize = Option.fromNullishOr(input.maxSize)
    if (Option.isNone(days) && Option.isNone(maxSize)) return yield* new CleanUnbounded()
    const dryRun = input.dryRun === true
    return { text: yield* (yield* Okra).clean({ days, maxSize, dryRun }), metadata: { dryRun } } satisfies Answer
  })

/** The tool's answer to one call. */
export const run = (input: RepoInput): Effect.Effect<Answer, Failure, Okra> =>
  Match.value(input.action).pipe(
    Match.when("fetch", () => fetchAnswer(input)),
    Match.when("path", () => pathAnswer(input)),
    Match.when("list", () => listAnswer),
    Match.when("remove", () => removeAnswer(input)),
    Match.when("clean", () => cleanAnswer(input)),
    Match.exhaustive,
  )

/** A failure in the words the agent reads. */
export const explain = (failure: Failure) =>
  Match.valueTags(failure, {
    OkraMissing: (missing) => missing.message,
    RepoFailed: (failed) => `[${failed.code}] ${failed.message}`,
    SpecRefused: (refused) => `${refused.spec} is not a spec okra keeps inside its cache: no ".", ".." or empty root segment, no backslash, no leading "-".`,
    SpecMissing: (missing) => `${missing.action} needs a spec: owner/repo[@ref], npm:pkg[@version], pypi:pkg or crates:crate.`,
    CleanUnbounded: () => "clean needs days or maxSize (a whole wipe is okra repo clean -all, run by hand).",
  })
