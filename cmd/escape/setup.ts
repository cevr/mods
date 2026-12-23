/**
 * The escape plugin's setup, over the parts of the TUI plugin context it uses,
 * so the seam test can run it on a stand-in host. It adds one keymap layer
 * on Escape. In the base mode, above the host's own `session.interrupt` and
 * below the composer's own Escape layers (shell mode, the sidebar, a plugin
 * panel), it reads the session on screen (`opencode/view.ts`), decides
 * (`escape.ts`) and acts: a take-back of a sent prompt runs the host's
 * `session.undo`, which interrupts, waits, reverts and puts the prompt back in
 * the composer; a pending prompt comes back with every other waiting one
 * through the fork's `ui.composer.takeBack` (`take.ts`), the run it waited
 * behind interrupted once the take-back is answered; an interrupt goes through the client. A refused
 * interrupt, or a turn not stopped (or a prompt still queued) STOP_MS after
 * the press, is a toast, so a press the server never answers is never
 * silent; the next turn a resume or a sent prompt starts is not the stopped
 * one. It adds nothing in the composer mode: an open panel (the Subagents
 * picker, a plugin tab) owns Escape and only puts
 * itself away, so the prompt under it can message the subagent; the next
 * Escape, with nothing open, goes back to the parent (the host's
 * `session.parent`) and never interrupts the subagent. Anything Escape means
 * nothing to falls through to the host.
 *
 * A second layer, in the base mode above the composer's own Ctrl+Enter (a
 * newline), adds Ctrl+Enter: interrupt the turn and send what waits
 * (`send.ts`), in a subagent's view too. A draft goes to the queue through the host's own
 * `prompt.queue` (attachments and all), the turn is interrupted once that
 * prompt is in the inbox, and the waiting prompts go out as `plan` orders;
 * on an idle session it is the host's `prompt.submit`, as Enter.
 *
 * A third layer, above the composer's own history layer, adds Up while prompts
 * wait in the session's inbox: on the composer's first row, where the host's
 * Up would walk the history, it takes every waiting prompt back into the
 * composer, oldest first, joined by a newline, after the draft; nothing is
 * sent. With nothing waiting, or off the first row, Up is the host's.
 */
import * as TuiClock from "@dotfiles/decider/tui-clock"
import { decide, DEFAULT_GRACE_MS, hung, STOP_MS, type Taking } from "@dotfiles/opencode-escape/escape"
import { read, waiting, type Editor, type Reads, type Route } from "@dotfiles/opencode-escape/opencode/view"
import { decideSend, plan, SEND_COMMAND, SEND_FALLBACK, SEND_KEY, type Waiting } from "@dotfiles/opencode-escape/send"
import { firstRow, left, SEPARATOR } from "@dotfiles/opencode-escape/take"
import { HANDLES } from "@dotfiles/opencode-wake/handle"
import { Option, Schema } from "effect"

