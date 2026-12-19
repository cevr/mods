// Memory stand-ins for the Sabbath mod's host port, for its tests.
import { Effect, Layer, Schema } from "effect"
import { SabbathHost, type SessionView } from "./service.ts"

export interface MemoryInterrupt {
  readonly sessionID: string
  readonly by: "sabbath"
  readonly outcome: "interrupted"
}
export interface MemoryResume {
  readonly sessionID: string
  readonly text: string
  readonly metadata: Readonly<Record<string, unknown>>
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

export const running = (session: SessionView): boolean =>
  session.time.busy !== undefined && (session.time.idle === undefined || session.time.busy > session.time.idle)

export const layer = (state: MemoryState): Layer.Layer<SabbathHost> =>
  Layer.succeed(
    SabbathHost,
    SabbathHost.of({
      sessions: Effect.sync(() => [...state.sessions.values()]),
      interrupt: (sessionID) =>
        Effect.sync(() => {
          const session = state.sessions.get(sessionID)
          if (session === undefined || !running(session)) return false
          state.interrupts.push({ sessionID, by: "sabbath", outcome: "interrupted" })
          state.sessions.set(sessionID, { ...session, outcome: "interrupted", time: { ...session.time, idle: state.now } })
          return true
        }),
      resume: (sessionID, text, metadata) =>
        Effect.sync(() => {
          const session = state.sessions.get(sessionID)
          if (session !== undefined) state.sessions.set(sessionID, { ...session, outcome: "succeeded", time: { ...session.time, busy: state.now } })
          state.resumes.push({ sessionID, text, metadata })
          return true
        }),
      notify: (sessionID, text) =>
        Effect.sync(() => {
          state.notices.push({ sessionID, text, mode: "notify" })
          return true
        }),
      storage: {
        get: (key) => Effect.sync(() => state.storage.get(key)),
        set: (key, value) =>
          Effect.sync(() => {
            state.storage.set(key, value)
          }),
        remove: (key) =>
          Effect.sync(() => {
            state.storage.delete(key)
          }),
        scan: (prefix) =>
          Effect.sync(() => [...state.storage.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value }))),
      },
    }),
  )
