// A subagent whose cell runs on is waiting, not done. The host ends a subagent's turn, and hands its last words to its
// parent as the report, when its model stops and its inbox is empty; it holds that report for work of its own that it
// knows (a background shell, a subagent), and a cell's row is ours alone. So the end of such a turn is held here, at
// `experimental.idle`, until no cell of the session is owed a letter, or anything comes into its inbox: input there is
// read in the same execution (the cell's letter, a message), so the report is that turn's. A cell that ends with
// nothing to say (H13) starts no turn: the hold lets go, and the report is what the child last said. A stop of the
// child interrupts the hold as it does a step.
//
// A child whose parent has its report owes no words to keep back (the host says who: awaited.ts `Standing`), so its turn
// ends though a cell runs on. A held turn is a running one to the host, which a restart resumes: held for nothing, it
// would start a turn in a subagent nobody waits on. The cell's letter comes as an idle session's does.
//
// The parent is told as the host tells it of a background shell: the held notice (`subagent-waiting`), which starts no
// turn, rides with the parent's next one, and goes when any other news of the child comes.
//
// While held the session counts as idle to the registry: a letter comes by the window's rule and a quiet end stays with
// the next turn.
import type { Plugin } from "@opencode/plugin/effect"
import { Clock, DateTime, Deferred, Effect, Exit, Option } from "effect"
import type { Handle } from "../handle.ts"
import type { ReadStanding } from "./awaited.ts"
import { type Inboxes, WAITING } from "./inbox.ts"

/** The sessions whose turn's end is held now, and when each one's last hold ended with input. */
export const make = () => {
  const holding = new Set<string>()
  const resumed = new Map<string, number>()
  return {
    holding,
    resumed,
    /** `busy`, but no for a session held here. */
    busy: (busy: (session: string) => Effect.Effect<boolean>) => (session: string) => Effect.suspend(() => {
      if (holding.has(session)) return Effect.succeed(false)
      return busy(session)
    }),
    /** `turn`, but what follows a hold is a turn of its own. */
    turn: (turn: (session: string) => Effect.Effect<Option.Option<number>>) => (session: string) =>
      Effect.map(turn(session), Option.map((busy) => Math.max(busy, Option.getOrElse(Option.fromUndefinedOr(resumed.get(session)), () => busy)))),
  }
}
export type Held = ReturnType<typeof make>

/** What the parent reads, in the host's words for a child that waits. */
const waitingText = (child: { readonly id: string; readonly title: string }, at: number, cells: ReadonlyArray<Handle>) =>
  [
    `Subagent ${child.id} ("${child.title}") ended its turn at ${DateTime.formatIso(DateTime.makeUnsafe(at))} and is still waiting on its own background work:`,
    ...cells.map((cell) => `- kernel cell (${cell.id}): ${Option.getOrElse(Option.fromUndefinedOr(cell.call), () => "its code")} in line ${cell.line}`),
    `Its report follows when that work ends. To end it now, stop the child (interrupt { sessionID: "${child.id}" }).`,
  ].join("\n")

export interface Cells {
  /** The session's cells owed a letter that starts a turn. */
  readonly owing: (session: string) => Effect.Effect<ReadonlyArray<Handle>>
  /** Done once `owing` is empty. */
  readonly cellsOver: (session: string) => Effect.Effect<void>
  readonly began: (session: string) => Effect.Effect<void>
  readonly ended: (session: string, at: number) => Effect.Effect<void>
}

export const install = Effect.fnUntraced(function* (ctx: Plugin.Context, held: Held, inboxes: Inboxes, cells: Cells, awaited: ReadStanding) {
  /** The hold of each held session, let go by input. */
  const holds = new Map<string, Deferred.Deferred<void>>()

  inboxes.listeners.push((session) =>
    Option.match(Option.fromUndefinedOr(holds.get(session)), { onNone: () => Effect.void, onSome: (hold) => Effect.asVoid(Deferred.done(hold, Exit.void)) }),
  )

  yield* ctx.session.hook("experimental.idle", ({ sessionID }) =>
    Effect.gen(function* () {
      const running = yield* cells.owing(sessionID)
      if (running.length === 0) return
      const session = yield* ctx.session.get({ sessionID })
      const [parent] = Option.toArray(Option.fromUndefinedOr(session.parentID))
      if (!parent) return
      if (Option.exists(yield* awaited(sessionID), ({ owner }) => owner === "reported")) return
      const input = yield* Deferred.make<void>()
      yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          holds.set(sessionID, input)
          held.holding.add(sessionID)
        }),
        () =>
          Effect.gen(function* () {
            // Input that came as the turn ended is read at once.
            if (inboxes.has(sessionID)) return
            const at = yield* Clock.currentTimeMillis
            yield* cells.ended(sessionID, at)
            yield* ctx.session
              .synthetic({
                sessionID: parent,
                text: waitingText({ id: sessionID, title: session.title ?? "subagent" }, at, running),
                description: session.title ?? "subagent",
                metadata: { source: WAITING, childID: sessionID, agent: session.agent ?? "subagent", state: "waiting" },
                delivery: "steer",
                resume: false,
              })
              .pipe(Effect.catchCause((cause) => Effect.logWarning("wake: a parent was not told that its child waits on a cell", { sessionID, cause })))
            yield* Effect.raceFirst(cells.cellsOver(sessionID), Deferred.await(input))
          }),
        () =>
          Effect.sync(() => {
            holds.delete(sessionID)
            held.holding.delete(sessionID)
          }),
      )
      if (!inboxes.has(sessionID)) return
      held.resumed.set(sessionID, yield* Clock.currentTimeMillis)
      // The turn that starts here has what settled quietly meanwhile, as any turn's first request does.
      yield* cells.began(sessionID)
    }).pipe(Effect.catch((error) => Effect.logWarning("wake: a turn's end was not held for its cells", { sessionID, error }))),
  )
})
