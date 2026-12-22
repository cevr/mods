// The call log: one JSON line per started, latched or finished subagent and
// per refused call, which a status pane reads. Its key order is the format.
//
// A new subagent's line says what admitted or held it: each pace asked, by
// its answer or by why it failed open, so a start a measured pace admitted
// reads apart from one a broken RPC let through. A follow-up asks no pace.
import { Option } from "effect"
import type { PaceReply } from "./pace.ts"
import type { Reason } from "./role.ts"
import { stepField, type UnitStep } from "./step.ts"
import type { Hold, Status, SubagentFinished, SubagentLatched, SubagentStarted, ToolCallId } from "./tool-call.ts"

/** What one pace said of a new agent, as the log keeps it: its answer, or why it gave none and failed open. */
export type Admission =
  | { readonly ok: boolean; readonly measured: boolean; readonly reason: string }
  | { readonly failOpen: string }

/**
 * The paces asked for a new agent, each only when asked: the pool's (`pace`)
 * and the Codex admission script's (`codex`) on its model.
 */
export interface Asked {
  readonly pace?: PaceReply
  readonly codex?: PaceReply
}

/** One reply as the log keeps it. */
export const admissionOf = (reply: PaceReply): Admission =>
  reply._tag === "FailedOpen" ? { failOpen: reply.why } : { ok: reply.pace.ok, measured: reply.pace.measured, reason: reply.pace.reason }

/** The line's admission fields, in the format's order; none for a call that asked no pace. */
const admissions = (asked: Asked | undefined) => ({
  ...(asked?.pace === undefined ? {} : { pace: admissionOf(asked.pace) }),
  ...(asked?.codex === undefined ? {} : { codex: admissionOf(asked.codex) }),
})

/** A line's admission fields. */
interface Admissions {
  /** The pool's pace on its model. */
  readonly pace?: Admission
  /** The Codex admission on its model. */
  readonly codex?: Admission
}

/** What a start that asked fast says when it runs on a fast mode: the owner's word, carried out. */
export const FAST_AS_ASKED = "fast, as asked"

/** What a start that asked fast says: `fast, as asked` on a fast mode, else that the model it runs on has none. */
export const fastLine = (onFast: boolean, model: Option.Option<string>): string => {
  if (onFast) return FAST_AS_ASKED
  return `fast asked, but ${Option.getOrElse(model, () => "its model")} has no fast mode: it runs standard`
}

/** What a follow-up that did not ask says when its child runs on a fast mode: it keeps the mode it started on. */
export const FAST_AS_STARTED = "fast, as it started"

/** What a follow-up says when its child ran on a fast mode no start runs any more (a Claude one): it runs standard now. */
export const fastOff = (model: string): string => `standard: ${model} is a fast mode, and fast runs on Codex Sol only`

/** What a new start that did not ask fast says when the model it would run on (a parent's, a default, a config's) is a fast mode. */
export const fastNotAsked = (model: string): string => `standard: ${model} is a fast mode, and this start did not ask fast`

/** What a forced start says: an orchestrator's force, and the lines it passes, for this run alone. */
export const FORCED = "forced by its orchestrator: this run passes the pool's spend-evenly lines (the month's and the week's) until it hands back or is stopped; every other hold still holds"

/**
 * What an orchestrator's forced start says when it latched on a hold force never passes (the 5-hour line, a provider's
 * limit, a missing reading, a sign-in, the launch agreement, the Sabbath): the force is kept for its run, and passes
 * the even lines once that hold opens.
 */
export const FORCED_HELD =
  "forced by its orchestrator, and held now by a hold force never passes (below): once it opens, this run passes the pool's spend-evenly lines (the month's and the week's) until it hands back or is stopped"

/** What a worker's force says: it is ignored. */
export const FORCE_IGNORED = "force ignored: only an orchestrator (a root session or the orchestrator agent) may force a start, so this one is paced as any other"

/** A line's `force` field, when its start asked force. */
const forceOf = (force: SubagentStarted["force"]) => Option.match(Option.fromUndefinedOr(force), { onNone: () => ({}), onSome: (said) => ({ force: said }) })

/** A line's `fast` field, when its start said something of fast. */
const fastOf = (fast: SubagentStarted["fast"]) => Option.match(Option.fromUndefinedOr(fast), { onNone: () => ({}), onSome: (said) => ({ fast: said }) })

