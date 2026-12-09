// The repo tool's handler: each action is one call of okra's cache (Okra),
// answered in words for the agent and as data in the metadata. It runs no
// clean of its own: okra prunes at each fetch, and a clean runs only when the
// agent asks for one.
import { Effect, Option } from "effect"
import { Okra, type OkraFailure } from "./service.ts"
import type { RepoInput } from "./tool.ts"

/** An action that needs a spec was given none. */
export interface SpecMissing {
  readonly _tag: "SpecMissing"
  readonly action: string
}

/** A clean that names neither days nor maxSize. */
export interface CleanUnbounded {
  readonly _tag: "CleanUnbounded"
}

export type Failure = OkraFailure | SpecMissing | CleanUnbounded

export interface Answer {
  readonly text: string
  readonly metadata: Record<string, unknown>
}

const READ_ONLY = "A shared read-only cache: read it, never edit or build inside it (copy it out first)."

const bytes = (size: number) =>
  size >= 1048576 ? `${(size / 1048576).toFixed(1)} MB` : size >= 1024 ? `${(size / 1024).toFixed(1)} KB` : `${size} B`

const specOf = (input: RepoInput) =>
  Option.match(Option.fromNullishOr(input.spec?.trim() || undefined), {
    onNone: () => Effect.fail<Failure>({ _tag: "SpecMissing", action: input.action }),
    onSome: Effect.succeed,
  })

const notCached = (spec: string) => `Not cached: ${spec}. Fetch it with { action: "fetch", spec: ${JSON.stringify(spec)} }.`

/** The tool's answer to one call. */
export const run = (input: RepoInput): Effect.Effect<Answer, Failure, Okra> =>
  Effect.gen(function* () {
    const okra = yield* Okra
    switch (input.action) {
      case "fetch": {
        const spec = yield* specOf(input)
        const fetched = yield* okra.fetch(spec, input.force === true)
        const how = fetched.fresh ? "fetched" : "cached, updated if unpinned"
        return {
          text: [fetched.path, `${spec}: ${how}; ref ${fetched.ref ?? "none"}; ${bytes(fetched.size)}.`, READ_ONLY].join("\n"),
          metadata: { ...fetched },
        }
      }
      case "path": {
        const spec = yield* specOf(input)
        return Option.match(yield* okra.path(spec), {
          onNone: () => ({ text: notCached(spec), metadata: { path: null } }),
          onSome: (path) => ({ text: `${path}\n${READ_ONLY}`, metadata: { path } }),
        })
      }
      case "list": {
        const listing = yield* okra.list
        const lines = listing.repos.map((entry) => `${entry.spec}  ${bytes(entry.sizeBytes)}  last used ${entry.lastAccessedAt}  ${entry.path}`)
        return {
          text: [`${listing.total} cached, ${bytes(listing.totalSize)}.`, ...lines].join("\n"),
          metadata: { ...listing },
        }
      }
      case "remove": {
        const spec = yield* specOf(input)
        return Option.match(yield* okra.remove(spec), {
          onNone: () => ({ text: `Not cached: ${spec}; nothing removed.`, metadata: { path: null } }),
          onSome: (path) => ({ text: `Removed ${spec} (${path}).`, metadata: { path } }),
        })
      }
      case "clean": {
        const days = Option.fromNullishOr(input.days)
        const maxSize = Option.fromNullishOr(input.maxSize)
        if (Option.isNone(days) && Option.isNone(maxSize)) return yield* Effect.fail<Failure>({ _tag: "CleanUnbounded" })
        const words = yield* okra.clean({ days, maxSize, dryRun: input.dryRun === true })
        return { text: words, metadata: { dryRun: input.dryRun === true } }
      }
    }
  })

/** A failure in the words the agent reads. */
export const explain = (failure: Failure) => {
  switch (failure._tag) {
    case "OkraMissing":
      return failure.message
    case "RepoFailed":
      return `[${failure.code}] ${failure.message}`
    case "SpecMissing":
      return `${failure.action} needs a spec: owner/repo[@ref], npm:pkg[@version], pypi:pkg or crates:crate.`
    case "CleanUnbounded":
      return "clean needs days or maxSize (a whole wipe is okra repo clean -all, run by hand)."
  }
}
