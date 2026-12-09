// What every implementation of Okra owes, as one shared suite: each
// implementation's test beside it runs it over a fresh cache per case, made in
// the case's scope. The memory store and the real okra binary (its cache in a
// scratch HOME, its GitHub remotes rewritten to local fixtures) both keep it.
// Each law names the mutant it kills.
import { describe } from "bun:test"
import { Clock, Effect, Layer, Option, type Scope } from "effect"
import { expect, it } from "effect-bun-test"
import { run } from "./model.ts"
import { type CleanAsk, Okra } from "./service.ts"

const DAY = 86_400_000

/** A fresh, empty cache and what the laws need around it. */
export interface RepoBench {
  readonly layer: Layer.Layer<Okra>
  /** Two GitHub specs (lower case) a fetch can cache, neither cached yet. */
  readonly specs: readonly [string, string]
  /** okra's age past which a fetch drops an unused entry; the laws read it from here alone. */
  readonly pruneDays: number
  /** Whether a directory exists. */
  readonly exists: (path: string) => Effect.Effect<boolean>
  /** Puts a GitHub spec (lower case) in the cache, last used at `at` (ms), as an earlier fetch would have; only before the case's first fetch. */
  readonly seed: (spec: string, at: number) => Effect.Effect<void>
}

const specsOf = (listing: { readonly repos: ReadonlyArray<{ readonly spec: string }> }) => listing.repos.map((entry) => entry.spec).toSorted()

export const okraLaws = (name: string, fresh: Effect.Effect<RepoBench, never, Scope.Scope>) => {
  const law = (body: (bench: RepoBench) => Effect.Effect<void, unknown, Okra>) => () =>
    Effect.flatMap(fresh, (bench) => Effect.provide(body(bench), bench.layer))

  describe(`${name} keeps the Okra laws`, () => {
    // FetchThenPath. Mutant: path or a second fetch answering another directory than the first fetch (a layout of its own, a refetch elsewhere).
    it.scopedLive(
      "FetchThenPath: a fetched directory exists, path answers it, and a second fetch answers it again, not fresh",
      law(({ specs: [spec], exists }) =>
        Effect.gen(function* () {
          const okra = yield* Okra
          const first = yield* okra.fetch(spec, false)
          expect(first.fresh).toBe(true)
          expect(yield* exists(first.path)).toBe(true)
          expect(yield* okra.path(spec)).toEqual(Option.some(first.path))
          const second = yield* okra.fetch(spec, false)
          expect([second.path, second.fresh]).toEqual([first.path, false])
        }),
      ),
    )

    // PathNeverFetches. Mutant: path fetching a spec it does not find.
    it.scopedLive(
      "PathNeverFetches: path of an uncached spec is a miss and leaves the list as it was",
      law(({ specs: [spec, other] }) =>
        Effect.gen(function* () {
          const okra = yield* Okra
          yield* okra.fetch(spec, false)
          const before = specsOf(yield* okra.list)
          expect(yield* okra.path(other)).toEqual(Option.none())
          expect(specsOf(yield* okra.list)).toEqual(before)
        }),
      ),
    )

    // RemoveThenMiss. Mutant: remove deleting the directory but keeping the entry (or the reverse).
    it.scopedLive(
      "RemoveThenMiss: after remove, path is a miss, the list lacks the spec, and its directory is gone",
      law(({ specs: [spec, other], exists }) =>
        Effect.gen(function* () {
          const okra = yield* Okra
          const fetched = yield* okra.fetch(spec, false)
          yield* okra.fetch(other, false)
          expect(yield* okra.remove(spec)).toEqual(Option.some(fetched.path))
          expect(yield* okra.path(spec)).toEqual(Option.none())
          expect(specsOf(yield* okra.list)).toEqual([other])
          expect(yield* okra.remove(spec)).toEqual(Option.none())
          expect(yield* exists(fetched.path)).toBe(false)
        }),
      ),
    )

    // PruneFollowsFetch. Mutants: a fetch that prunes nothing, one that prunes the recently used too, and a tool call that runs a clean of its own.
    it.scopedLive(
      "PruneFollowsFetch: after a tool fetch at T, no entry last used before T - pruneDays is left, every one used since is, and no tool call cleans",
      law(({ specs: [spec], pruneDays, seed }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          yield* seed("seed/stale", now - (pruneDays + 1) * DAY)
          yield* seed("seed/recent", now - (pruneDays - 1) * DAY)
          const cleans: Array<CleanAsk> = []
          const counted = Layer.effect(
            Okra,
            Effect.gen(function* () {
              const okra = yield* Okra
              return Okra.of({ ...okra, clean: (ask) => Effect.suspend(() => okra.clean(ask)).pipe(Effect.tap(() => Effect.sync(() => cleans.push(ask)))) })
            }),
          )
          const tool = (input: Parameters<typeof run>[0]) => Effect.provide(run(input), counted)
          yield* tool({ action: "list" })
          yield* tool({ action: "path", spec })
          yield* tool({ action: "fetch", spec })
          expect(specsOf(yield* (yield* Okra).list)).toEqual(["seed/recent", spec].toSorted())
          yield* tool({ action: "path", spec })
          yield* tool({ action: "fetch", spec })
          expect(cleans).toEqual([])
        }),
      ),
    )
  })
}
