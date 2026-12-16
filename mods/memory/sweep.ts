// Retention's pass and its dry run, through the contracts (service.ts): the rule (retention.ts) decides, the host
// removes. A pass runs only in the copy of the plugin that holds the host's lease, so one pass a minute runs per
// host, whatever the servers and locations; while the host is busy a pass still removes at most one tree and at most
// one such pass a minute runs; it removes at most `trees` trees,
// each awaited in turn, each read again just before its remove; it records each tree before removing it, so a pass a
// restart cut short leaves sessions the next pass finds (a lost parent makes its child a root) and marks gone; and an
// error on one tree is counted, never stops the pass.
import { Boolean as Bool, Clock, Effect, Option } from "effect"
import { BUSY_PASS_EVERY_MS, cutoffOf, decided, type Guard, type Keep, keepOf, keptCounts, ownGuards, type Preview, previewOf, type SessionFact, staleTrees, Summary, type Tree } from "./retention.ts"
import { type Cursor, RetentionHost, RetentionLedger } from "./service.ts"

/** The named settings a pass runs on (cmd/memory/server.ts options). */
export interface Settings {
  readonly on: boolean
  readonly days: number
  /** Trees removed per pass at most. */
  readonly trees: number
  /** While this many sessions run a turn a pass removes at most one tree, once a minute. */
  readonly busy: number
  /** How long a pass's lease lasts: past it another copy may take over. */
  readonly leaseMs: number
}

/** How many stale trees a pass looks at for each one it may remove: protected ones do not hold the rest up for long. */
export const LOOKS_PER_TREE = 4

type Outcome = "removed" | "failed" | Keep

/** A tree read again as the host has it now: still the same sessions, all quiet, none protected of itself. */
const stillQuiet = (tree: Tree, now: ReadonlyArray<SessionFact>, cutoff: number): boolean =>
  now.length > 0 &&
  now.every((session) => tree.ids.includes(session.id) && session.activity < cutoff && ownGuards(session).length === 0)

/** `guards` with "noted" added to each of `ids` a kept memory note was drawn from. */
const withNoted = (guards: ReadonlyMap<string, ReadonlyArray<Guard>>, ids: ReadonlyArray<string>, noted: ReadonlySet<string>): ReadonlyMap<string, ReadonlyArray<Guard>> =>
  new Map([
    ...guards,
    ...ids.flatMap((id) => Option.toArray(Option.map(Option.liftPredicate(id, (each) => noted.has(each)), (each): readonly [string, ReadonlyArray<Guard>] => [each, [...(guards.get(each) ?? []), "noted"]]))),
  ])

/** A tree whose remove failed, as its outcome. */
const FAILED: Outcome = "failed"

/** A tree kept, as its outcome. */
const keptFor = (keep: Keep): Outcome => keep

/** One tree: its markers, read again, recorded, removed by the host, and its sessions that went marked gone. */
const removeTree = Effect.fn("Retention.removeTree")(function* (tree: Tree, byID: ReadonlyMap<string, SessionFact>, settings: Settings, now: number) {
  const host = yield* RetentionHost
  const ledger = yield* RetentionLedger
  const kept = keepOf(tree, byID, withNoted(yield* host.guards(tree), tree.ids, yield* ledger.noted))
  if (Option.isSome(kept)) return keptFor(kept.value)
  // Read again just before the remove: a session used or added since the list keeps its tree.
  if (!stillQuiet(tree, yield* host.tree(tree.root), cutoffOf(now, settings.days))) return keptFor("protected")
  yield* ledger.intend(tree, now)
  // A stop ends a pass between trees, never inside a remove: the host's remove is awaited whole.
  yield* Effect.uninterruptible(host.remove(tree.root))
  const left = yield* Effect.forEach(tree.ids, (id) => Effect.map(host.session(id), (found) => ({ id, found })))
  yield* ledger.gone(left.filter((each) => Option.isNone(each.found)).map((each) => each.id), now)
  return Bool.match(left.some((each) => Option.isSome(each.found)), { onTrue: (): Outcome => "failed", onFalse: (): Outcome => "removed" })
})

/** Marks gone the sessions of trees an earlier pass set out to remove that the host no longer has. */
const settle = Effect.fn("Retention.settle")(function* (now: number) {
  const host = yield* RetentionHost
  const ledger = yield* RetentionLedger
  const ids = (yield* ledger.unfinished).flatMap((tree) => tree.ids)
  const found = yield* Effect.forEach(ids, (id) => Effect.map(host.session(id), (session) => ({ id, session })), { concurrency: 4 })
  yield* ledger.gone(found.filter((each) => Option.isNone(each.session)).map((each) => each.id), now)
})

