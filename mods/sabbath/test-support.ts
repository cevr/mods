// Memory stand-ins for the Sabbath mod's host port, for its tests.
import { Effect, Layer, Option, type Schema } from "effect"
import { SabbathHost, type SessionView } from "./service.ts"

export interface MemoryInterrupt {
  readonly sessionID: string
  readonly by: "sabbath"
  readonly outcome: "interrupted"
}
export interface MemoryResume {
  readonly sessionID: string
  readonly text: string
  readonly metadata: Readonly<Record<string, Schema.Json>>
}
export interface MemoryNotice {
  readonly sessionID: string
  readonly text: string
  readonly mode: "notify"
}
export interface MemoryState {
  readonly sessions: Map<string, SessionView>
  readonly storage: Map<string, Schema.Json>
  readonly interrupts: Array<MemoryInterrupt>
  readonly resumes: Array<MemoryResume>
  readonly notices: Array<MemoryNotice>
  now: number
}

export const empty = (): MemoryState => ({
  sessions: new Map(),
  storage: new Map(),
  interrupts: [],
  resumes: [],
  notices: [],
  now: 0,
})

export const running = (session: SessionView): boolean => {
  const busy = Option.fromUndefinedOr(session.time.busy)
  if (Option.isNone(busy)) return false
  const idle = Option.fromUndefinedOr(session.time.idle)
  if (Option.isNone(idle)) return true
  return busy.value > idle.value
}

export const layer = (state: MemoryState): Layer.Layer<SabbathHost> =>
  Layer.succeed(
    SabbathHost,
    SabbathHost.of({
      sessions: Effect.sync(() => [...state.sessions.values()]),
      interrupt: (sessionID) =>
        Effect.sync(() => {
          const found = Option.fromUndefinedOr(state.sessions.get(sessionID))
          if (Option.isNone(found)) return false
          const session = found.value
          if (!running(session)) return false
          state.interrupts.push({ sessionID, by: "sabbath", outcome: "interrupted" })
          state.sessions.set(sessionID, { ...session, outcome: "interrupted", time: { ...session.time, idle: state.now } })
          return true
        }),
      resume: (sessionID, text, metadata) =>
        Effect.sync(() => {
          const found = Option.fromUndefinedOr(state.sessions.get(sessionID))
          if (Option.isSome(found)) {
            state.sessions.set(sessionID, { ...found.value, outcome: "succeeded", time: { ...found.value.time, busy: state.now } })
          }
          state.resumes.push({ sessionID, text, metadata })
          return true
        }),
      notify: (sessionID, text) =>
        Effect.sync(() => {
          state.notices.push({ sessionID, text, mode: "notify" })
          return true
        }),
      storage: {
        get: (key) => Effect.sync(() => Option.fromUndefinedOr(state.storage.get(key))),
        set: (key, value) =>
          Effect.sync(() => {
            state.storage.set(key, value)
          }),
        remove: (key) =>
          Effect.sync(() => {
            state.storage.delete(key)
          }),
        scan: (prefix) =>
          Effect.sync(() =>
            Array.from(state.storage.entries()).flatMap(([key, value]) => {
              if (!key.startsWith(prefix)) return []
              return [{ key, value }]
            }),
          ),
      },
    }),
  )
