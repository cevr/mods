// Start gate for agy panes and workers. The orchestrator's pane helper calls
// `checkStartGate` (pure) or the pool's `antigravity` tool/RPC (`action: "gate"`)
// before starting or resuming an agy pane or worker:
// - If the model's quota group is limited by a limit a pane printed (from any
//   host, in the merged record) -> Held with a finite retryAt (> now).
// - For Gemini, how many may run is the agy logins' width (logins.ts
//   `loginWidth`, worth.ts `widthOf`): the Gemini agents RUNNING across hosts
//   (this host's busy set plus each peer's last reported one while its report
//   is within BUSY_FRESH_MS = 10 min) against the sum of what each login admits
//   under its pace line. No count is written: a login whose start's worth is
//   unknown admits one at a time under its line; a held login (never read,
//   stale, signed out) admits none.
// - The gate always answers Admitted ("start") or Held ("hold until <finite time>").
// Pure: no clock, no I/O.
import { Option, Schema } from "effect"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import { BUSY_FRESH_MS } from "../fleet.ts"
import { FORCED_WEEK } from "../pace.ts"
import { ID } from "./data.ts"
import { type MergedRecord, openDecisionAt, OpenStatus, resolveGroup } from "./fleet.ts"
import type { LoginWidth } from "./logins.ts"
import { GEMINI } from "./quota.ts"
import { Answer } from "./state.ts"
import { openDecisionText } from "./text.ts"

/** Provider prefix recorded in the fleet's busy set for running Gemini panes/workers. */
export const GEMINI_START_PREFIX = "antigravity:gemini"

/** When a held start is decided again: the logins' readings and spends move at most this often. */
export const WIDTH_RECHECK_MS = 2 * 60_000

/** What a forced start's answer says when its force moved nothing here: its run is forced, and the week's even line will not hold it. */
export const FORCED_RUN = "its run is forced by its orchestrator: the week's even line does not hold it"

/**
 * Whether the start of session `paneId` is one its orchestrator forced: the fleet's forced runs (fleet.ts `ForcedRun`,
 * session -> the pool it is forced on) name its session on Antigravity. A run forced on another pool forces nothing here.
 */
export const forcedSession = (forced: Option.Option<Readonly<Record<string, string>>>, paneId: Option.Option<string>): boolean =>
  Option.exists(Option.all([forced, paneId]), ([runs, session]) => Object.hasOwn(runs, session) && runs[session] === ID)

/** Provider string recorded in the fleet's busy set for one running Gemini agent. */
export const geminiStartProvider = (agent?: string): string =>
  Option.match(
    Option.filter(Option.map(Option.fromUndefinedOr(agent), (name) => name.trim()), (name) => name !== ""),
    { onNone: () => GEMINI_START_PREFIX, onSome: (name) => `${GEMINI_START_PREFIX}:${name}` },
  )

/** Whether a busy/start provider token represents a running Gemini Antigravity agent. */
export const isGeminiStart = (providerID: string): boolean =>
  providerID === GEMINI_START_PREFIX ||
  providerID.startsWith(`${GEMINI_START_PREFIX}:`) ||
  Option.contains(resolveGroup(providerID), GEMINI)

/** The agent name carried by a Gemini busy token, if any. */
export const agentOfGeminiStart = (providerID: string): Option.Option<string> =>
  Option.map(
    Option.liftPredicate(providerID, (id) => id.startsWith(`${GEMINI_START_PREFIX}:`)),
    (id) => id.slice(GEMINI_START_PREFIX.length + 1),
  )

/** One peer host's last reported busy set and when its report was seen (local clock). */
export interface PeerBusy {
  readonly host: string
  readonly busy: ReadonlyArray<string>
  readonly seenAt: number
}

export interface GateQuery {
  readonly model?: string
  readonly group?: string
  readonly agent?: string
  readonly paneId?: string
  readonly resume?: boolean
}

export const GateDecision = Schema.TaggedUnion({
  Admitted: {
    group: Schema.String,
    measured: Schema.Boolean,
    /** Its orchestrator forced it: what the force moved (`FORCED_WEEK` and the hold it passed), else `FORCED_RUN`. */
    forced: Schema.optionalKey(Schema.String),
    answer: Answer,
    geminiFleetCount: Schema.Finite,
    geminiAgentCount: Schema.Finite,
  },
  Held: {
    group: Schema.String,
    // `gemini-cap-fleet` and `gemini-cap-agent` are no longer given; still read, as an older host's answer says them.
    why: Schema.Literals(["limited", "width", "gemini-cap-fleet", "gemini-cap-agent"]),
    retryAt: Schema.Finite,
    reason: Schema.String,
    answer: Answer,
    geminiFleetCount: Schema.Finite,
    geminiAgentCount: Schema.Finite,
  },
})
export type GateDecision = typeof GateDecision.Type

const isGeminiGroup = (group: string): boolean => group === GEMINI || group.startsWith(`${GEMINI}-`)

/**
 * Start gate for starting or resuming an agy pane or worker:
 * 1. The model/group's merged Antigravity status: limited by a pane's limit -> Held with finite reset/retry time.
 * 2. For Gemini: admitted while the agents running across hosts are fewer than the logins' width.
 */
