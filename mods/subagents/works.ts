// Which sessions of a family work now, from the host's live state alone: the
// one answer the subagent rows, the dock's count, the ↓ hint and ←/→ all read,
// as the host's own Subagents panel does.
//
// - blocked: it waits on a permission or a question;
// - running: the host runs its turn;
// - latched: a held start, made and not yet started (the wakes' mark);
// - waiting: the host has it idle, yet a shell it started still runs (the
//   host's shell registry lists it) or a subagent under it works now.
//
// The transcript never keeps a session live: a background call with no stop
// notice is not work once the registry no longer lists its shell or its child
// stopped. A notice that never comes (a shell killed by PID or by the agent through its handle,
// a server restart) leaves nothing behind.
//
// The owner's answer (`lifecycle`) is read the same way: a turn it says runs
// while its live call waits on a shell the registry no longer lists, or a
// session it says continues on a shell when the registry lists none of its,
// stands on work that has gone, its end lost (a shell that died with a
// server, an exit the projection never folded). The registry is the host's
// live state, read again on every reconnect, so a restart re-checks it.
import { liveCall, running, text } from "./activity.ts"
import type { Call, Family, Lifecycle, Session } from "./family.ts"

export type Works = "running" | "waiting" | "blocked" | "latched"
type Activity = Works | undefined

/** The shells a call names once its command started (tool/plugin/shell.ts `progress`): its own, else a kernel cell's running call's. */
function shellsOf(call: Call): ReadonlyArray<string> {
  const own = [text(call.metadata.shellID)].filter((id): id is string => Boolean(id))
  if (own.length > 0) return own
  return (call.calls || []).filter(running).slice(-1).flatMap(shellsOf)
}

/**
 * Whether the work `session`'s answer stands on is gone: its live call waits on a shell the registry no longer
 * lists, or (`onShell`, a session continuing on its shells) the registry lists none of its. A call that has not
 * named its shell yet is still starting it, so it stands; and a registry the host has not answered yet
 * (`shellsRead`) says nothing is gone.
 */
export function lostShell(session: Session, onShell: boolean): boolean {
  if (!session.shellsRead) return false
  if (onShell && session.shells.length === 0) return true
  const awaited = [liveCall(session.messages)].filter((call): call is Call => Boolean(call)).flatMap(shellsOf)
  return awaited.some((id) => !session.shells.some((shell) => shell.id === id))
}

/** Whether `session`'s owner answer claims work the registry no longer has: a turn on a lost shell, or a wait on none. */
export const lostWork = (session: Session, state: Lifecycle) =>
  (state.kind === "running" || state.kind === "continuing") && lostShell(session, state.kind === "continuing" && state.waitingOn === "Shell")

/** An owner's answer that says how a session stands now: from this server's own observation, and knowing. */
export type Answered = Lifecycle & { readonly kind: Exclude<Lifecycle["kind"], "unknown" | "none"> }

/**
 * Whether the owner's answer is the one to read. One from before a reload (its facts seen by an earlier server) or
 * one that does not know is not: the host's session row then says how the session stands (whether it runs, its
 * outcome and when it went idle), and nothing about it is lost across a restart.
 */
export function answered(session: Session): session is Session & { readonly lifecycle: Answered } {
  const state = session.lifecycle
  if (!state) return false
  return !state.sinceReload && state.kind !== "unknown" && state.kind !== "none"
}

/**
 * Row visibility is not evidence of activity. Historical and unconfirmed rows stay visible without counting, and an
 * answer whose work is `lost` (`lostWork`: the registry no longer has it) counts nothing.
 */
export function activeOf(state: Lifecycle, lost = false): Activity {
  if (state.sinceReload || lost) return
  switch (state.kind) {
    case "running": return "running"
    case "blocked": return "blocked"
    case "latched": return "latched"
    case "continuing":
    case "recovering": return "waiting"
    case "unknown":
    case "undetermined":
    case "none":
    case "done":
    case "failed":
    case "cancelled": return
  }
  return state.kind satisfies never
}

/** A held start still waiting to open: latched, never run, neither cancelled nor failed. */
export const latched = (session: Session) =>
  session.latch !== undefined &&
  session.latch.cancelledAt === undefined &&
  session.latch.failed === undefined &&
  session.time.busy === undefined &&
  session.outcome === undefined

/** `sessions` by parent id, each list in the order given; linear, for families of hundreds. */
export function childrenOf(sessions: ReadonlyArray<Session>): Map<string, Session[]> {
  const children = new Map<string, Session[]>()
  for (const session of sessions) {
    if (!session.parentID) continue
    const siblings = children.get(session.parentID)
    if (siblings) siblings.push(session)
    else children.set(session.parentID, [session])
  }
  return children
}

/** How `session` works now, given whether a subagent under it does (`atWork`, asked only when nothing of its own says). */
export function activityOf(session: Session, atWork: () => boolean): Activity {
  if (answered(session)) return activeOf(session.lifecycle, lostWork(session, session.lifecycle))
  if (session.permissions.length > 0 || session.questions.length > 0) return "blocked"
  if (session.running && !lostShell(session, false)) return "running"
  if (latched(session)) return "latched"
  if (session.shells.length > 0 || waitingForWake(session) || atWork()) return "waiting"
  return undefined
}

const kept = new WeakMap<Family, (id: string) => Activity>()

/**
 * How each session of `family` works now, by id; undefined for one that does
 * not (or that the family does not hold). Read once per family: the answer
 * for every session is worked out on the first call, and every reader of the
 * same family (the rows, the dock's count, the hints) shares it.
 */
export function worksNow(family: Family): (id: string) => Activity {
  let works = kept.get(family)
  if (works === undefined) {
    works = worksOf(family)
    kept.set(family, works)
  }
  return works
}

function worksOf(family: Family): (id: string) => Activity {
  const byID = new Map(family.sessions.map((session) => [session.id, session]))
  const children = childrenOf(family.sessions)
  const known = new Map<string, Activity>()
  // `path` holds the sessions being worked out: a cycle in the parents counts nothing twice.
  const of = (id: string, path: ReadonlySet<string>): Activity => {
    if (known.has(id)) return known.get(id)
    const session = byID.get(id)
    if (session === undefined || path.has(id)) return undefined
    const inner = new Set([...path, id])
    const works = activityOf(session, () => (children.get(id) ?? []).some((child) => of(child.id, inner) !== undefined))
    known.set(id, works)
    return works
  }
  return (id) => of(id, new Set())
}

export const waitingForWake = (session: Session) => session.wakePending === true && session.outcome !== "interrupted"
