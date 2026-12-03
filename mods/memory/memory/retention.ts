// RetentionHost held in memory, for the sweep's stories (sweep.test.ts) and the plugin seam: a host's sessions, the
// markers its plugins keep, and its remove, which takes the session and then its descendants one by one as the
// fork's does (core session.ts `remove`). A test can make a remove fail, or cut one short after the session itself
// went (a restart mid-remove), and reads which removes were called.
import { Effect, Layer, Option } from "effect"
import type { Guard, SessionFact } from "../retention.ts"
import { RetentionHost, RetentionHostFailed } from "../service.ts"

export interface World {
  readonly sessions: Map<string, SessionFact>
  readonly guards: Map<string, ReadonlyArray<Guard>>
  /** Roots whose remove fails, the host refusing it. */
  readonly refused: Set<string>
  /** Roots whose remove stops after the root itself went, its children left. */
  readonly cut: Set<string>
  /** Every remove called, in order. */
  readonly removes: Array<string>
}

/** What the layer provides. */
export type Host = RetentionHost

export const world = (sessions: ReadonlyArray<SessionFact> = []): World => ({
  sessions: new Map(sessions.map((session) => [session.id, session])),
  guards: new Map(),
  refused: new Set(),
  cut: new Set(),
  removes: [],
})

const childrenOf = (w: World, id: string) => [...w.sessions.values()].filter((session) => Option.contains(session.parentID, id))

const descendants = (w: World, id: string): ReadonlyArray<SessionFact> => childrenOf(w, id).flatMap((child) => [child, ...descendants(w, child.id)])

const removeFrom = (w: World, id: string): void => {
  const children = childrenOf(w, id)
  w.sessions.delete(id)
  if (w.cut.has(id)) return
  for (const child of children) removeFrom(w, child.id)
}

export const layer = (w: World) =>
  Layer.succeed(
    RetentionHost,
    RetentionHost.of({
      sessions: Effect.sync(() => [...w.sessions.values()]),
      session: (id) => Effect.sync(() => Option.fromNullishOr(w.sessions.get(id))),
      tree: (root) => Effect.sync(() => Option.match(Option.fromNullishOr(w.sessions.get(root)), { onNone: () => [], onSome: (session) => [session, ...descendants(w, root)] })),
      guards: (tree) => Effect.sync(() => new Map(tree.ids.flatMap((id) => Option.toArray(Option.map(Option.fromNullishOr(w.guards.get(id)), (guards) => [id, guards] as const))))),
      remove: (id) =>
        Effect.suspend(() => {
          w.removes.push(id)
          if (w.refused.has(id)) return Effect.fail(new RetentionHostFailed({ message: `the host refused to remove ${id}` }))
          if (!w.sessions.has(id)) return Effect.fail(new RetentionHostFailed({ message: `no session ${id}` }))
          removeFrom(w, id)
          return Effect.void
        }),
    }),
  )
