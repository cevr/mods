/**
 * `tools.handles.handle(id)` and `tools.handles.list()` in a cell (kernel-never-stalls row 6): live handles of every
 * kind, one shape (handle-laws.ts): a call's `h_…` (call-handle.ts), a shell's `sh_…` (shell-handle.ts), a
 * subagent's `ses_…` (subagent-handle.ts). Each kind is listed only where its tool is offered to the cell.
 *
 * It runs in the worker.
 *
 * @module
 */
import { Effect, Option, Predicate } from "effect"
import type { Json } from "../frame.ts"
import { callHandleOf, listCalls, NoHandle, type CallHandle, type CallHandles } from "./call-handle.ts"
import { handleOf, listShells, type CallShell, type ShellHandle } from "./shell-handle.ts"
import { listSubagents, subagentHandleOf, type CallTool, type SubagentHandle } from "./subagent-handle.ts"

/** A live handle of any kind. */
export type AnyHandle = CallHandle | ShellHandle | SubagentHandle

/** How the cell reaches each kind's tool, and whether a tool is offered to it. */
export interface HandleTools {
  readonly handles: CallHandles
  readonly shell: CallShell
  readonly tool: CallTool
  readonly offered: (id: string) => boolean
}

/** The `tools.handles` functions beside its tools: `handle(id)` builds a live handle again, `list()` gives each as one. */
export const handlesOf = ({ handles, shell, tool, offered }: HandleTools) => {
  /** One kind's handles, where its tool is offered; none where it is not. */
  const kind = <A extends AnyHandle>(id: string, list: () => Promise<ReadonlyArray<A>>): Effect.Effect<ReadonlyArray<AnyHandle>, Error> => {
    if (!offered(id)) return Effect.succeed([])
    return Effect.tryPromise({ try: list, catch: (cause) => Option.getOrElse(Option.filter(Option.some(cause), Predicate.isError), () => new NoHandle(String(cause))) })
  }
  return {
    handle: (id: Json): Promise<AnyHandle> => {
      if (!Predicate.isString(id)) return Effect.runPromise(Effect.fail(new NoHandle("tools.handles.handle takes a handle's id: h_…, sh_… or ses_…")))
      if (id.startsWith("sh_")) return handleOf(id, shell)
      if (id.startsWith("ses_")) return subagentHandleOf(id, tool)
      return callHandleOf(id, handles)
    },
    list: (): Promise<ReadonlyArray<AnyHandle>> =>
      Effect.runPromise(
        Effect.all([kind("handles.list", () => listCalls(handles)), kind("shell", () => listShells(shell)), kind("subagents", () => listSubagents(tool))]).pipe(
          Effect.map((kinds) => kinds.flat()),
        ),
      ),
  }
}