/** The stale trees in their order, from the first after `cursor` round to the oldest again. */
export const fromCursor = (stale: ReadonlyArray<Tree>, cursor: Option.Option<Cursor>): ReadonlyArray<Tree> =>
  Option.match(cursor, {
    onNone: () => stale,
    onSome: (at) => {
      const next = stale.findIndex((tree) => tree.newest > at.newest || (tree.newest === at.newest && tree.root > at.root))
      return Bool.match(next <= 0, { onTrue: () => stale, onFalse: () => [...stale.slice(next), ...stale.slice(0, next)] })
    },
  })

/** One pass as the copy `holder`: none when another copy holds the lease, else what it did. */
export const pass = Effect.fn("Retention.pass")(function* (settings: Settings, holder: string) {
  const ledger = yield* RetentionLedger
  const host = yield* RetentionHost
  const now = yield* Clock.currentTimeMillis
  if (!(yield* ledger.claim(holder, now, settings.leaseMs))) return Option.none<Summary>()
  const sessions = yield* host.sessions
  const running = sessions.filter((session) => session.running).length
  const busy = running >= settings.busy
  if (busy) {
    // At most one pass that runs while busy a minute: the stamp is written before the work, so a pass cut short or
    // another copy asking again inside the minute still cannot remove a second tree.
    const lastBusy = yield* ledger.busyAt
    if (Option.match(lastBusy, { onNone: () => false, onSome: (at) => now - at < BUSY_PASS_EVERY_MS })) return Option.some(Summary.Busy({ busy: running }))
    yield* ledger.markBusy(now)
  }
  yield* settle(now)
  const stale = staleTrees(sessions, now, settings.days)
  const byID = new Map(sessions.map((session) => [session.id, session]))
  const counts = { removedTrees: 0, removedSessions: 0, failed: 0, looked: 0 }
  const keeps: Array<Keep> = []
  // The pass goes on from where the last one stopped, so kept trees never hold the younger ones up: every stale tree
  // is looked at within a few passes, and a kept one again once the walk comes round to it.
  const order = fromCursor(stale, yield* ledger.cursor)
  const most = Bool.match(busy, { onTrue: () => Math.min(1, settings.trees), onFalse: () => settings.trees })
  let last = Option.none<Tree>()
  for (const tree of order) {
    if (counts.removedTrees >= most || counts.looked >= settings.trees * LOOKS_PER_TREE) break
    counts.looked += 1
    last = Option.some(tree)
    const outcome: Outcome = yield* removeTree(tree, byID, settings, now).pipe(
      Effect.catchCause((cause) => Effect.as(Effect.logWarning("memory retention: a tree could not be removed", { cause }), FAILED)),
    )
    if (outcome === "removed") {
      counts.removedTrees += 1
      counts.removedSessions += tree.ids.length
    }
    if (outcome === "failed") counts.failed += 1
    else if (outcome !== "removed") keeps.push(outcome)
  }
  yield* ledger.advance(Option.flatMap(last, (tree) => Option.liftPredicate({ newest: tree.newest, root: tree.root }, () => counts.looked < order.length)))
  return Option.some(
    Summary.Done({
      removedTrees: counts.removedTrees,
      removedSessions: counts.removedSessions,
      kept: keptCounts(keeps),
      failed: counts.failed,
      waiting: stale.length - counts.looked,
    }),
  )
})

/** The dry run: what a pass with no limit would remove now, every stale tree's markers read. */
export const preview = Effect.fn("Retention.preview")(function* (settings: Settings) {
  const host = yield* RetentionHost
  const now = yield* Clock.currentTimeMillis
  const sessions = yield* host.sessions
  const stale = staleTrees(sessions, now, settings.days)
  const noted = yield* (yield* RetentionLedger).noted
  const marked = yield* Effect.forEach(stale, (tree) => Effect.map(host.guards(tree), (guards) => withNoted(guards, tree.ids, noted)), { concurrency: 4 })
  const guards = new Map<string, ReadonlyArray<Guard>>(marked.flatMap((each) => [...each.entries()]))
  // The same decision a pass makes of each tree (`keepOf`), so the dry run names each kept tree's real reason.
  return previewOf(decided(sessions, guards, now, settings.days), settings.days, settings.on) satisfies Preview
})
