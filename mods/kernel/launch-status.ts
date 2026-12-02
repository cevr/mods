import { Schema } from "effect"

/** A launch receipt is not the child's ongoing lifecycle. In particular, a check is not completion. */
/**
 * `held`: the host's subagent tool answered an external agent's start held (the agent's plugin admitted it held:
 * the Sabbath, its quota, its cap), with `held: { reason, until }`. A latched start, never a failure: it runs by
 * itself once the hold opens.
 */
export const LaunchStatus = Schema.Literals(["completed", "running", "latched", "held", "checking", "unknown"])
export type LaunchStatus = typeof LaunchStatus.Type
export const readLaunchStatus = Schema.decodeUnknownOption(LaunchStatus)
