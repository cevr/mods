// What the Sabbath mod needs from its host: the sessions, a way to interrupt a turn and continue it, the wakes'
// notify path, and durable storage that outlives a restart. What every implementation owes is exercised by the mod's
// own tests over its memory layer.
import { Context, type Effect, type Schema } from "effect"

/** A session as the mod reads it: who its parent is, when it last ran, whether its turn runs now. */
export interface SessionView {
  readonly id: string
  readonly parentID?: string | undefined
  readonly archived?: boolean | undefined
  readonly outcome?: string | undefined
  readonly time: {
    readonly created: number
    readonly updated: number
    readonly busy?: number | undefined
    readonly idle?: number | undefined
  }
}

/** The plugin's storage: durable key-value rows, scanned by prefix. */
export interface StorageView {
  readonly get: (key: string) => Effect.Effect<unknown>
  readonly set: (key: string, value: Schema.Json) => Effect.Effect<void>
  readonly remove: (key: string) => Effect.Effect<void>
  readonly scan: (prefix: string) => Effect.Effect<ReadonlyArray<{ readonly key: string; readonly value?: unknown }>>
}

/** The outside systems the Sabbath mod runs on. */
export class SabbathHost extends Context.Service<
  SabbathHost,
  {
    readonly sessions: Effect.Effect<ReadonlyArray<SessionView>>
    /** Interrupt the session's running turn (an interruption, never a failure); whether one was interrupted. */
    readonly interrupt: (sessionID: string) => Effect.Effect<boolean>
    /** Continue an interrupted turn by itself at rest end: a steered synthetic message that resumes the session; whether it was delivered. */
    readonly resume: (sessionID: string, text: string, metadata: Readonly<Record<string, Schema.Json>>) => Effect.Effect<boolean>
    /** Arm the wakes' notice path (mode "notify": no turn is started): whether it was armed. */
    readonly notify: (sessionID: string, text: string) => Effect.Effect<boolean>
    readonly storage: StorageView
  }
>()("dotfiles-opencode.sabbath/SabbathHost") {}
