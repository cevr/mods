// The repositories a session's units are in. `orchestrate lane` with `source` makes a unit's lane in another
// repository than the session's own; from then on the unit belongs to the repository its lane is a workspace of, read
// at each call from the lane's path as the lane move recorded it (the commitment record's `lane`), never named again by the root.
// Status lists every repository's lanes; verify builds one candidate per repository, on that repository's default
// branch; land lands each repository's units in one land of their own; and the commitment record reads a head landed
// when any of those repositories has it on its default branch. A session whose units are all its own reads one
// repository, as before.
import { Array as Arr, Effect, Match, Option, Predicate, Schema } from "effect"
import type { Run } from "./idle.ts"
import type { Snapshot } from "./record.ts"
import { type LedgerUnavailable, MainLine, RunDocs } from "./service.ts"
import {
  type AcceptedVerdict,
  type CandidateBatch,
  type CandidateBatchUnit,
  candidateBatchName,
  candidateBatchText,
  candidateGoneRefusal,
  candidateRunOf,
  headMatches,
  isOpen,
  type Lane,
  type LandUnit,
  lanesOf,
  movedMainRefusal,
  type UnitRift,
} from "./tools.ts"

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

/** A verify or land refused in words (the plugin's tool error says them). */
export class Refused extends Schema.TaggedError<Refused>()("Refused", { message: Schema.String }) {}

const trimmed = (path: string): string => path.replace(/\/+$/, "")
const samePath = (one: string, other: string): boolean => trimmed(one) === trimmed(other)
const folderOf = (path: string): string => trimmed(path).split("/").slice(0, -1).join("/")

/** Every repository, the session's own first. */
export const listings = (repos: Repositories): ReadonlyArray<Listing> => [repos.home, ...repos.others]

/** Every repository's lanes as one list, the session's own first: what status, verify and land resolve units against. */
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


/** Accepted verdicts for open units and any explicitly asked units, matching each lane's exact current head. */
export const acceptedOf = (runs: ReadonlyArray<Run>, lanes: ReadonlyArray<Lane>, workrift: boolean, asked: ReadonlyArray<LandUnit> = []) =>
  Effect.gen(function* () {
    const runDocs = yield* RunDocs
    const byName = Arr.dedupe([
      ...runs.flatMap((run) => run.units.filter(isOpen).map((unit) => unit.unit)),
      ...asked.flatMap((each) => Option.toArray(Option.liftPredicate(each, Predicate.isString))),
    ])
    const named = asked.flatMap((each) =>
      Arr.filter([each], (rift): rift is UnitRift => !Predicate.isString(rift)).flatMap((rift) => Option.toArray(Option.map(Arr.findFirst(lanes, (lane) => samePath(lane.path, rift.path)), (lane) => ({ unit: rift.unit, head: lane.head })))),
    )
    const candidates = [
      ...named,
      ...byName.flatMap((unit) => {
        if (named.some((each) => each.unit === unit)) return []
        const found = lanesOf(unit, lanes, workrift)
        return Option.toArray(Option.map(Option.filter(Arr.head(found), () => found.length === 1), (lane) => ({ unit, head: lane.head })))
      }),
    ]
    const pairs = yield* Effect.forEach(candidates, ({ unit, head }) => Effect.map(runDocs.verdictAt(unit, head), Option.map((found) => [unit, found] as const)), { concurrency: 4 })
    return new Map<string, AcceptedVerdict>(Arr.getSomes(pairs))
  })

/** What a repository's verify needs of the plugin: its verify workspace in that repository, each unit's brief entry, and the fleet's heads. */
export interface VerifyPorts<E, R> {
  /** The verify workspace `name` in the repository `source` (none: the session's own), made at `at` when it is not there. */
  readonly verifyLane: (source: Option.Option<string>, name: string, at: string) => Effect.Effect<{ readonly lane: Lane; readonly made: boolean }, E, R>
  readonly batchUnit: (unit: string, lane: Lane) => Effect.Effect<CandidateBatchUnit, LedgerUnavailable, R>
  readonly fleetHeads: (head: string) => Effect.Effect<CandidateBatch["heads"], never, R>
}

/** A repository's verify: its batch as opened on the ledger, the run it opened in, and its verify workspace at the candidate. */
export interface Verified {
  readonly batch: CandidateBatch
  readonly run: Option.Option<string>
  readonly lane: Lane
  readonly made: boolean
}

/**
 * One repository's candidate verify: its default branch (origin's, fetched now; or `asked`) merged with each unit's
 * lane head in that repository's `verify-<batch>` workspace, and one batch opened on the ledger naming every unit at
 * its verified head.
 */
