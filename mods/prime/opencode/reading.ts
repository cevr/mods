// A session's reading from a plugin's RPC (its wakes, its jobs, its dock
// units, its pane workers): read at once, again on every `changed` event for
// the session and every 2 seconds (so a time crossing midnight, or a job's
// start, reads right), keeping the last reading when a read fails. A read
// asked while one runs goes once after it. The reading resets when the session
// changes. An answer that says what the last one did is not a new reading: it
// sets nothing, and nothing that reads the reading runs.
import * as TuiClock from "@dotfiles/decider/tui-clock"
import { CHANGED } from "@dotfiles/opencode-wake/wake"
import type { Plugin } from "@opencode/plugin/tui"
import { Effect, Equal, Option, Schema } from "effect"
import { createEffect, createSignal, on, onCleanup, type Accessor } from "solid-js"

const decodeChanged = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.String, data: Schema.Struct({ sessionID: Schema.String }) }),
)

/** How often a reading is taken again. */
export const POLL_MS = 2000

/** Which event says a session's answers changed (the wake mod's, unless named), what else does, and what they keep. */
export type Answers<A> = {
  readonly changed?: string
  /** Read again when this changes, the last reading kept until the answer. */
  readonly again?: Accessor<ReadonlyArray<string>>
  /** What of the last answer a new one that differs keeps. */
  readonly keep?: (last: A, next: A) => A
}
/** The host's events, as a reading hears them. */
export type Events = { readonly listen: (handler: (event: { readonly details: object }) => void) => () => void }

/** A reading as it goes on: read again now, or stopped. */
export type Following = { readonly refresh: () => void; readonly stop: () => void }

/** Reads `sessionID`'s answers until stopped, publishing each one that says something the last did not. */
export function followAnswers<A, E>(
  events: Events,
  sessionID: string,
  read: Effect.Effect<Option.Option<A>, E>,
  answers: Omit<Answers<A>, "again">,
  publish: (answer: Option.Option<A>) => void,
): Following {
  const abort = new AbortController()
  const type = Option.getOrElse(Option.fromUndefinedOr(answers.changed), (): string => CHANGED)
  const keep = Option.getOrElse(Option.fromUndefinedOr(answers.keep), () => (_last: A, next: A) => next)
  const state = { busy: false, again: false, last: Option.none<A>() }
  const take = (answer: A) => {
    if (Option.exists(state.last, (last) => Equal.equals(last, answer))) return
    state.last = Option.some(Option.match(state.last, { onNone: () => answer, onSome: (last) => keep(last, answer) }))
    publish(state.last)
  }
  const refresh = (): void => {
    if (abort.signal.aborted) return
    if (state.busy) {
      state.again = true
      return
    }
    state.busy = true
    read.pipe(
      Effect.option,
      Effect.tap((answer) => Effect.sync(() => void Option.map(Option.flatten(answer), take))),
      Effect.ensuring(Effect.sync(() => {
        state.busy = false
        if (!state.again) return
        state.again = false
        refresh()
      })),
      (reading) => Effect.runFork(reading, { signal: abort.signal }),
    )
  }
  refresh()
  const unpoll = TuiClock.every(POLL_MS, refresh)
  const unlisten = events.listen((event) => {
    if (Option.exists(decodeChanged(event.details), (changed) => changed.type === type && changed.data.sessionID === sessionID)) refresh()
  })
  const stop = () => {
    abort.abort()
    unpoll()
    unlisten()
  }
  return { refresh, stop }
}

export function readSession<A>(
  context: Plugin.Context,
  sessionID: Accessor<Option.Option<string>>,
  read: (sessionID: string, signal: AbortSignal) => Promise<Option.Option<A>>,
  answers: Answers<A> = {},
): Accessor<Option.Option<A>> {
  const [reading, setReading] = createSignal<Option.Option<A>>(Option.none())
  createEffect(() => {
    const id = sessionID()
    setReading(Option.none<A>())
    if (Option.isNone(id)) return
    const { refresh, stop } = followAnswers(context.data, id.value, Effect.tryPromise((signal) => read(id.value, signal)), answers, setReading)
    onCleanup(stop)
    if (answers.again) createEffect(on(answers.again, refresh, { defer: true }))
  })
  return reading
}