export const checkStartGate = (input: {
  readonly merged: MergedRecord
  readonly ownBusy: ReadonlyArray<string>
  readonly peerBusy: ReadonlyArray<PeerBusy>
  readonly busyFreshMs?: number
  /** What each agy login admits now; none when no agy login is on this host (not tracked: Gemini starts run unpaced). */
  readonly logins: Option.Option<ReadonlyArray<LoginWidth>>
  readonly now: number
  readonly query: GateQuery
  /** Its orchestrator forced this start (`forcedSession`): each login admits its `forced` width, the week paced at its hold line. */
  readonly forced?: boolean
}): GateDecision => {
  const forced = input.forced === true
  const busyFreshMs = Option.getOrElse(Option.fromUndefinedOr(input.busyFreshMs), () => BUSY_FRESH_MS)
  const rawTarget = Option.orElse(Option.fromUndefinedOr(input.query.group), () => Option.fromUndefinedOr(input.query.model))
  const group = Option.getOrElse(
    Option.map(rawTarget, (name) => Option.getOrElse(resolveGroup(name), () => name)),
    () => GEMINI,
  )

  const ownGemini = input.ownBusy.filter(isGeminiStart)
  const freshPeers = input.peerBusy.filter((peer) => peer.seenAt > input.now - busyFreshMs)
  const fleetGemini = [...ownGemini, ...freshPeers.flatMap((peer) => peer.busy.filter(isGeminiStart))]
  const agent = Option.filter(Option.map(Option.fromUndefinedOr(input.query.agent), (name) => name.trim()), (name) => name !== "")
  const agentGemini = Option.match(agent, {
    onSome: (named) => fleetGemini.filter((entry) => Option.contains(agentOfGeminiStart(entry), named)),
    onNone: () => ownGemini,
  })
  const geminiFleetCount = fleetGemini.length
  const geminiAgentCount = agentGemini.length

  const status = openDecisionAt(input.merged, input.now, group)
  if (status._tag === "NotNow") {
    return GateDecision.cases.Held.make({
      group,
      why: "limited",
      retryAt: status.until,
      reason: `antigravity ${group} is ${openDecisionText(status)}`,
      answer: status.answer,
      geminiFleetCount,
      geminiAgentCount,
    })
  }

  // No agy login on this host: Antigravity is not tracked here, and a Gemini start runs unpaced (as today).
  const widthOf = (logins: ReadonlyArray<LoginWidth>, own: boolean) => logins.reduce((sum, login) => sum + Option.getOrElse(Option.filter(Option.fromUndefinedOr(login.forced), () => own), () => login.width), 0)
  const fullAt = (own: boolean) => Option.filter(input.logins, (logins) => isGeminiGroup(group) && geminiFleetCount >= widthOf(logins, own))
  const words = (logins: ReadonlyArray<LoginWidth>) => `gemini: ${geminiFleetCount} running across hosts, the agy logins admit ${widthOf(logins, false)} now (${logins.map((login) => login.text).join("; ")})`
  const full = fullAt(forced)
  if (Option.isSome(full)) {
    const retryAt = input.now + WIDTH_RECHECK_MS
    const width = widthOf(full.value, forced)
    const said = Option.match(Option.liftPredicate(forced, Boolean), {
      onNone: () => words(full.value),
      onSome: () => `gemini: ${geminiFleetCount} running across hosts, the agy logins admit ${width} now to a start its orchestrator forced, the week paced at its hold line (${full.value.map((login) => login.text).join("; ")})`,
    })
    return GateDecision.cases.Held.make({
      group,
      why: "width",
      retryAt,
      reason: `${said}; retry at ${formatNotificationTime(retryAt)}`,
      answer: status.answer,
      geminiFleetCount,
      geminiAgentCount,
    })
  }

  // Forced: what the force moved, in FORCED_WEEK's words with the hold it passed; else that the run is forced.
  const passed = Option.filter(fullAt(false), () => forced)
  const said = Option.match(passed, { onNone: () => Option.liftPredicate(FORCED_RUN, () => forced), onSome: (logins) => Option.some(`${FORCED_WEEK} (${words(logins)})`) })
  return GateDecision.cases.Admitted.make({
    group,
    measured: status.measured,
    answer: status.answer,
    geminiFleetCount,
    geminiAgentCount,
    ...Option.match(said, { onNone: () => ({}), onSome: (words) => ({ forced: words }) }),
  })
}

/** Whether a decision holds a start for want of room while a login's reading is too old to count its room: a new reading may open it. */
export const heldOnOldReading = (decision: GateDecision, logins: Option.Option<ReadonlyArray<LoginWidth>>): boolean =>
  decision._tag === "Held" && decision.why === "width" && Option.exists(logins, (some) => some.some((login) => login.stale === true))

/** A held decision whose asker began the read that renews its logins' readings: its reason says so, and when to ask again. */
export const renewing = (decision: GateDecision): GateDecision =>
  GateDecision.match(decision, {
    Admitted: (admitted): GateDecision => admitted,
    Held: (held): GateDecision => ({ ...held, reason: `${held.reason}; a usage read has begun: ask again at ${formatNotificationTime(held.retryAt)}` }),
  })

/** Concise human-readable gate decision for the tool and RPC. */
export const gateText = (decision: GateDecision): string =>
  GateDecision.match(decision, {
    Admitted: ({ group, measured, answer, geminiFleetCount, forced }) =>
      `admitted (${group}): ${openDecisionText(OpenStatus.cases.Now.make({ measured, answer }))} · gemini running ${geminiFleetCount}${Option.match(Option.fromUndefinedOr(forced), { onNone: () => "", onSome: (words) => ` · ${words}` })}`,
    Held: ({ group, reason, retryAt }) => `held (${group}) until ${formatNotificationTime(retryAt)}: ${reason}`,
  })
