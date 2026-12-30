// The repositories a session's units are in. `orchestrate lane` with `source` makes a unit's lane in another
// repository than the session's own; from then on the unit belongs to the repository its lane is a workspace of, read
// at each call from the lane's path as the lane move recorded it (the commitment record's `lane`), never named again by the root.
// Status lists every repository's lanes; a batch's run merges and pushes each repository's units on their own, on that
// repository's default branch; and the commitment record reads a head landed when any of those repositories has it on
// its default branch. A session whose units are all its own reads one repository, as before.
import { Array as Arr, Effect, Option, Schema } from "effect"
import type { Run } from "./idle.ts"
import type { Snapshot } from "./record.ts"
import { RunDocs } from "./service.ts"
import { type AcceptedVerdict, isOpen, type Lane, lanesOf } from "./tools.ts"

/** One repository's lanes, as the rift plugin lists them: its base, its Rifts, and whether they are workrift's. */
export interface Listing {
  readonly source: string
  readonly rifts: ReadonlyArray<Lane>
  readonly workrift: boolean
}

/** The session's own repository, and each other repository a unit's lane is in. */
export interface Repositories {
  readonly home: Listing
  readonly others: ReadonlyArray<Listing>
}

/** A land refused in words (the plugin's tool error says them). */
export class Refused extends Schema.TaggedError<Refused>()("Refused", { message: Schema.String }) {}

const trimmed = (path: string): string => path.replace(/\/+$/, "")
const samePath = (one: string, other: string): boolean => trimmed(one) === trimmed(other)
const folderOf = (path: string): string => trimmed(path).split("/").slice(0, -1).join("/")

/** Every repository, the session's own first. */
export const listings = (repos: Repositories): ReadonlyArray<Listing> => [repos.home, ...repos.others]

/** Every repository's lanes as one list, the session's own first: what status and land resolve units against. */
export const lanesIn = (repos: Repositories): ReadonlyArray<Lane> => listings(repos).flatMap((listing) => listing.rifts)

/**
 * The lane paths the commitment record keeps for units (each lane move's `lane` command records its workspace): every
 * unit's (`landed` true: a landed unit's head is looked for in its repository), else only the open ones'.
 */
export const lanePathsOf = (snapshot: Snapshot, landed: boolean): ReadonlyArray<string> =>
  Arr.dedupe([...snapshot.commitments.values()].filter((row) => landed || row.state === "open").flatMap((row) => Option.toArray(row.lanePath)))

/**
 * The session's repository (`list(none)`), and the repository of each lane path in `lanes` that is not one of its
 * Rifts (`list(some(path))`: the rift plugin lists the base that path is a workspace of). Lanes in one folder are of one
 * base (work places a base's workspaces together), so one listing answers each folder. A path no base answers for is
 * left out; the session's own listing failing fails the whole.
 */
export const lanesAcross = <E, R>(list: (source: Option.Option<string>) => Effect.Effect<Listing, E, R>, lanes: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const home = yield* list(Option.none())
    const others: Array<Listing> = []
    const held = (path: string) => [home, ...others].some((listing) => samePath(listing.source, path) || listing.rifts.some((rift) => samePath(rift.path, path)))
    const answered = new Set<string>(home.rifts.map((rift) => folderOf(rift.path)))
    for (const path of lanes) {
      if (held(path) || answered.has(folderOf(path))) continue
      answered.add(folderOf(path))
      const listed = yield* Effect.option(list(Option.some(path)))
      if (Option.isNone(listed) || [home, ...others].some((listing) => samePath(listing.source, listed.value.source))) continue
      others.push(listed.value)
      for (const rift of listed.value.rifts) answered.add(folderOf(rift.path))
    }
    return { home, others } satisfies Repositories
  })

/** Items of one repository: its base, whether it is the session's own, and the items in their given order. */
export interface Group<A> {
  readonly source: string
  readonly home: boolean
  readonly items: ReadonlyArray<A>
}

/** The repository whose Rifts hold a lane's path: none when no listing holds it. */
export const repositoryOf = (repos: Repositories, path: string): Option.Option<Listing> =>
  Arr.findFirst(listings(repos), (listing) => listing.rifts.some((rift) => samePath(rift.path, path)))

/** `items` by the repository each one's lane is in, the session's own first; an item no listing holds is the session's. */
export const byRepository = <A>(repos: Repositories, items: ReadonlyArray<A>, pathOf: (item: A) => string): ReadonlyArray<Group<A>> =>
  listings(repos).flatMap((listing, index) => {
    const own = items.filter((item) =>
      Option.match(repositoryOf(repos, pathOf(item)), { onNone: () => index === 0, onSome: (found) => samePath(found.source, listing.source) }),
    )
    return Arr.match(own, { onEmpty: () => [], onNonEmpty: (each) => [{ source: listing.source, home: index === 0, items: each }] })
  })

/** Where a repository's default branch is read: the session's own checkout for its own repository, else the base. */
export const checkoutOf = (group: { readonly source: string; readonly home: boolean }, home: string): string =>
  Option.getOrElse(Option.liftPredicate(home, () => group.home), () => group.source)

/** Every repository's checkout, the session's own first: where a unit's head is looked for on the default branch. */
export const checkoutsOf = (repos: Repositories, home: string): ReadonlyArray<string> => [home, ...repos.others.map((listing) => listing.source)]

/** The accepted verdict of each open unit whose one lane still stands at the head it was given at. */
export const acceptedOf = (runs: ReadonlyArray<Run>, lanes: ReadonlyArray<Lane>, workrift: boolean) =>
  Effect.gen(function* () {
    const runDocs = yield* RunDocs
    const candidates = Arr.dedupe(runs.flatMap((run) => run.units.filter(isOpen).map((unit) => unit.unit))).flatMap((unit) => {
      const found = lanesOf(unit, lanes, workrift)
      return Option.toArray(Option.map(Option.filter(Arr.head(found), () => found.length === 1), (lane) => ({ unit, head: lane.head })))
    })
    const pairs = yield* Effect.forEach(candidates, ({ unit, head }) => Effect.map(runDocs.verdictAt(unit, head), Option.map((found) => [unit, found] as const)), { concurrency: 4 })
    return new Map<string, AcceptedVerdict>(Arr.getSomes(pairs))
  })
