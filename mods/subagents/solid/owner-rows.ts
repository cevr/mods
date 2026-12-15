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
 * How a family's children follow the owner's answers: read them all now and on a reconnect, and on each later event
 * that may change one, read again only the children it names (a row's change, a child's metadata, host work of a
 * child's session or of a shell a child started); host work that names no session this reader can place reads them
 * all, as before. Each answer is merged into the rows shown and the whole list published. An event of a session
 * outside the family reads nothing: a descendant's work reaches its ancestor's row as the owner's change notice
 * (child-lifecycle.ts `invalidate`). So a family of hundreds of children (most finished weeks ago) costs one row
 * per event, not every row. An owner notification establishes the RPC's presence, not a row's phase.
 */
export const followOwner = <E>(readOwner: ReadRows<E>): FollowRows => (reads, children, publish) => {
    const abort = new AbortController()
    const family = new Set(children)
    const groupsOf = (wanted: ReadonlyArray<string>) =>
      Array.from({ length: Math.ceil(wanted.length / 512) }, (_, index) => wanted.slice(index * 512, (index + 1) * 512))
    let reading = false
    // What the next read reads: every child, or only these.
    let all = true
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
      const wanted = Option.getOrElse(Option.liftPredicate(children, () => whole), () => children.filter((child) => pending.has(child)))
      const asked = new Set(wanted)
      all = false
      pending.clear()
      Effect.forEach(groupsOf(wanted), (group) => readOwner(group), { concurrency: 2 }).pipe(
        Effect.timeout(OWNER_READ_DEADLINE),
        Effect.option,
        Effect.tap((result) => Effect.sync(() => {
            if (abort.signal.aborted) return
            if (Option.isNone(result)) {
              shown.clear()
              all = true
              publish([])
              return
            }
            // An answer read while newer events arrived is still newer than the
            // one shown; the coalesced read that follows replaces it in turn. A
            // child it answers below the revision a notification named keeps the
            // answer shown, else reads unknown. A child this read did not ask for
            // keeps the answer shown.
            const received = new Map(result.value.flatMap((reply) =>
              Option.toArray(readRows(reply)).flatMap(({ rows }) => rows.map((row) => [row.child, row] as const))))
            const views = children.map((child) => {
              const floor = revisionOf(child)
              if (!whole && !asked.has(child)) return shown.get(child) ?? unanswered(child, floor)
              const row = received.get(child)
              if (!row || row.observation.child !== child) return unanswered(child, floor)
              if (row.observation.revision < floor) return shown.get(child) ?? unanswered(child, floor)
              revisions.set(child, row.observation.revision)
              return rowView(row)
            })
            views.forEach((view) => shown.set(view.child, view))
            publish(views)
        })),
        Effect.ensuring(Effect.sync(() => {
          reading = false
          refresh()
        })),
        (read) => Effect.runFork(read, { signal: abort.signal }),
      )
    }
    const mark = (child: string) => {
      if (family.has(child)) pending.add(child)
    }
    const unlisten = reads.listen?.(({ details }) => {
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
      if (Option.isNone(session)) all = true
      else mark(session.value)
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
