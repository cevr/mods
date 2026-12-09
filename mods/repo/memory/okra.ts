// Okra in memory: okra's cache rules over a map, for the laws and the seam
// test. A fetch adds the spec (or renews a cached one's last use), then drops
// every entry unused for `pruneDays`, as okra's fetch ends with its prune;
// `path` reads and renews nothing; the clock is Effect's.
import { Clock, Effect, Layer, Option } from "effect"
import { type Cached, Okra } from "../service.ts"

const DAY = 86_400_000

export interface World {
  /** okra's age past which a fetch drops an entry. */
  readonly pruneDays: number
  /** The cache's folder: a spec's directory is under it. */
  readonly root: string
  readonly entries: Map<string, Cached>
}

export const world = (pruneDays: number, root = "/cache/repo"): World => ({ pruneDays, root, entries: new Map() })

/** A spec's directory, as okra lays it out: `<root>/<owner>/<repo>` on GitHub, `<root>/<registry>/<name>/<version|default>` elsewhere. */
export const directoryOf = (root: string, spec: string) => {
  const registry = /^(npm|pypi|crates):/.exec(spec)?.[1]
  const bare = registry ? spec.slice(registry.length + 1) : spec
  const at = bare.lastIndexOf("@")
  const [name, version] = at > 0 ? [bare.slice(0, at), bare.slice(at + 1)] : [bare, undefined]
  return registry ? `${root}/${registry}/${name}/${version ?? "default"}` : `${root}/${name.toLowerCase()}`
}

/** Puts `spec` in the cache as last used at `at` (ms). */
export const seed = (w: World, spec: string, at: number) => {
  const stamp = new Date(at).toISOString()
  w.entries.set(spec, { spec, fetchedAt: stamp, lastAccessedAt: stamp, sizeBytes: 1, path: directoryOf(w.root, spec) })
}

export const layer = (w: World): Layer.Layer<Okra> =>
  Layer.succeed(Okra, {
    fetch: (spec, force) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const known = Option.fromNullishOr(force ? undefined : w.entries.get(spec))
        const stamp = new Date(now).toISOString()
        const entry: Cached = Option.match(known, {
          onNone: () => ({ spec, fetchedAt: stamp, lastAccessedAt: stamp, sizeBytes: 1, path: directoryOf(w.root, spec) }),
          onSome: (cached) => ({ ...cached, lastAccessedAt: stamp }),
        })
        w.entries.set(spec, entry)
        for (const [key, cached] of w.entries) if (Date.parse(cached.lastAccessedAt) < now - w.pruneDays * DAY) w.entries.delete(key)
        return { path: entry.path, ref: "memory", size: entry.sizeBytes, fresh: Option.isNone(known) }
      }),
    path: (spec) => Effect.sync(() => Option.map(Option.fromNullishOr(w.entries.get(spec)), (entry) => entry.path)),
    list: Effect.sync(() => {
      const repos = [...w.entries.values()].toSorted((a, b) => Date.parse(b.lastAccessedAt) - Date.parse(a.lastAccessedAt))
      return { repos, total: repos.length, totalSize: repos.reduce((sum, entry) => sum + entry.sizeBytes, 0) }
    }),
    remove: (spec) =>
      Effect.sync(() => {
        const entry = Option.fromNullishOr(w.entries.get(spec))
        w.entries.delete(spec)
        return Option.map(entry, (gone) => gone.path)
      }),
    clean: (ask) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const chosen = [...w.entries.values()].filter(
          (entry) =>
            Option.match(ask.days, { onNone: () => true, onSome: (days) => Date.parse(entry.lastAccessedAt) < now - days * DAY }) &&
            Option.match(ask.maxSize, { onNone: () => true, onSome: (size) => entry.sizeBytes > Number.parseFloat(size) }),
        )
        if (!ask.dryRun) for (const entry of chosen) w.entries.delete(entry.spec)
        return `${ask.dryRun ? "Would remove" : "Removed"} ${chosen.length} repositories.`
      }),
  })
