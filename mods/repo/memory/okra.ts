// Okra in memory: okra's cache rules over a map, for the laws and the seam
// test. A fetch adds the spec (or renews a cached one's last use), then drops
// every entry unused for `pruneDays`, as okra's fetch ends with its prune;
// `path` reads and renews nothing; the clock is Effect's.
import { Clock, DateTime, Effect, Layer, Match, Option } from "effect"
import { type Cached, Okra } from "../service.ts"

const DAY = 86_400_000

/** One entry and its last use in ms. */
interface Held {
  readonly cached: Cached
  readonly at: number
}

export interface World {
  /** okra's age past which a fetch drops an entry. */
  readonly pruneDays: number
  /** The cache's folder: a spec's directory is under it. */
  readonly root: string
  readonly entries: Map<string, Held>
}

export const world = (pruneDays: number, root = "/cache/repo"): World => ({ pruneDays, root, entries: new Map() })

const REGISTRY = /^(npm|pypi|crates):(.+)$/

/** A spec's directory, as okra lays it out: `<root>/<owner>/<repo>` on GitHub, `<root>/<registry>/<name>/<version|default>` elsewhere. */
export const directoryOf = (root: string, spec: string) =>
  Option.match(Option.fromNullishOr(REGISTRY.exec(spec)), {
    onNone: () => `${root}/${spec.toLowerCase()}`,
    onSome: ([, registry, bare]) => {
      const at = `${bare}`.lastIndexOf("@")
      if (at <= 0) return `${root}/${registry}/${bare}/default`
      return `${root}/${registry}/${`${bare}`.slice(0, at)}/${`${bare}`.slice(at + 1)}`
    },
  })

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at))

/** Puts `spec` in the cache as last used at `at` (ms). */
export const seed = (w: World, spec: string, at: number) => {
  w.entries.set(spec, { at, cached: { spec, fetchedAt: iso(at), lastAccessedAt: iso(at), sizeBytes: 1, path: directoryOf(w.root, spec) } })
}

const prune = (w: World, now: number) => {
  for (const [key, held] of w.entries) if (held.at < now - w.pruneDays * DAY) w.entries.delete(key)
}

export const layer = (w: World): Layer.Layer<Okra> =>
  Layer.succeed(
    Okra,
    Okra.of({
      fetch: (spec, force) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const known = Option.filter(Option.fromNullishOr(w.entries.get(spec)), () => !force)
          const cached = Option.match(known, {
            onNone: (): Cached => ({ spec, fetchedAt: iso(now), lastAccessedAt: iso(now), sizeBytes: 1, path: directoryOf(w.root, spec) }),
            onSome: (held): Cached => ({ ...held.cached, lastAccessedAt: iso(now) }),
          })
          w.entries.set(spec, { at: now, cached })
          prune(w, now)
          return { path: cached.path, ref: Option.some("memory"), size: cached.sizeBytes, fresh: Option.isNone(known) }
        }),
      path: (spec) => Effect.sync(() => Option.map(Option.fromNullishOr(w.entries.get(spec)), (held) => held.cached.path)),
      list: Effect.sync(() => {
        const repos = [...w.entries.values()].toSorted((a, b) => b.at - a.at).map((held) => held.cached)
        return { repos, total: repos.length, totalSize: repos.reduce((sum, entry) => sum + entry.sizeBytes, 0) }
      }),
      remove: (spec) =>
        Effect.sync(() => {
          const held = Option.fromNullishOr(w.entries.get(spec))
          w.entries.delete(spec)
          return Option.map(held, (gone) => gone.cached.path)
        }),
      clean: (ask) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const chosen = [...w.entries.values()].filter(
            (held) =>
              Option.match(ask.days, { onNone: () => true, onSome: (days) => held.at < now - days * DAY }) &&
              Option.match(ask.maxSize, { onNone: () => true, onSome: (size) => held.cached.sizeBytes > Number.parseFloat(size) }),
          )
          if (!ask.dryRun) for (const held of chosen) w.entries.delete(held.cached.spec)
          const verb = Match.value(ask.dryRun).pipe(
            Match.when(true, () => "Would remove"),
            Match.orElse(() => "Removed"),
          )
          return `${verb} ${chosen.length} repositories.`
        }),
    }),
  )
