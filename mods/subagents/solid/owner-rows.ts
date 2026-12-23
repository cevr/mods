import type { Plugin } from "@opencode/plugin/tui"
import { Effect, Match, Option, Schema } from "effect"
import { CHILD_ROWS, readRows, rowsChanged, type OwnerAnswer, type RowsReply } from "../../kernel/opencode/child-row.ts"
import { readerWithOwner, type FamilyReader, type FollowRows } from "./reader.ts"
import type { Lifecycle, OwnedRow } from "../family.ts"

const metadataChanged = Schema.decodeUnknownOption(Schema.Struct({
  type: Schema.Literal("session.metadata.updated"),
  data: Schema.Struct({ sessionID: Schema.String }),
}))
const connected = Schema.decodeUnknownOption(Schema.Struct({ type: Schema.Literal("server.connected") }))
const hostWork = Schema.decodeUnknownOption(Schema.Struct({ type: Schema.Literals([
  "shell.created", "shell.deleted", "shell.exited", "experimental.job.updated",
  "session.execution.started", "session.execution.failed", "session.execution.succeeded", "session.execution.interrupted",
  "session.inbox.enqueued", "session.inbox.delivered", "session.inbox.cancelled",
  "permission.asked", "permission.replied", "form.created", "form.replied", "form.cancelled",
]) }))
const readers = new WeakMap<object, FamilyReader>()
export type RowsClient = {
  readonly rpc: (contract: typeof CHILD_ROWS) => {
    readonly read: (
      input: { readonly children: ReadonlyArray<string> },
      options: { readonly location: Plugin.Context["location"]; readonly signal: AbortSignal },
    ) => PromiseLike<RowsReply>
  }
}

const unanswered = (child: string, revision: number): OwnedRow => ({
  child, lifecycle: { kind: "unknown", revision, at: 0, sinceReload: false, waitingOn: "", diagnostic: false },
})

/** The rows a child's end leaves: none changes without a notice that names the child. */
const SETTLED = new Set<Lifecycle["kind"]>(["done", "failed", "cancelled"])

/** A slow owner gets one bounded read before we return to the native snapshot. */
const OWNER_READ_DEADLINE = "2 seconds"

export const rowView = ({ child, mark, observation, at, attention }: OwnerAnswer): OwnedRow => {
  const common = {
    revision: observation.revision, sinceReload: observation.basis === "as-of-last-observation",
    at, diagnostic: observation.diagnostic?._tag === "StepError", waitingOn: "" as const,
  }
  const lifecycle = Match.value(observation.phase).pipe(Match.tagsExhaustive({
    Latched: (): Lifecycle => ({ ...common, kind: "latched" }),
    // A Step the pool holds reads as a held start does: latched, its hold the pool's reason until it opens.
    Held: (): Lifecycle => ({ ...common, kind: "latched" }),
    Running: (): Lifecycle => {
      if (attention) return { ...common, kind: "blocked", waitingOn: attention }
      return { ...common, kind: "running" }
    },
    Recovering: (): Lifecycle => ({ ...common, kind: "recovering" }),
    Continuing: ({ on }): Lifecycle => ({ ...common, kind: "continuing", waitingOn: on }),
    Unknown: ({ reason }): Lifecycle => {
      if (reason) return { ...common, kind: "undetermined" }
      return { ...common, kind: "unknown" }
    },
    Settled: ({ outcome }): Lifecycle => {
      if (outcome === "failed") return { ...common, kind: "failed" }
      if (outcome === "succeeded") return { ...common, kind: "done" }
      return { ...common, kind: "cancelled" }
    },
  }))
  if (mark._tag === "Readable") return { child, lifecycle, latch: mark.mark }
  if (observation.phase._tag === "Held") return { child, lifecycle, latch: { hold: "pool", reason: observation.phase.reason, opensAt: observation.phase.until, at } }
  return { child, lifecycle }
}

/** One read of the owner's rows for up to 512 children. */
export type ReadRows<E> = (children: ReadonlyArray<string>) => Effect.Effect<RowsReply, E>

