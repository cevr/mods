// How long a cell may hold its session's turn (spec "How a cell ends"): the
// policy's numbers, which the workers (worker/workers.ts) and the plugin's
// options read.
//
// - `WAIT_MS`: the waiting budget of one cell, the time its tool calls are in
//   flight, 2 minutes in all (the owner, 2026-11-26).
// - `ASK_MS`: in `interrupt` mode the waiting clock stands still while one of
//   the session's permission asks is open, for at most this long; then the
//   cell returns, cut `asking`.
// - `GRACE_MS`: how long the worker has to answer a cut request before its
//   process is killed (risk 6: set by the measurement in the lane's state).
// - `AT_BOUND`: what a cut does with the calls still in flight. `detach`, the
//   default, keeps each running as a handle whose end wakes the session, so no
//   call stalls the session past its bound and none is lost. HL1c holds what
//   the fork lets a plugin see: the owner's stop of an idle session publishes
//   nothing (sim/host-laws.ts `LAW.idleStop`), so a kept call outlives that
//   stop until `tools.handles.cancel` or its own end. `interrupt` stops each
//   call at the bound instead.
// - `TICK_MS`: how often the waiting clock reads whether an ask is open, while
//   a cell's calls wait and only then.

// - `takesEnd`: a call that waits on other work's end, so the host sends no notice of that end while it is under way.
//   Stopped, it hands the end back, and the notice comes.
import { Schema } from "effect"

export const WAIT_MS = 120_000
export const ASK_MS = 600_000
export const GRACE_MS = 1_000
export const TICK_MS = 25

/** What a cut does with a call still in flight: keep it running as a handle, or stop it and say it may have run. */
export type AtBound = "detach" | "interrupt"
export const AT_BOUND: AtBound = "detach"

const isWait = Schema.is(Schema.Struct({ action: Schema.Literal("wait") }))
/** Whether the call takes another work's end on itself: the shell tool's `wait`, or the host's own `wait` on background work. */
export const takesEnd = (call: { readonly name: string; readonly input: Schema.Json }): boolean => call.name === "wait" || (call.name === "shell" && isWait(call.input))
