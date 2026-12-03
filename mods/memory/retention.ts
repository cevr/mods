// Session retention, the rule: which session trees a host removes. A tree is a root and all its descendants; a
// session whose parent is gone (a delete cut short) roots its own. A tree goes when the newest activity anywhere in it
// is older than the retention, and only when no session in it is protected: running, archived by the owner, or named
// by a live marker another plugin keeps (a question, a wake, a latch, a queue item, a commitment, a job), or by one
// that could not be read. A tree goes whole or not at all, by the host's own remove call on its root (sweep.ts).
import { Array as Arr, Boolean as Bool, Data, DateTime, Option, Order } from "effect"

/** The switch: off, the plugin removes nothing (cmd/memory/server.ts `retention` option). */
export const RETENTION_ON: boolean = false

/** How many days of sessions a host keeps. */
export const RETENTION_DAYS = 30

/** How many trees one pass removes at most; one pass a minute. */
export const TREES_PER_MINUTE = 5

/** How often a pass runs, ms. */
export const PASS_EVERY_MS = 60_000

/**
 * How long after a server start no pass runs, ms: three minutes. The neighbours that hold markers start beside
 * retention, and each may answer before its state is whole (seen: orchestrate's commitment answer empty 0.8 s after a
 * start, the questions plugin not active 2 s after one). Their answers say when they are complete, and an incomplete
 * one keeps every tree; this quiet is the second guard, for a neighbour that says complete too early. Three minutes is
 * well past the slowest start seen here (a scratch server ready after 72 s under a load of 15), and for a rule that
 * keeps a month it costs nothing.
 */
export const START_QUIET_MS = 180_000

/** A pass is skipped while this many sessions run a turn. */
export const BUSY_RUNNING = 3

export const DAY_MS = 86_400_000

/** A session as the rule reads it: when it was last active (epoch ms), whether it runs now, whether the owner archived it. */
export interface SessionFact {
  readonly id: string
  readonly parentID: Option.Option<string>
  readonly activity: number
  readonly running: boolean
  readonly archived: boolean
}

/**
 * Why a session is kept whatever its age. `unread`: a source of markers did not answer whole for it (failed, slow,
 * not active, or not complete). `uncovered`: a source answered for a project other than the session's (a plugin copy
 * in another location sees only its own project's record), so the session's own project has no answer here.
 */
export const GUARDS = ["running", "archived", "question", "wake", "latch", "queue", "commitment", "job", "unread", "uncovered"] as const
export type Guard = (typeof GUARDS)[number]

/** Why a stale tree is kept, as the pass line counts it: a marker or a session's own state, an incomplete answer, or no answer covering its project. */
export type Keep = "protected" | "incomplete" | "project-not-open"

/** The guards that say what a source could not tell, not what protects. */
const BLIND: ReadonlyArray<Guard> = ["unread", "uncovered"]

/** A tree: its root, every session in it, and its newest and oldest activity. */
export interface Tree {
  readonly root: string
  readonly ids: ReadonlyArray<string>
  readonly newest: number
  readonly oldest: number
}

/** The host's sessions as trees, in no set order. */
export const treesOf = (sessions: ReadonlyArray<SessionFact>): ReadonlyArray<Tree> => {
  const byID = new Map(sessions.map((session) => [session.id, session]))
  const roots = new Map<string, string>()
  const rootOf = (session: SessionFact): string => {
    const trail: Array<string> = []
    const seen = new Set<string>()
    let at = session
    for (;;) {
      const cached = Option.fromNullishOr(roots.get(at.id))
      if (Option.isSome(cached)) return remember(trail, cached.value)
      trail.push(at.id)
      seen.add(at.id)
      const parent = Option.flatMap(at.parentID, (id) => Option.fromNullishOr(byID.get(id)))
      // A parent that is gone, or a cycle (which the host never makes), ends the walk.
      if (Option.isNone(parent) || seen.has(parent.value.id)) return remember(trail, at.id)
      at = parent.value
    }
  }
  const remember = (trail: ReadonlyArray<string>, root: string) => {
    for (const id of trail) roots.set(id, root)
    return root
  }
  const members = Arr.groupBy(sessions, rootOf)
  return Object.entries(members).map(([root, tree]) => ({
    root,
    ids: tree.map((session) => session.id),
    newest: Math.max(...tree.map((session) => session.activity)),
    oldest: Math.min(...tree.map((session) => session.activity)),
  }))
}

/** The time before which a tree's newest activity must lie for it to go. */
export const cutoffOf = (now: number, days: number): number => now - days * DAY_MS

const byAge = Order.combine(
  Order.mapInput(Order.Number, (tree: Tree) => tree.newest),
  Order.mapInput(Order.String, (tree: Tree) => tree.root),
)

/** The trees whose newest activity is older than the retention, the longest quiet first. */
export const staleTrees = (sessions: ReadonlyArray<SessionFact>, now: number, days: number): ReadonlyArray<Tree> =>
  Arr.sort(
    treesOf(sessions).filter((tree) => tree.newest < cutoffOf(now, days)),
    byAge,
  )