/**
 * How a family's children (every session of the root's family but the root) follow the owner's answers. A child's row
 * is the owner's answer judged by the shell registry as it stood when that answer arrived, so it changes only when an
 * answer is read again; the events that may bring a new answer, and what each reads:
 * - the owner's change notice for a child (its own facts, or a descendant's, `invalidate` in child-lifecycle.ts): that child;
 * - a child's metadata update: that child;
 * - host work of a child: its shell's start, end and deletion (an end and a deletion name only the shell: the child
 *   that started it, as this reader saw), its job, execution, inbox, permission or form: that child;
 * - host work of the family's root (a prompt it queues, its own shells and turns), or of a session of the same root
 *   the family list does not hold yet, that names no session, or of a shell this reader did not see start: every child
 *   whose shown answer is not final (a newer answer is read on the root's next host event). A finished child is not read
 *   again for work that is not its own: whatever changes its row is one of the notices above;
 * - a reconnect: every child;
 * - host work of another root's session: none (no row of this family depends on it).
 * An answer to a read of every child is published whole; one to a read of some, as those children's rows alone. So a
 * busy family of thousands of children costs one row per event of a child, not every row. An owner notification establishes the RPC's presence, not a
 * row's phase.
 */
export const followOwner = <E>(readOwner: ReadRows<E>): FollowRows => (reads, children, publish) => {
    const abort = new AbortController()
    const family = new Set(children)
    const groupsOf = (wanted: ReadonlyArray<string>) =>
      Array.from({ length: Math.ceil(wanted.length / 512) }, (_, index) => wanted.slice(index * 512, (index + 1) * 512))
    let reading = false
    // What the next read reads: every child, or only these.
    let all = true
    // The last read went unanswered: the next event that reads any row reads them all.
    let ownerSilent = false
    const pending = new Set<string>()
    /** The session each shell this reader saw start belongs to (`shell.exited` and `shell.deleted` name only the shell). */
    const shellSessions = new Map<string, string>()
    const revisions = new Map<string, number>()
    const revisionOf = (child: string) => Option.getOrElse(Option.fromUndefinedOr(revisions.get(child)), () => 0)
    // The answer shown, by child. A refetch replaces it only with a whole new
    // one: nothing is painted while it is in flight, so a reconnect or a burst
    // of host work never draws every child of a long root (most finished weeks
    // ago) in between, nor drops a live one.
    const shown = new Map<string, OwnedRow>()
    const refresh = () => {
      if (abort.signal.aborted || reading || (!all && pending.size === 0)) return
      reading = true
      const whole = all
      const wanted = Option.getOrElse(Option.liftPredicate(children, () => whole), () => [...pending])
      all = false
      pending.clear()
      Effect.forEach(groupsOf(wanted), (group) => readOwner(group), { concurrency: 2 }).pipe(
        Effect.timeout(OWNER_READ_DEADLINE),
        Effect.option,
        Effect.tap((result) => Effect.sync(() => {
            if (abort.signal.aborted) return
            if (Option.isNone(result)) {
              // The owner did not answer: the native rows stand, and the next event that may change a row reads them
              // all again (not at once: an owner that cannot answer is not asked again in a loop).
              shown.clear()
              ownerSilent = true
              publish([])
              return
            }
            // An answer read while newer events arrived is still newer than the
            // one shown; the coalesced read that follows replaces it in turn. A
            // child it answers below the revision a notification named keeps the
            // answer shown, else reads unknown. A child this read did not ask for
            // is not published, and keeps the answer shown.
            const received = new Map(result.value.flatMap((reply) =>
              Option.toArray(readRows(reply)).flatMap(({ rows }) => rows.map((row) => [row.child, row] as const))))
            const views = wanted.map((child) => {
              const floor = revisionOf(child)
              const row = received.get(child)
              if (!row || row.observation.child !== child) return unanswered(child, floor)
              if (row.observation.revision < floor) return shown.get(child) ?? unanswered(child, floor)
              revisions.set(child, row.observation.revision)
              return rowView(row)
            })
            views.forEach((view) => shown.set(view.child, view))
            publish(views, !whole)
        })),
        Effect.ensuring(Effect.sync(() => {
          reading = false
          refresh()
        })),
        (read) => Effect.runFork(read, { signal: abort.signal }),
      )
    }
    /** Whether `session` belongs to this family's root: the root itself, or one of its sessions the family list lacks. */
    const ofThisRoot = (session: string) =>
      Option.exists(Option.fromUndefinedOr(children[0]), (child) => reads.session.root(session) === reads.session.root(child))
    const unsettled = (child: string) => !Option.exists(Option.flatMap(Option.fromUndefinedOr(shown.get(child)), ({ lifecycle }) => Option.fromUndefinedOr(lifecycle)), ({ kind }) => SETTLED.has(kind))
    const mark = (child: string) => {
      if (family.has(child)) pending.add(child)
    }
    const unlisten = reads.listen?.(({ details }) => {
      if (ownerSilent) {
        ownerSilent = false
        all = true
      }
      const changed = rowsChanged(details)
      if (Option.isSome(changed) && family.has(changed.value.data.child)) {
        const { child, revision } = changed.value.data
        const provided = Option.fromUndefinedOr(revision)
        if (Option.isSome(provided)) {
          if (provided.value < revisionOf(child)) return
          revisions.set(child, provided.value)
        }
        mark(child)
        return refresh()
      }
      const metadata = metadataChanged(details)
      if (Option.isSome(metadata)) {
        mark(metadata.value.data.sessionID)
        return refresh()
      }
      if (Option.isSome(connected(details))) {
        all = true
        return refresh()
      }
      if (Option.isNone(hostWork(details))) return
      // The session the host work belongs to: the one it names, the job's, the shell's that started (kept), or the one
      // a shell this reader saw start belongs to (forgotten once it is deleted); none when it names none.
      const started = startsShell(details)
      const shell = namesShell(details)
      Option.map(started, ({ data: { info } }) => shellSessions.set(info.id, info.metadata.sessionID))
      const session = Option.firstSomeOf([
        Option.map(started, ({ data: { info } }) => info.metadata.sessionID),
        Option.flatMap(shell, ({ data }) => Option.fromUndefinedOr(shellSessions.get(data.id))),
        Option.map(namesSession(details), ({ data }) => data.sessionID),
        Option.map(namesJob(details), ({ data }) => data.info.sessionID),
      ])
      Option.map(Option.filter(shell, ({ type }) => type === "shell.deleted"), ({ data }) => shellSessions.delete(data.id))
      // Placed in the family: that child. The family's root (or a session the family list does not hold yet, of the same
      // root), or no session at all: every child, as before. Another root's session: none.
      if (Option.isSome(session) && family.has(session.value)) mark(session.value)
      else if (Option.isNone(session) || ofThisRoot(session.value)) children.filter(unsettled).forEach(mark)
      refresh()
    })
    refresh()
    return () => {
      abort.abort()
      unlisten?.()
    }
}

