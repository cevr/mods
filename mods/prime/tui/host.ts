// What the Prime look reads from the host and asks of it, narrowed to what
// its rows use. The components own this contract; opencode/host.ts fills it
// from OpenCode's plugin context, handing the host's values over as they are,
// so every read stays reactive inside a Solid computation.
import type { DockUnits } from "@dotfiles/decider/dock-record"
import type { PaneWorkerView } from "@dotfiles/opencode-pane-agent/worker"
import type { Family } from "@dotfiles/opencode-subagents/family"
import type { LiveFamily } from "@dotfiles/opencode-subagents/solid/reader"
import type { RGBA } from "@opentui/core"
import type { Option } from "effect"
import type { Accessor, JSX } from "solid-js"
import type { AskIndex } from "../ask.ts"
import type { CurrentModel, Usage } from "../chrome.ts"
import type { OpenFold } from "../fold-pin.ts"
import type { Goal } from "../goal.ts"
import type { Jobs } from "../jobs.ts"
import type { PendingItem, WaitingPrompt } from "../pending.ts"
import type { Starting } from "../starting.ts"
import type { UpstreamReading } from "../update.ts"
import type { ShellEntry } from "../shells.ts"
import type { Wakes } from "../wakes.ts"
import type { Message, Part, Session } from "../session.ts"

/** The colours the look draws in: a narrowed copy of the host's resolved theme. */
export type Palette = {
  readonly text: {
    readonly base: RGBA
    readonly muted: RGBA
    readonly faint: RGBA
    /** A list row's text, and the highlighted row's. */
    readonly action: { readonly primary: { readonly base: RGBA; readonly focused: RGBA } }
    readonly feedback: {
      readonly error: { readonly base: RGBA }
      readonly warning: { readonly base: RGBA }
      readonly success: { readonly base: RGBA }
      readonly info: { readonly base: RGBA }
    }
  }
  readonly hue: {
    readonly accent: { readonly 300: RGBA }
    readonly interactive: { readonly 300: RGBA }
  }
  readonly diff: {
    readonly text: { readonly added: RGBA; readonly removed: RGBA }
    readonly background: { readonly added: RGBA; readonly removed: RGBA; readonly context: RGBA }
  }
  readonly border: { readonly base: RGBA }
  /** Prose: a reply's text as the host's Markdown sets it. */
  readonly markdown: { readonly text: RGBA }
  readonly background: {
    readonly base: RGBA
    /** A list row's ground, and the highlighted row's. */
    readonly action: { readonly primary: { readonly base: RGBA; readonly focused: RGBA } }
  }
}

/** Where the reader is in a session's transcript: the input of the host's transcript overlay. */
export type Overlay = {
  readonly sessionID: string
  /** True while the transcript is scrolled away from its newest row. */
  readonly away: boolean
  /** Each mounted message's first row, relative to the viewport's top row (negative: above it). */
  readonly messages: ReadonlyArray<{ readonly messageID: string; readonly row: number }>
  /** Scrolls the transcript so the message's first row is the viewport's top row. */
  readonly reveal: (messageID: string) => void
  /** The open folds that reach into the viewport, measured with `messages` (fold-pin.ts); absent on a host without them. */
  readonly folds?: ReadonlyArray<OpenFold>
}

/** A key the dock binds: what it does, in the host's key syntax (`ctrl+d`); a run that answers false hands the key on. */
export type DockKey = { readonly title: string; readonly bind: string; readonly run: () => void | false }

/**
 * A set of keys the dock binds: on the prompt (`prompt`, below the prompt's
 * own keys and above the session's), or while the dock holds the keys
 * (`dock`, above everything the prompt binds).
 */
export type DockLayer = { readonly where: "prompt" | "dock"; readonly keys: ReadonlyArray<DockKey> }

/** The children a dock read names (dock-steps.ts), and where it says the ledger answered them. */
export interface DockChildren {
  readonly children: Accessor<ReadonlyArray<string>>
  readonly answered: (children: ReadonlyArray<string>) => void
}

export interface Host {
  /** The colours of the theme in use. */
  theme(): Palette
  /** The running OpenCode's version. */
  version(): string
  /** Whether this TUI runs an older build than its service, the newest installed (update.ts `updateAvailable`). */
  update(): boolean
  /** The version of the build the service runs: the newest installed one, none until it answers. */
  installed(): Option.Option<string>
  /** Upstream OpenCode against the installed build, as daily last counted it (update.ts `UpstreamReading`). */
  upstream(): UpstreamReading | undefined
  /** What the TUI waits for before a prompt can go, since when (starting.ts); none once nothing. */
  starting(): Option.Option<Starting>