/** One line of the call log. `asked` is what the model passed; `agent` is what runs. */
export type CallLine =
  | ({
      readonly kind: "call"
      readonly at: string
      readonly sessionID: string
      readonly callID: string
      readonly from: string
      readonly asked?: string
      readonly agent: string
      readonly reason: Reason
      readonly model?: string
      readonly child?: string
      readonly background?: boolean
      readonly description?: string
      /** The unit, run and round it works on, and as which role. */
      readonly step?: UnitStep
      /** A worker asked for this variant (`max`) and runs at its model's default. */
      readonly lowered?: string
      /** It asked fast: `fast, as asked`, or why it runs standard. */
      readonly fast?: string
      /** It asked force: `FORCED`, or `FORCE_IGNORED`. */
      readonly force?: string
    } & Admissions)
  | {
      readonly kind: "done"
      readonly at: string
      readonly sessionID: string
      readonly callID: string
      readonly child?: string
      readonly status: Status
    }
  | ({
      readonly kind: "latched"
      readonly at: string
      readonly sessionID: string
      readonly callID: string
      readonly from: string
      readonly asked?: string
      readonly agent: string
      readonly reason: Reason
      readonly model?: string
      readonly child?: string
      readonly description?: string
      /** The unit, run and round it works on, and as which role. */
      readonly step?: UnitStep
      /** A worker asked for this variant (`max`) and latched at its model's default. */
      readonly lowered?: string
      /** It asked fast: `fast, as asked`, or why it runs standard. */
      readonly fast?: string
      /** It asked force: `FORCED`, or `FORCE_IGNORED`. */
      readonly force?: string
    } & Admissions & {
      readonly hold: Hold
      readonly why: string
      /** ISO 8601: when the hold says it opens. */
      readonly opens: string
    })
  | {
      readonly kind: "denied"
      readonly at: string
      readonly sessionID: string
      readonly callID: string
      readonly tool: string
      readonly why: string
      /** A refused start's agent: what it asked for, else its child's. */
      readonly agent?: string
    }

/** A started subagent's line, at `at` (ISO 8601), with the paces `asked` for it. */
export const started = (event: SubagentStarted, at: string, asked?: Asked): CallLine => ({
  kind: "call",
  at,
  sessionID: event.call.sessionID,
  callID: event.call.callID,
  from: event.from,
  ...(event.asked === undefined ? {} : { asked: event.asked }),
  agent: event.agent,
  reason: event.reason,
  ...(event.model === undefined ? {} : { model: event.model }),
  ...(event.child === undefined ? {} : { child: event.child }),
  ...(event.background === undefined ? {} : { background: event.background }),
  ...(event.description === undefined ? {} : { description: event.description }),
  ...stepField(Option.fromUndefinedOr(event.step)),
  ...(event.lowered === undefined ? {} : { lowered: event.lowered }),
  ...fastOf(event.fast),
  ...forceOf(event.force),
  ...admissions(asked),
})

/** A latched subagent's line: the paces `asked` for it, what holds it, why, and when it opens. */
export const latched = (event: SubagentLatched, at: string, asked?: Asked): CallLine => ({
  kind: "latched",
  at,
  sessionID: event.call.sessionID,
  callID: event.call.callID,
  from: event.from,
  ...(event.asked === undefined ? {} : { asked: event.asked }),
  agent: event.agent,
  reason: event.reason,
  ...(event.model === undefined ? {} : { model: event.model }),
  ...(event.child === undefined ? {} : { child: event.child }),
  ...(event.description === undefined ? {} : { description: event.description }),
  ...stepField(Option.fromUndefinedOr(event.step)),
  ...(event.lowered === undefined ? {} : { lowered: event.lowered }),
  ...fastOf(event.fast),
  ...forceOf(event.force),
  ...admissions(asked),
  hold: event.hold,
  why: event.why,
  opens: new Date(event.opensAt).toISOString(),
})

/** A finished subagent's line. */
export const finished = (event: SubagentFinished, at: string): CallLine => ({
  kind: "done",
  at,
  sessionID: event.call.sessionID,
  callID: event.call.callID,
  ...(event.child === undefined ? {} : { child: event.child }),
  status: event.status,
})

/** A refused call's line: the tool and why it was refused, and a refused start's agent. */
export const denied = (call: ToolCallId, tool: string, why: string, at: string, agent?: string): CallLine => ({
  kind: "denied",
  at,
  sessionID: call.sessionID,
  callID: call.callID,
  tool,
  why,
  ...Option.match(Option.fromUndefinedOr(agent), { onNone: () => ({}), onSome: (each) => ({ agent: each }) }),
})
