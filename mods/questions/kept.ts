// A subagent's blocking ask kept past its kernel cell's wait: the cut keeps the
// `ask_orchestrator` call running as a handle in the wakes plugin's handle
// registry, and the handle's letter tells its end to the asker. The questions
// plugin reads that registry, by its RPC as it defines it here (the questions
// depend on no wake package), to hold the asker until that letter went.
import { Schema } from "effect"

/** The tool whose call blocks its asker (mods/orchestrate/asking.ts `ASK_ORCHESTRATOR`; the questions fence keeps them apart, a test holds them equal). */
export const ASK_ORCHESTRATOR_TOOL = "ask_orchestrator"

/**
 * The tool whose call runs a kernel cell (cmd/kernel/server.ts registers it as `kernel`): the model's own call that
 * a cut ends with the ask kept. A call a cell makes runs with that call's context, so its `execute.after` names the
 * tool it called, and the kept ask's own end (`ask_orchestrator`) must never wait on itself.
 */
export const KERNEL_TOOL = "kernel"

/** The one method of the handle registry's RPC (mods/wake/handle.ts `HANDLES`) the hold calls: a session's handles. */
export const HANDLES_LIST = {
  id: "dotfiles-opencode.wake.handles",
  methods: { list: { input: { type: "object" }, output: { type: "object" } } },
  events: {},
} as const

/** The registry's list as the hold reads it: each handle's tool and phase. */
export const Listed = Schema.Struct({ handles: Schema.Array(Schema.Struct({ tool: Schema.optional(Schema.String), state: Schema.String })) })
export type Listed = typeof Listed.Type

/** A handle's phases (mods/wake/handle.ts `Phase`) before its letter went: running, ended, or its letter on its way. */
const UNTOLD: ReadonlySet<string> = new Set(["Open", "Settled", "Claimed"])

/** Whether the registry's list names a call of `tool` not yet told to its session. */
export const untold = (listed: Listed, tool: string): boolean => listed.handles.some((handle) => handle.tool === tool && UNTOLD.has(handle.state))