  // Session data.
  session(sessionID: string): Session | undefined
  sessions(): ReadonlyArray<Session>
  messages(sessionID: string): ReadonlyArray<Message>
  message(sessionID: string, messageID: string): Message | undefined
  part(sessionID: string, messageID: string, partID: string): Part | undefined
  /** The session's prompts read apart from its transcript window (ask.ts AskIndex): empty until a read. Reactive. */
  asks(sessionID: string): AskIndex
  /** Reads the session's first page of prompts, or its next older one; one read at a time, none past the session's start. */
  readAsks(sessionID: string): void
  /** Puts the window's prompts newer than the index's head at its head (ask.ts withLoaded). */
  learnAsks(sessionID: string, loaded: ReadonlyArray<Message>): void
  cost(sessionID: string): number
  status(sessionID: string): "idle" | "running"
  usage(sessionID: string): Usage | undefined
  /** The goal `/goal` set on the session, if any. */
  goal(sessionID: string): Goal | undefined
  /** The session's inbox: what was sent to it that the runner has not taken yet, in the host's order. */
  pending(sessionID: string): ReadonlyArray<PendingItem>
  /** Offers what the host's own pending rows offer for the prompt's kind (pending.ts `pendingActions`). */
  openPending(sessionID: string, prompt: WaitingPrompt): void
  /**
   * The wakes pending and notices unread for the session the accessor names,
   * kept current while the calling component lives; undefined until the
   * first reading, or with no session.
   */
  wakes(sessionID: Accessor<string | undefined>): Accessor<Wakes | undefined>
  /** Cancels one of the session's alarms or monitors, as `wake_cancel` does: why not, or undefined once it went. */
  cancelWake(sessionID: string, id: string): Promise<string | undefined>
  /**
   * The jobs (the wake mod's long commands) of the session the accessor
   * names, running and recently ended, kept current while the calling
   * component lives; none until the first reading, or with no session.
   */
  jobs(sessionID: Accessor<Option.Option<string>>): Accessor<Option.Option<Jobs>>
  /**
   * The units of the root the accessor names, as the host's ledger holds them (the orchestrate plugin's dock RPC):
   * each with its lane and when it landed, or why the ledger does not answer; none until the first reading.
   * Read again too when `again` or the children asked about change.
   */
  dock(sessionID: Accessor<Option.Option<string>>, ask: DockChildren, again: Accessor<ReadonlyArray<string>>): Accessor<Option.Option<DockUnits>>
  /** Stops one of the session's running jobs; its end letter still wakes the session: why not, or none once asked. */
  killJob(sessionID: string, id: string): Promise<Option.Option<string>>
  /** Every session of the session's family. */
  familyIDs(sessionID: string): ReadonlyArray<string>
  /** The session's family as a value, for a read outside a computation: it reads every session. */
  subagents(sessionID: string): Family
  /** The session's family kept while a computation reads it: who works and the rows, each change its own session's work. */
  family(sessionID: string): LiveFamily
  /** The pane-agent workers of the session the accessor names; empty when none or plugin absent. */
  paneAgents(sessionID: Accessor<Option.Option<string>>): Accessor<ReadonlyArray<PaneWorkerView>>
  /** Read the host's persisted transcript for a child in the dock's visible window. */
  syncSubagentMessages(sessionID: string): void
  /** The session's shell commands, from the registry the Jobs tab and the dock's job item read. */
  shellList(sessionID: string): ReadonlyArray<ShellEntry>
  /** The tail of a shell command's output, for its last line; empty when it does not read. */
  shellTail(id: string): Promise<string>

  // The frame.
  /** The model the prompt sends to. */
  model(): CurrentModel | undefined
  /** A directory as the host writes paths: `~/x`. */
  path(directory: string): string
  /** The session on screen, when the route is one. */
  route(): string | undefined
  /** Puts a session on screen. */
  open(sessionID: string): void
  /** Whether the reader has text selected: a drag that selected text is a copy, not a click. */
  selecting(): boolean
  /**
   * Gives the dock under the composer the keys, its caret on the tab `id`'s
   * name: the dock takes the request (`wantedTab`) and says when it did (`tookTab`).
   */
  openTab(id: string): void
  /** The tab `openTab` asked for that the dock has not shown yet. */
  wantedTab(): Option.Option<string>
  /** The dock shows the tab `openTab` asked for. */
  tookTab(): void
  /** Shows a shell command's output in the host's alert dialog. */
  showShell(sessionID: string, id: string): void
  /** Kills a running shell command; its record and output stay. */
  killShell(id: string): void
  /** Interrupts a session's running turn. */
  interrupt(sessionID: string): void
  /** Shows text in the host's alert dialog until the reader closes it. */
  showDetail(title: string, message: string): void
  /** A brief note at the screen's edge, as the host's toasts show. */
  notify(message: string, tone: "info" | "error"): void
  /** Binds the dock's keys, for as long as the calling component lives. */
  dockKeys(layer: Accessor<DockLayer>): void
  /**
   * Holds the keys for the dock while `on` is true, for as long as the calling
   * component lives: the prompt's own keys (send, history, interrupt) rest,
   * and a key the dock does not bind still types in the prompt.
   */
  holdKeys(on: Accessor<boolean>): void
  /** Calls `typed` on each key that types a character, for as long as the calling component lives. */
  onTyped(typed: () => void): void
  /** The first key bound to a keymap command, in the host's words (`ctrl+return`), or undefined when none is. */
  shortcut(commandID: string): string | undefined
  /**
   * The keys of a leader chord waiting for its next key, in the host's words
   * (`ctrl+x`), or none while none waits. Reactive.
   */
  leader(): Option.Option<string>

  /** The host's markdown renderer, for text that reads like the transcript. */
  readonly Markdown: (props: { readonly content: string; readonly streaming?: boolean }) => JSX.Element
  /** The host's code renderer, for source that reads like the transcript's. */
  readonly Code: (props: { readonly content: string; readonly path?: string }) => JSX.Element
  /** The host's spinner glyph, on the renderer's clock, so it turns with every other spinner on screen. */
  readonly Spinner: (props: { readonly color?: RGBA }) => JSX.Element
}