export const verifyIn = <E, R>(
  ports: VerifyPorts<E, R>,
  group: Group<{ readonly unit: string; readonly lane: Lane }>,
  checkout: string,
  asked: Option.Option<string>,
  named: Option.Option<string>,
) =>
  Effect.gen(function* () {
    const mainLine = yield* MainLine
    const runDocs = yield* RunDocs
    yield* mainLine.fetch(checkout)
    const tip = yield* mainLine.tip(checkout, asked)
    if (Option.isNone(tip))
      return yield* new Refused({
        message: `orchestrate: verify: ${Option.match(asked, { onNone: () => "no default branch (origin/HEAD, main or master) reads here", onSome: (head) => `${head} is no commit here` })}, so no candidate can be built.`,
      })
    const base = tip.value.head
    const name = Option.getOrElse(named, () => candidateBatchName(group.items, base))
    const { lane, made } = yield* ports.verifyLane(Option.liftPredicate(group.source, () => !group.home), name, base)
    const merged = mainLine
      .mergeCandidate(
        lane.path,
        base,
        group.items.map(({ unit, lane: unitLane }) => ({
          unit,
          path: unitLane.path,
          head: unitLane.head,
          ...Option.match(Option.fromUndefinedOr(unitLane.branch), { onNone: () => ({}), onSome: (branch) => ({ branch }) }),
        })),
      )
      .pipe(
        Effect.catchTag("CandidateMergeConflict", (conflict) =>
          Effect.fail(new Refused({ message: `orchestrate: verify ${name}: merging ${conflict.unit} (${conflict.head.slice(0, 10)}) onto ${base.slice(0, 10)} conflicted: ${conflict.message}` })),
        ),
      )
    const head = yield* Match.value(made || lane.head === base).pipe(
      Match.when(true, () => merged),
      Match.orElse(() => Effect.succeed(lane.head)),
    )
    const unopened = (down: LedgerUnavailable) => new Refused({ message: `orchestrate: verify ${name}: the ledger does not answer, so the batch was not opened: ${down.reason}` })
    const units = yield* Effect.forEach(group.items, ({ unit, lane: unitLane }) => ports.batchUnit(unit, unitLane)).pipe(Effect.mapError(unopened))
    const batch: CandidateBatch = { name, base, head, units, heads: yield* ports.fleetHeads(head) }
    const run = candidateRunOf(units)
    yield* Effect.forEach(
      Option.toArray(run),
      (each) =>
        runDocs.open({
          run: each,
          id: name,
          round: Math.max(1, ...units.map((unit) => unit.round)),
          heads: units.map((unit) => ({ unit: unit.unit, head: unit.head })),
          text: candidateBatchText(batch),
        }),
      { discard: true },
    ).pipe(Effect.mapError(unopened))
    return { batch, run, lane: { ...lane, head }, made } satisfies Verified
  })

/**
 * Before a repository's land, with its origin fetched: each unit's accepted batch must still sit on that repository's
 * default branch (its `Base:`), else the land is refused, naming verify (main moved since the candidate was built; a
 * batch whose candidate main already holds passes). A lane whose candidate is a merge (several units, or main under
 * the lane moved before the verify) then moves forward to that candidate, so the land fast-forwards main to the very
 * commit the verifier accepted; refused, naming verify, when the candidate is gone.
 */
export const toCandidates = (
  checkout: string,
  rifts: ReadonlyArray<{ readonly path: string; readonly unit: string }>,
  lanes: ReadonlyArray<Lane>,
  accepted: ReadonlyMap<string, AcceptedVerdict>,
) =>
  Effect.gen(function* () {
    const mainLine = yield* MainLine
    const checked = rifts.flatMap((rift) =>
      Option.toArray(
        Option.flatMap(Option.fromUndefinedOr(accepted.get(rift.unit)), (verdict) =>
          Option.map(Option.all({ candidate: verdict.candidate, lane: Arr.findFirst(lanes, (lane) => lane.path === rift.path) }), ({ candidate, lane }) => ({
            unit: rift.unit,
            lane,
            candidate,
            batch: verdict.batch,
          })),
        ),
      ),
    )
    if (checked.length === 0) return
    yield* mainLine.fetch(checkout)
    const tip = Option.map(yield* mainLine.tip(checkout, Option.none()), (main) => main.head)
    const onMain = (head: string) => Option.exists(tip, (main) => headMatches(head, main))
    yield* Effect.forEach(
      checked,
      (move) =>
        Effect.gen(function* () {
          if (onMain(move.candidate.head)) return
          if (!onMain(move.candidate.base)) return yield* new Refused({ message: movedMainRefusal(move.unit, move.batch, move.candidate.base, tip) })
          if (headMatches(move.candidate.head, move.lane.head)) return
          const from = Arr.findFirst(lanes, (lane) => lane.path !== move.lane.path && headMatches(move.candidate.head, lane.head))
          const advanced = yield* Option.match(from, { onNone: () => Effect.succeed(false), onSome: (verify) => mainLine.advance(move.lane.path, verify.path, move.candidate.head) })
          if (!advanced) return yield* new Refused({ message: candidateGoneRefusal(move.unit, move.batch, move.candidate.head) })
        }),
      { discard: true },
    )
  })

/**
 * A land across repositories: every repository's lanes are checked against their candidates first (none lands when
 * one is refused), then each repository's units land in one land of their own (`land`), the session's own first.
 */
export const landAcross = <A, E, R>(
  repos: Repositories,
  home: string,
  rifts: ReadonlyArray<{ readonly path: string; readonly unit: string }>,
  accepted: ReadonlyMap<string, AcceptedVerdict>,
  land: (group: Group<{ readonly path: string; readonly unit: string }>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const groups = byRepository(repos, rifts, (rift) => rift.path)
    const lanes = lanesIn(repos)
    yield* Effect.forEach(groups, (group) => toCandidates(checkoutOf(group, home), group.items, lanes, accepted), { discard: true })
    return yield* Effect.forEach(groups, (group) => Effect.map(land(group), (answer) => ({ group, answer })))
  })
