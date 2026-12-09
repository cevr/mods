// The contract the repo tool needs from outside: okra's one source cache
// (`okra repo`), which owns every fetch, update, path and prune. The mod reads
// its answers and reimplements none of it. `laws.ts` states what every
// implementation owes.
import { Context, type Effect, type Option, Schema } from "effect"

/** A fetch's answer, as okra's `fetch -json` gives it: the directory, its git ref (none for a registry tarball), its bytes, and whether this call put it there. */
export interface Fetched {
  readonly path: string
  readonly ref: string | null
  readonly size: number
  readonly fresh: boolean
}

/** One cached entry, as okra's `list -json` gives it. `spec` is its spec in okra's text (`owner/repo`, `npm:pkg@1.0.0`). */
export interface Cached {
  readonly spec: string
  readonly fetchedAt: string
  readonly lastAccessedAt: string
  readonly sizeBytes: number
  readonly path: string
}

/** The cache's entries, most recently used first, with their count and bytes. */
export interface Listing {
  readonly repos: ReadonlyArray<Cached>
  readonly total: number
  readonly totalSize: number
}

/** A clean's selection: entries unused for `days`, or larger than `maxSize` (`100M`, `1G`); `dryRun` names them and removes nothing. */
export interface CleanAsk {
  readonly days: Option.Option<number>
  readonly maxSize: Option.Option<string>
  readonly dryRun: boolean
}

/** A command okra refused or failed, with its code (`SPEC_PARSE`, `REGISTRY`, `MISSING_FLAGS`) and its words. */
export class RepoFailed extends Schema.TaggedError<RepoFailed>()("RepoFailed", {
  code: Schema.String,
  message: Schema.String,
}) {}

/** okra is not installed, or is older than the mod reads; `message` names the fix. */
export class OkraMissing extends Schema.TaggedError<OkraMissing>()("OkraMissing", {
  message: Schema.String,
}) {}

export type OkraFailure = RepoFailed | OkraMissing

/**
 * okra's source cache. `fetch` caches a spec, or updates a cached unpinned
 * git entry, renews its last use and prunes what is unused past okra's age;
 * `path` answers a cached spec's directory and never reaches the network;
 * `remove` answers the directory it removed, none when the spec was not
 * cached; `clean` answers okra's words.
 */
export class Okra extends Context.Service<
  Okra,
  {
    readonly fetch: (spec: string, force: boolean) => Effect.Effect<Fetched, OkraFailure>
    readonly path: (spec: string) => Effect.Effect<Option.Option<string>, OkraFailure>
    readonly list: Effect.Effect<Listing, OkraFailure>
    readonly remove: (spec: string) => Effect.Effect<Option.Option<string>, OkraFailure>
    readonly clean: (ask: CleanAsk) => Effect.Effect<string, OkraFailure>
  }
>()("dotfiles-opencode/repo/Okra") {}

/** okra's spec text for an entry's JSON spec: `owner/repo[@ref]` on GitHub, `<registry>:<name>[@version]` elsewhere. */
export const specText = (spec: { readonly registry: string; readonly name: string; readonly version?: string | null | undefined }) =>
  `${spec.registry === "github" ? "" : `${spec.registry}:`}${spec.name}${spec.version ? `@${spec.version}` : ""}`
