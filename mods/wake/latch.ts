// Latches: a subagent start that orchestrate's pace or the Sabbath holds,
// kept as a wake of its own kind. The latch is the parent's: it lists and
// cancels with the parent's other wakes and survives a restart or downtime
// the way an alarm does. Its child session is made when it latches, with no
// prompt, so the parent's rows show it waiting. At its time the wakes ask the
// opener (orchestrate, over `OPENER`) to decide the start again: still held
// re-latches with the new reason and time, admitted starts the subagent in
// the background, and its answer wakes the parent as any background
// subagent's does. The wakes write the child's `latch` metadata (`Mark`),
// which the subagent rows read; nothing else writes it.
import { Option, Schema, Struct } from "effect"

/** What holds the start: an account's pace, or the Sabbath. */
export const Hold = Schema.Literals(["pace", "sabbath"])
export type Hold = typeof Hold.Type

/** The subagent call as it was routed when it latched, and the call that asked for it. */
export const Ask = Schema.Struct({
  agent: Schema.String,
  description: Schema.String,
  prompt: Schema.String,
  /** `provider/id#variant`, when the call runs on a model of its own. */
  model: Schema.optional(Schema.String),
  /** The agent that made the call. */
  from: Schema.String,
  messageID: Schema.String,
  callID: Schema.String,
})
export type Ask = typeof Ask.Type

/**
 * A start held on the fleet's launch agreement (fleet-hold.ts): since when, when it was last decided so, in which
 * words, the root session above its parent, and when that root was last told.
 */
export const Stuck = Schema.Struct({
  root: Schema.String,
  reason: Schema.String,
  since: Schema.Number,
  lastAt: Schema.Number,
  toldAt: Schema.optionalKey(Schema.Number),
})
export type Stuck = typeof Stuck.Type

export const Latch = Schema.Struct({
  kind: Schema.Literal("latch"),
  /** `w` and six base-36 characters, as every wake's. */
  id: Schema.String,
  /** The parent: the session that asked, whose wakes list it and whom the subagent's answer wakes. */
  sessionID: Schema.String,
  /** The directory whose server arms it. */
  directory: Schema.String,
  /** Epoch ms: when it latched. */
  setAt: Schema.Number,
  /** The child session made for it, not yet prompted. */
  child: Schema.String,
  subagent: Ask,
  hold: Hold,
  /** Why it is held, in the hold's own words. */
  reason: Schema.String,
  /** The pool's code of the hold, when it gave one. */
  reasonCode: Schema.optionalKey(Schema.String),
  /** Held on a silent peer of the launch agreement; none once it is not. */
  stuck: Schema.optionalKey(Stuck),
  /** Epoch ms: when the hold says it opens. The OS backstop is set for it. */
  opensAt: Schema.Number,
  /** Epoch ms: when it is decided again. Wake's minimum delay can put this after `opensAt`. */
  recheckAt: Schema.Number,
  /** The opener's own, kept as it gave it and handed back on each open. */
  context: Schema.Record(Schema.String, Schema.Json),
  /**
   * The opener could not be asked of it since it was last decided: how many times in a row, since when, why the last
   * time, and when it is asked again. None once the opener answers.
   */
  unasked: Schema.optionalKey(Schema.Struct({ count: Schema.Number, since: Schema.Number, why: Schema.String, nextAt: Schema.Number })),
})
export type Latch = typeof Latch.Type

/** The child session's metadata key the wakes keep a latch's state under. */
export const MARK_KEY = "latch"

/**
 * A latched child's state, as its session's metadata carries it under
 * `MARK_KEY`: what holds it, why, when it opens and is rechecked, when it latched, and, once
 * it will not open, when it was cancelled or why it failed. A child that
 * opened carries none.
 */
const Mark = Schema.Struct({
  hold: Hold,
  reason: Schema.String,
  /** The pool's code of the hold, when it gave one. */
  reasonCode: Schema.optionalKey(Schema.String),
  opensAt: Schema.Finite,
  /** Older marks did not carry the decision time. */
  recheckAt: Schema.optionalKey(Schema.Finite),
  at: Schema.Finite,
  cancelledAt: Schema.optional(Schema.Finite),
  failed: Schema.optional(Schema.String),
})
export type Mark = typeof Mark.Type

export const MarkRead = Schema.TaggedUnion({ Readable: { mark: Mark }, Unreadable: {} })
export type MarkRead = typeof MarkRead.Type

const decodeMark = Schema.decodeUnknownOption(Schema.Struct({ [MARK_KEY]: Mark }))
const Unreadable = MarkRead.cases.Unreadable.make({})

/** The sole read of the owner's complete mark; a legacy omission is not corruption. */
export const readMark = (metadata?: { readonly [MARK_KEY]?: unknown }): MarkRead =>
  Option.match(decodeMark(metadata), {
    onNone: () => Unreadable,
    onSome: ({ [MARK_KEY]: mark }): MarkRead => MarkRead.cases.Readable.make({ mark }),
  })

export const markOf = (latch: Latch): Mark => ({
  hold: latch.hold, reason: latch.reason, ...Struct.pick(latch, ["reasonCode"]), opensAt: latch.opensAt, recheckAt: latch.recheckAt, at: latch.setAt,
})

// ── Latching ──

/** What the opener asks the wakes to latch: the parent, the call, the hold and its times, and its own context. */
export const LatchAsk = Schema.Struct({
  sessionID: Schema.String,
  child: Schema.optionalKey(Schema.String),
  subagent: Ask,
  hold: Hold,
  reason: Schema.String,
  reasonCode: Schema.optionalKey(Schema.String),
  opensAt: Schema.Number,
  recheckAt: Schema.Number,
  context: Schema.Record(Schema.String, Schema.Json),
})
export type LatchAsk = typeof LatchAsk.Type

/** What `latch` answers: the latch's id and child, or why the wakes would not keep it. */
export const Latched = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("latched"), id: Schema.String, child: Schema.String }),
  Schema.Struct({ outcome: Schema.Literal("refused"), reason: Schema.String }),
])
export type Latched = typeof Latched.Type

// ── Opening ──

/**
 * What an open decided: `opened` (the subagent started, or had started
 * before), `held` (still held: the new hold, reason and times), or `failed`
 * (it cannot start; `message` says why).
 */
export const Opened = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("opened") }),
  Schema.Struct({ outcome: Schema.Literal("held"), hold: Hold, reason: Schema.String, reasonCode: Schema.optionalKey(Schema.String), opensAt: Schema.Number, recheckAt: Schema.Number }),
  Schema.Struct({ outcome: Schema.Literal("failed"), message: Schema.String }),
])
export type Opened = typeof Opened.Type

/**
 * The opener's RPC, which the wakes call and the opener serves (orchestrate
 * registers it). `open(Latch)`: decide the latched start again and, admitted,
 * start it; answers `Opened`. Opening a child that already started answers
 * `opened` and prompts nothing.
 */
export const OPENER = {
  id: "dotfiles-opencode.wake.opener",
  methods: {
    open: { input: { type: "object" }, output: { type: "object" } },
  },
  events: {},
} as const