/** The guards a session carries of itself. */
export const ownGuards = (session: SessionFact): ReadonlyArray<Guard> => {
  const own: ReadonlyArray<readonly [Guard, boolean]> = [
    ["running", session.running],
    ["archived", session.archived],
  ]
  return own.flatMap(([guard, on]) => Option.toArray(Option.liftPredicate(guard, () => on)))
}

/**
 * Why `tree` is kept, if it is: protected when a session of it is (of itself, or by a marker), else incomplete when a
 * source did not answer whole for it, else project-not-open when no answer covered its project.
 */
export const keepOf = (tree: Tree, byID: ReadonlyMap<string, SessionFact>, guards: ReadonlyMap<string, ReadonlyArray<Guard>>): Option.Option<Keep> => {
  const all = tree.ids.flatMap((id) => [...(guards.get(id) ?? []), ...Option.match(Option.fromNullishOr(byID.get(id)), { onNone: (): ReadonlyArray<Guard> => ["running"], onSome: ownGuards })])
  const when = (keep: Keep, on: boolean): Option.Option<Keep> => Option.liftPredicate(keep, () => on)
  return Option.firstSomeOf([when("protected", all.some((guard) => !BLIND.includes(guard))), when("incomplete", all.includes("unread")), when("project-not-open", all.includes("uncovered"))])
}

/** Whether any session of `tree` is protected, by itself or by the markers in `guards`. */
export const guarded = (tree: Tree, byID: ReadonlyMap<string, SessionFact>, guards: ReadonlyMap<string, ReadonlyArray<Guard>>): boolean =>
  tree.ids.some((id) => (guards.get(id) ?? []).length > 0 || Option.match(Option.fromNullishOr(byID.get(id)), { onNone: () => true, onSome: (session) => ownGuards(session).length > 0 }))

/** The trees that go: stale and holding no protected session, the longest quiet first. */
export const chosen = (
  sessions: ReadonlyArray<SessionFact>,
  guards: ReadonlyMap<string, ReadonlyArray<Guard>>,
  now: number,
  days: number,
): ReadonlyArray<Tree> => {
  const byID = new Map(sessions.map((session) => [session.id, session]))
  return staleTrees(sessions, now, days).filter((tree) => !guarded(tree, byID, guards))
}

/** What one pass did, or that it was skipped while `busy` sessions ran. */
export type Summary = Data.TaggedEnum<{
  Done: {
    readonly removedTrees: number
    readonly removedSessions: number
    /** Stale trees kept, by why (`Keep`). */
    readonly kept: { readonly protected: number; readonly incomplete: number; readonly projectNotOpen: number }
    readonly failed: number
    readonly waiting: number
  }
  Busy: { readonly busy: number }
}>
export const Summary = Data.taggedEnum<Summary>()

/** The pass's one log line: counts only, never a title or an id. */
export const summaryLine = Summary.$match({
  Busy: (summary) => `memory retention: skipped, ${summary.busy} sessions running`,
  Done: (summary) =>
    `memory retention: removed ${summary.removedTrees} trees (${summary.removedSessions} sessions), kept: protected ${summary.kept.protected}, incomplete ${summary.kept.incomplete}, project-not-open ${summary.kept.projectNotOpen}, ${summary.failed} failed, ${summary.waiting} waiting`,
})

/** What a dry run tells a root: what would go now, counts and dates only. */
export interface Preview {
  readonly days: number
  readonly on: boolean
  readonly trees: number
  readonly sessions: number
  readonly protectedTrees: number
  readonly oldest: Option.Option<number>
  readonly newest: Option.Option<number>
}

export const previewOf = (picked: ReadonlyArray<Tree>, stale: number, days: number, on: boolean): Preview => ({
  days,
  on,
  trees: picked.length,
  sessions: picked.reduce((sum, tree) => sum + tree.ids.length, 0),
  protectedTrees: stale - picked.length,
  oldest: Arr.head(Arr.sort(picked.map((tree) => tree.oldest), Order.Number)),
  newest: Arr.last(Arr.sort(picked.map((tree) => tree.newest), Order.Number)),
})

const day = (at: number) => DateTime.formatIsoDateUtc(DateTime.makeUnsafe(at))

/** The dry run's answer. Sizes are not told: the host does not say what a session takes on disk. */
export const previewText = (preview: Preview): string =>
  [
    `Retention: ${preview.days} days, ${Bool.match(preview.on, { onTrue: () => "on", onFalse: () => "off (nothing is removed until it is turned on)" })}.`,
    `Would remove now: ${preview.trees} trees, ${preview.sessions} sessions${Option.match(Option.all([preview.oldest, preview.newest]), {
      onNone: () => "",
      onSome: ([oldest, newest]) => `, last active between ${day(oldest)} and ${day(newest)}`,
    })}.`,
    `Kept though old: ${preview.protectedTrees} trees (running, archived, or named by a question, wake, latch, queue item, commitment or job).`,
    "Bytes: not known (the host does not report a session's size).",
  ].join("\n")

/** What recall says of a session retention removed. */
export const removedText = (sessionID: string, at: number): string => `Session ${sessionID} was removed by retention on ${day(at)} (older than ${RETENTION_DAYS} days).`

export const RETENTION = "sessions_retention"
export const RETENTION_DESCRIPTION =
  "Dry run of session retention: how many session trees and sessions would be removed now as older than the retention, and their activity dates. Counts only; a root session's tool."