/** The plugin's options: `grace`, the milliseconds after a send during which Escape takes the prompt back (0: never). */
export const Options = Schema.Struct({
  grace: Schema.optional(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
})

/** The keymap layer shape the plugin registers, as far as it uses it. */
export interface Layer {
  readonly mode?: string
  readonly priority?: number
  readonly enabled?: () => boolean
  readonly commands: ReadonlyArray<{
    readonly id?: string
    readonly title: string
    readonly group: string
    readonly bind: string
    readonly run: () => void | false
  }>
}

/** The host's event that a prompt reached a session's inbox, as far as the plugin reads it. */
export interface Enqueued {
  readonly data: { readonly sessionID: string; readonly inboxID: string; readonly item: { readonly type: string } }
}

/** The host's events that a session's turn ended: it finished, failed or was interrupted. */
export const ENDED = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"] as const

/** One of the `ENDED` events, as far as the plugin reads it. */
export interface Ended {
  readonly data: { readonly sessionID: string }
}

/** The host's events the plugin hears, by type. */
export type Events = { readonly "session.inbox.enqueued": Enqueued } & { readonly [Type in (typeof ENDED)[number]]: Ended }

/**
 * Where the focused text editor's cursor sits (the composer whenever a key reaches the base mode on a session), as
 * far as Up reads it; OpenTUI's `EditBufferRenderable` satisfies it.
 */
export interface Cursor {
  readonly scrollY: number
  readonly visualCursor: { readonly visualRow: number }
}

/** The parts of the TUI plugin context the plugin uses; `Plugin.Context` satisfies it. */
export interface Host {
  /** Where the TUI stands, as Prime's own asks to the wakes name it. */
  readonly location?: { readonly directory: string }
  readonly options: Readonly<Record<string, unknown>>
  readonly data: Reads & { on<Type extends keyof Events>(type: Type, handler: (event: Events[Type]) => void): () => void }
  readonly renderer: { readonly currentFocusedEditor: Editor<Cursor> }
  readonly client: {
    readonly rpc: (rpc: typeof HANDLES) => { stopped(input: { sessionID: string }, options: { location?: Host["location"] }): Promise<StoppedAnswer> }
    readonly session: {
      interrupt(input: { sessionID: string; resume?: boolean }): Promise<unknown>
      readonly inbox: { update(input: { sessionID: string; inboxID: string; delivery: "steer" | "queue" }): Promise<unknown> }
    }
  }
  readonly keymap: { layer(factory: () => Layer): void; dispatch(id: string): void }
  readonly ui: {
    readonly router: { current(): Route }
    readonly toast: { show(input: { message: string; variant: "info" | "success" | "warning" | "error"; duration?: number }): void }
    /** The fork's take-back of pending prompts into the composer, attachments and all (packages/tui/src/prompt/take-back.ts). */
    readonly composer: {
      takeBack(input: { sessionID: string; inboxIDs: ReadonlyArray<string>; separator?: string }): Promise<{ readonly left: ReadonlyArray<string> }>
    }
  }
}

/** The host command that takes the newest prompt back: interrupt, wait, revert and restore, or pull a pending one. */
export const UNDO = "session.undo"
/** The host command Enter runs: send the composer (a steer while the session runs). */
export const SUBMIT = "prompt.submit"
/** The host command leader+Enter runs: send the composer to the queue, for after the turn. */
export const QUEUE = "prompt.queue"
/** The id of the plugin's Up command, which takes the waiting prompts back into the composer. */
export const TAKE_COMMAND = "dotfiles.escape.take"
/** The host command that shows a subagent's parent session (↑ past the first row). */
export const PARENT = "session.parent"

/** The time the plugin reads and the timer it sets; a test supplies its own. */
export interface Clock {
  now(): number
  after(ms: number, run: () => void): void
}

/** The TUI clock (decider/tui-clock.ts), read at each call, so a harness that installs one holds this plugin too. */
const realClock: Clock = { now: () => TuiClock.now(), after: (ms, run) => void TuiClock.once(ms, run) }

/** The toast when the session still runs STOP_MS after `key` asked it to stop. */
export const notStopped = (key: string) => `Still running ${STOP_MS / 1000} s after ${key}: the server has not stopped it (is it reachable?)`
/** The toast when the session still runs STOP_MS after an Escape asked it to stop. */
export const NOT_STOPPED = notStopped("Escape")
/** The toast when a pending prompt is still in the inbox STOP_MS after an Escape took it back. */
export const NOT_TAKEN = `Still queued ${STOP_MS / 1000} s after Escape: the server has not taken the prompt back (is it reachable?)`
/** The toast for an Escape while the take-back it repeats is still settling. */
export const SETTLING = "Still taking the prompt back"
/** The toast when Ctrl+Enter's draft never reached the inbox (the host refused to queue it, or the server did not answer): nothing was interrupted. */
export const NOT_QUEUED = "Not interrupted: the prompt did not reach the queue"
/** The toast for a Ctrl+Enter while the one before it is still sending. */
export const SENDING = "Still sending the queued prompts"

/** The toast when Escape on an idle session stopped what its cells still ran. */
export const stoppedCells = (count: number) => {
  if (count === 1) return "Stopped 1 running cell"
  return `Stopped ${count} running cells`
}
const decodeStopped = Schema.decodeUnknownOption(Schema.Struct({ ids: Schema.Array(Schema.String) }))
/** The answer as the client hands it over: unread. */
type StoppedAnswer = Parameters<typeof decodeStopped>[0]
/** A plugin call's refusal, as the client rejects with it. */
const decodeRefusal = Schema.decodeUnknownOption(Schema.Struct({ type: Schema.String, message: Schema.String }))
const UNAVAILABLE = "rpc.unavailable"

export const setup = (host: Host, clock: Clock = realClock) => {
  const grace = Schema.decodeUnknownSync(Options)(host.options).grace ?? DEFAULT_GRACE_MS
  let taking: Taking | undefined
  const toast = (message: string, variant: "info" | "warning" | "error") => host.ui.toast.show({ message, variant, duration: 5_000 })
  const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
  const running = (sessionID: string) => host.data.session.status(sessionID) === "running"
  const pending = (sessionID: string, messageID: string) => host.data.session.pending.list(sessionID).some((item) => item.id === messageID)

  /**
   * Watches the turn `sessionID` runs now, and runs `report` when it has not
   * stopped STOP_MS later (`hung`): the server never said it ended and the
   * session still runs. The next turn, which a resume or a sent prompt starts
   * at once, is not the one watched.
   */
  const watch = (sessionID: string, report: () => void) => {
    let ended = false
    const offs = ENDED.map((type) =>
      host.data.on(type, (event) => {
        if (event.data.sessionID === sessionID) ended = true
      }),
    )
    clock.after(STOP_MS, () => {
      for (const off of offs) off()
      if (hung({ ended, running: running(sessionID) })) report()
    })
  }

  /**
   * Interrupts `sessionID`; a refusal says why, and a turn not stopped
   * STOP_MS later says the server has not stopped it. Resolves whether the
   * server took the interrupt.
   */
  const interrupt = (sessionID: string, resume: boolean, key = "Escape") => {
    let refused = false
    // Before the call: the turn may end before the server's answer arrives.
    watch(sessionID, () => {
      if (!refused) toast(notStopped(key), "error")
    })
    return host.client.session.interrupt({ sessionID, resume }).then(
      () => true,
      (error: unknown) => {
        refused = true
        toast(`Could not interrupt: ${errorText(error)}`, "error")
        return false
      },
    )
  }

  /**
   * Takes every prompt still waiting in `sessionID`'s inbox, oldest first, back into the composer as one prompt,
   * the texts joined by a newline, attachments and all, after what the composer holds; one the server did not give
   * back (sent meanwhile, or no answer) is a toast. Resolves once the server answered.
   */
  const takeAll = (sessionID: string) =>
    host.ui.composer
      .takeBack({ sessionID, inboxIDs: waiting(host.data, sessionID).map((item) => item.id), separator: SEPARATOR })
      .then(
        (result) => {
          if (result.left.length > 0) toast(left(result.left.length), "warning")
        },
        (error: unknown) => toast(`Could not take the waiting prompts back: ${errorText(error)}`, "error"),
      )

  /** Up on the composer's first row of a session with prompts waiting: they all come back to the composer (takeAll). */
  const up = () => {
    const route = host.ui.router.current()
    const composer = host.renderer.currentFocusedEditor
    if (!("sessionID" in route) || route.type !== "session" || !composer) return false
    if (waiting(host.data, route.sessionID).length === 0 || !firstRow(composer)) return false
    void takeAll(route.sessionID)
  }

  /**
   * Stops the kernel cells of an idle session, as an interrupt of its turn stops them: the host has no turn to
   * interrupt, so the wakes are asked (`HANDLES.stopped`). Says so when any ran; a server without the wakes has none.
   */
  const stopCells = (sessionID: string) =>
    void host.client
      .rpc(HANDLES)
      .stopped({ sessionID }, { location: host.location })
      .then(
        (answer) => {
          const stopped = Option.match(decodeStopped(answer), { onNone: () => 0, onSome: ({ ids }) => ids.length })
          if (stopped > 0) toast(stoppedCells(stopped), "info")
        },
        (error) => {
          // No plugin serves the ask: no cell of this server runs on.
          const refused = decodeRefusal(error)
          if (Option.exists(refused, ({ type }) => type === UNAVAILABLE)) return
          toast(`Could not stop the session's running cells: ${Option.match(refused, { onNone: () => errorText(error), onSome: ({ message }) => message })}`, "error")
        },
      )

  const escape = () => {
    const at = clock.now()
    const action = decide(read(host.data, host.ui.router.current(), host.renderer.currentFocusedEditor), { now: at, grace, taking })
    switch (action._tag) {
      case "Pass":
        return false
      case "StopCells":
        stopCells(action.sessionID)
        return false
      case "Settling":
        toast(SETTLING, "info")
        return
      case "Interrupt":
        void interrupt(action.sessionID, true)
        return
      case "Parent":
        // The host's own ↑ past the first row: the subagent keeps running, and what was sent to it still reaches it.
        host.keymap.dispatch(PARENT)
        return
      case "TakeBack": {
        taking = { messageID: action.messageID, at }
        const { sessionID } = action
        // A pending prompt comes back with every other waiting one, as Up takes them (takeAll). The host's undo puts a
        // sent one back: it interrupts, waits, and reverts. Its own failures are its toasts; a hang is ours below.
        if (!action.pending) host.keymap.dispatch(UNDO)
        if (action.pending) {
          // A pending prompt waited behind a run: stop that too, without resuming the inbox, and only once the
          // take-back is answered. A stop ahead of it settles the turn while a prompt sent just before the press is
          // still on its way; its admission then rings for a new turn, which delivers it before its cancel.
          const taken = takeAll(sessionID)
          if (action.stop) void taken.then(() => interrupt(sessionID, false))
          clock.after(STOP_MS, () => {
            if (pending(sessionID, action.messageID)) toast(NOT_TAKEN, "error")
          })
        } else watch(sessionID, () => toast(NOT_STOPPED, "error"))
        // A revert restores files, not what a shell command did outside them.
        if (action.ranShell && !action.pending) toast("Cancelled; shell commands it ran are not undone", "warning")
        return
      }
    }
  }

  /**
   * Sends the composer to the session's queue through the host's own
   * `prompt.queue`, and resolves the id of the prompt it put in the inbox
   * once the server has admitted it, or undefined when none arrives within
   * STOP_MS (the host refused it with a toast of its own, or the server did
   * not answer).
   */
  const queueDraft = (sessionID: string) =>
    new Promise<string | undefined>((resolve) => {
      const before = new Set(host.data.session.pending.list(sessionID).map((item) => item.id))
      let settled = false
      let off = () => {}
      const settle = (id: string | undefined) => {
        if (settled) return
        settled = true
        off()
        resolve(id)
      }
      off = host.data.on("session.inbox.enqueued", (event) => {
        const { data } = event
        if (data.sessionID === sessionID && data.item.type === "user" && !before.has(data.inboxID)) settle(data.inboxID)
      })
      host.keymap.dispatch(QUEUE)
      clock.after(STOP_MS, () => settle(undefined))
    })

  /** Moves one waiting prompt to the steers; a refusal for a prompt still waiting says why, one the session already took is no news. */
  const promote = (sessionID: string, inboxID: string) =>
    host.client.session.inbox.update({ sessionID, inboxID, delivery: "steer" }).catch((error: unknown) => {
      if (pending(sessionID, inboxID)) toast(`Could not send a queued prompt: ${errorText(error)}`, "error")
    })

  /** Ctrl+Enter on a busy session: the draft to the queue, then the interrupt, then the waiting prompts out (send.ts `plan`). */
  const interruptSend = async (sessionID: string, draft: boolean) => {
    const prompts: Array<Waiting> = [...waiting(host.data, sessionID)]
    if (draft) {
      const id = await queueDraft(sessionID)
      if (id === undefined) return toast(NOT_QUEUED, "warning")
      // The host's data may take the same event after this plugin: the draft is known queued, whatever the list says yet.
      if (!prompts.some((item) => item.id === id)) prompts.push({ id, delivery: "queue" })
    }
    const order = plan(prompts)
    if (!(await interrupt(sessionID, order.resume, "Ctrl+Enter"))) return
    // The server has taken the interrupt: the stopping turn takes no new work, and each move rings for the turn after
    // it, which starts once the stopping one settles and takes every steer then waiting. One at a time keeps the order.
    for (const inboxID of order.promote) await promote(sessionID, inboxID)
  }

  let sending = false
  const send = () => {
    const view = read(host.data, host.ui.router.current(), host.renderer.currentFocusedEditor)
    const action = decideSend(view, view === undefined ? [] : waiting(host.data, view.sessionID))
    switch (action._tag) {
      case "Pass":
        return false
      case "Nothing":
        return
      case "Submit":
        host.keymap.dispatch(SUBMIT)
        return
      case "InterruptSend":
        if (sending) return toast(SENDING, "info")
        sending = true
        void interruptSend(action.sessionID, action.draft).finally(() => {
          sending = false
        })
        return
    }
  }

  // Priority 1 is the composer's: above the host's session.interrupt (0); the composer's own Escape layers (shell mode)
  // and a focused plugin panel's, registered later at the same priority, still come first. Nothing in another mode: an
  // open panel (the composer panel, a dialog, a form) pushes its own mode and owns Escape, which puts it away.
  host.keymap.layer(() => ({
    priority: 1,
    commands: [{ title: "Take back or interrupt", group: "Session", bind: "escape", run: escape }],
  }))
  // Up, above the composer's own history layer (priority 1): only while prompts wait, and only on the first row, where
  // the host's Up would go to history; elsewhere, and with nothing waiting, it falls through to the host.
  host.keymap.layer(() => ({
    priority: 2,
    enabled: () => {
      const route = host.ui.router.current()
      return "sessionID" in route && route.type === "session" && waiting(host.data, route.sessionID).length > 0
    },
    commands: [{ id: TAKE_COMMAND, title: "Take the waiting prompts back", group: "Prompt", bind: "up", run: up }],
  }))
  // Ctrl+Enter, above the composer's own (a newline, the managed textarea's layer at 0), and leader+F for a terminal
  // that sends Ctrl+Enter as Enter; an id so a hint can name its key.
  host.keymap.layer(() => ({
    priority: 1,
    commands: [{ id: SEND_COMMAND, title: "Interrupt and send", group: "Session", bind: `${SEND_KEY},${SEND_FALLBACK}`, run: send }],
  }))
}
