// The plain view the rows read: a session family as the TUI's data shows it,
// narrowed to what a subagent row needs and free of OpenCode's types. A
// caller reads it from the TUI (`opencode/view.ts` reads it from
// `context.data`); a test writes it by hand.

/** A session family: its root and every session under it, in any order. */
export type Family = {
  readonly root: string
  readonly sessions: ReadonlyArray<Session>
}

/** One session of the family, with how the host sees it now. */
export type Session = {
  readonly id: string
  readonly parentID?: string
  readonly title?: string
  /** The agent the session runs as, when the session says. */
  readonly agent?: string
  /**
   * The model it runs on, by id as its latest step says, else as the session says (`claude-opus-5-5`), with
   * `:<variant>` when it runs at one (`claude-opus-5-5:high`); an agy worker's is the model agy reports, else none.
   */
  readonly model?: string
  /** The host's coarse outcome of its last execution segment, not a transcript notice. */
  readonly outcome?: string
  readonly time: {
    readonly created: number
    /** When its current run started. */
    readonly busy?: number
    /** When its last run stopped. */
    readonly idle?: number
    readonly updated?: number
  }
  /** Whether the host runs it now. */
  readonly running: boolean
  /** The host's current inbox still holds a shell completion, not a delivered notice. */
  readonly wakePending?: boolean
  /** The owner-read projection, never a fold kept by this row. */
  readonly execution?: Execution
  readonly lifecycle?: Lifecycle
  /**
   * The shell commands the host's shell registry lists as running for it now
   * (a background one outlives its turn), live like `running`: one the
   * registry no longer lists has ended, notice or not.
   */
  readonly shells: ReadonlyArray<Shell>
  /**
   * Whether `shells` is the registry's answer: true once the host has answered a read of it. An unread registry
   * lists nothing or only what events added since, which is no answer, so until then no shell counts as gone
   * (works.ts `lostShell`).
   */
  readonly shellsRead: boolean
  /**
   * The latch a held start waits on, when the session is a latched child (the
   * wakes' mark in its metadata, mods/wake latch.ts): what holds it, why, when
   * it opens and when it latched (epoch ms), and, once it will not open, when
   * it was cancelled or why it failed.
   */
  readonly latch?: Latch
  /** Its waiting permission requests, each as `action resource`. */
  readonly permissions: ReadonlyArray<string>
  /** Its waiting questions, by title. */
  readonly questions: ReadonlyArray<string>
  readonly messages: ReadonlyArray<Message>
}

/** A running shell command, as the host's shell registry lists it. */
export type Shell = {
  readonly id: string
  readonly command: string
  /** What the call that started it said it does, when it said. */
  readonly description?: string
}

/** A latched child's latch, as its row reads it. */
export type Latch = {
  /** `pace` or `sabbath`. */
  readonly hold: string
  readonly reason: string
  /** The pool's code of the hold, when it gave one (`fleet-unavailable`: a peer of the launch agreement is silent). */
  readonly reasonCode?: string
  readonly opensAt: number
  readonly recheckAt?: number
  readonly at: number
  readonly cancelledAt?: number
  readonly failed?: string
}

export type Execution =
  | { readonly kind: "none"; readonly at?: never }
  | { readonly kind: "failed" | "undetermined"; readonly at: number }

/** One owner-produced display phase. Its clocks and authority belong to its revision. */
export type Lifecycle = {
  readonly kind: "none" | "unknown" | "recovering" | "running" | "blocked" | "latched" | "continuing" | "undetermined" | "failed" | "done" | "cancelled"
  readonly revision: number
  readonly sinceReload: boolean
  readonly at: number
  readonly waitingOn: "Shell" | "Child" | "Wake" | "permission" | "question" | ""
  readonly diagnostic: boolean
}

export type OwnedRow = {
  readonly child: string
  readonly latch?: Latch
  readonly execution?: Execution
  readonly lifecycle?: Lifecycle
}

/**
 * The messages a row reads: an assistant step with its parts, the notice a
 * parent gets when a background subagent stops, and the notice a session
 * gets when one of its background shell commands stops. Other messages are
 * left out.
 */
export type Message =
  | { readonly type: "assistant"; readonly agent?: string; readonly parts: ReadonlyArray<Part> }
  | {
      readonly type: "notice"
      /** The child named by this display-only notice; it may still have work. */
      readonly childID: string
      /** As the host says it: `completed`, `error` or `cancelled`. */
      readonly state: string
      readonly at: number
      /** The notice's body: the subagent's answer, or why it failed. */
      readonly text: string
    }
  | {
      readonly type: "shell"
      /** The background shell that stopped, as its call's result named it. */
      readonly shellID: string
      /** As the host says it: `completed`, `error` or `cancelled`. */
      readonly state: string
      readonly at: number
    }

/** A part of an assistant step: its words (text or reasoning), or a tool call. */
export type Part = Words | Call

/** Words the model wrote or thought, with when, if the data says (the reasoning's end, else its step's). */
export type Words = { readonly type: "words"; readonly text: string; readonly at?: number }

/** The step of a unit a subagent call starts, as its row shows it. */
export type StepShown = { readonly role?: string; readonly unit: string; readonly round: number }

/** A tool call, by the name the model called it. */
export type Call = {
  readonly type: "call"
  readonly tool: string
  readonly status: "streaming" | "running" | "completed" | "error"
  readonly input: Readonly<Record<string, unknown>>
  /** The input's `step`, when it holds one (a subagent call of an orchestrate role). */
  readonly step?: StepShown
  readonly metadata: Readonly<Record<string, unknown>>
  /** A failed call's error message. */
  readonly error?: string
  /** When it started running (else when its input started), if the data says. */
  readonly started?: number
  readonly completed?: number
  /**
   * A kernel call's record of the tools its cell called, in the order they
   * started (mods/kernel/operations.ts). Each one's metadata is the record's
   * brief of its result (an exit code, a subagent's session, a background
   * shell's ID); none carries a time.
   */
  readonly calls?: ReadonlyArray<Call>
}
