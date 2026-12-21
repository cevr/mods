// The untold ends (../ends.ts) over the host. A shell call's `execute.after` stamps the end it took on its result, a
// cell's inner calls included (the registry runs them through the same hooks); `experimental.idle`, which runs once the
// model's work is over and before the session goes idle, tells each end no request read. A message admitted there is
// read in the same execution, so a subagent does not report to its parent on a shell it never saw end.
//
// A `wait` or `kill` of a shell that had already ended takes nothing: the host's own notice tells that end. The shells
// known to have ended (`shell.exited`, until `shell.deleted`) say so when the call starts.
import type { Plugin } from "@opencode/plugin/effect"
import type { ToolHooks } from "@opencode/plugin/effect/tool"
import { Effect, Option, Stream } from "effect"
import { claimOf, endOf, letterOf, untold, withEnd } from "../ends.ts"

/** One call on one shell: a cell's inner calls share its call's id. */
const keyOf = (event: { readonly sessionID: string; readonly id: string }, shell: string) => `${event.sessionID}/${event.id}/${shell}`

export const install = Effect.fnUntraced(function* (ctx: Plugin.Context) {
  /** Shells that ended, while the host keeps them. */
  const over = new Set<string>()
  /** Calls under way on a shell that had ended before they started. */
  const late = new Set<string>()

  yield* Effect.forkScoped(
    ctx.event.subscribe({ types: ["shell.exited", "shell.deleted"] }).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          if (event.type === "shell.exited") over.add(event.data.id)
          else over.delete(event.data.id)
        }),
      ),
      Effect.ignoreCause,
    ),
    { startImmediately: true },
  )

  yield* ctx.tool.hook("execute.before", (event) =>
    Effect.sync(() => {
      for (const shell of Option.toArray(claimOf(event.tool, event.input))) {
        if (over.has(shell)) late.add(keyOf(event, shell))
        else late.delete(keyOf(event, shell))
      }
    }),
  )

  yield* ctx.tool.hook("execute.after", (event: ToolHooks["execute.after"]) =>
    Effect.sync(() => {
      for (const shell of Option.toArray(claimOf(event.tool, event.input))) {
        if (late.delete(keyOf(event, shell)) || event.status !== "completed") continue
        const result = event.result
        for (const end of Option.toArray(endOf(result.output))) event.result = { ...result, metadata: withEnd(result.metadata ?? {}, end) }
      }
    }),
  )

  yield* ctx.session.hook("experimental.idle", ({ sessionID }) =>
    ctx.session.context({ sessionID }).pipe(
      Effect.map(untold),
      Effect.flatMap((ends) =>
        Effect.forEach(
          ends,
          (end) => {
            const letter = letterOf(end)
            return ctx.session.synthetic({ sessionID, text: letter.text, description: letter.description, metadata: { ...letter.metadata }, delivery: "steer" })
          },
          { discard: true },
        ),
      ),
      Effect.catchCause((cause) => Effect.logWarning("wake: a shell's end no request read was not told", { sessionID, cause })),
    ),
  )
})