const NamesSession = Schema.Struct({ data: Schema.Struct({ sessionID: Schema.String }) })
const NamesJob = Schema.Struct({ data: Schema.Struct({ info: Schema.Struct({ sessionID: Schema.String }) }) })
const StartsShell = Schema.Struct({
  type: Schema.Literal("shell.created"),
  data: Schema.Struct({ info: Schema.Struct({ id: Schema.String, metadata: Schema.Struct({ sessionID: Schema.String }) }) }),
})
const NamesShell = Schema.Struct({ type: Schema.Literals(["shell.exited", "shell.deleted"]), data: Schema.Struct({ id: Schema.String }) })
const namesSession = Schema.decodeUnknownOption(NamesSession)
const namesJob = Schema.decodeUnknownOption(NamesJob)
const startsShell = Schema.decodeUnknownOption(StartsShell)
const namesShell = Schema.decodeUnknownOption(NamesShell)


/** The family reader over the owner's answers, one per host data. */
export const ownerRows = (context: {
  readonly data: object
  readonly client: RowsClient
  readonly location: Plugin.Context["location"]
}): FamilyReader => {
  const existing = readers.get(context.data)
  if (existing) return existing
  const reader = readerWithOwner(followOwner((children) => Effect.tryPromise((signal) =>
    context.client.rpc(CHILD_ROWS).read({ children }, { location: context.location, signal }),
  )))
  readers.set(context.data, reader)
  return reader
}
