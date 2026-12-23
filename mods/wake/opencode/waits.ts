// The shells a call waits on, over the host: a foreground shell call's `execute.before` names its command, the host's
// `shell.created` the shell that runs it, and the call's `execute.after` ends the wait. A cell's inner calls run through
// the same hooks. The registry records the shell on the cell that waits, so a cell lost with its server is told in the
// turn that tells its shell's end (registry.ts `waitsOn`).
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Option, Schema } from "effect"
import type { Seen } from "../registry.ts"

const SHELL = "shell"
const Call = Schema.Struct({ command: Schema.String, background: Schema.optionalKey(Schema.Unknown) })
const decodeCall = Schema.decodeUnknownOption(Call)
/** The command a call waits on; none for another tool's call, or one that starts its shell in the background. */
const commandOf = <A>(tool: string, input: A) =>
  Option.map(Option.filter(decodeCall(input), (call) => tool === SHELL && call.background !== true), (call) => call.command)

/** A call under way: its command, and its shell once the host made it. */
interface Waiting {
  readonly sessionID: string
  readonly command: string
  shell: Option.Option<Seen>
}

export interface Waits {
  readonly waitsOn: (shell: Seen) => Effect.Effect<void>
  readonly answered: (shell: Seen) => Effect.Effect<void>
}

/** Hooks the calls; answers what a created shell is told to. */
export const install = Effect.fnUntraced(function* (ctx: Plugin.Context, registry: Waits) {
  const under = new Set<Waiting>()
  yield* ctx.tool.hook("execute.before", (event) =>
    Effect.sync(() => {
      for (const command of Option.toArray(commandOf(event.tool, event.input))) under.add({ sessionID: event.sessionID, command, shell: Option.none() })
    }),
  )
  yield* ctx.tool.hook("execute.after", (event) =>
    Effect.gen(function* () {
      // A call its server's stop cut has no answer: the wait stays on record for the next server.
      const cut = event.status !== "completed"
      for (const command of Option.toArray(commandOf(event.tool, event.input))) {
        const ran = [...under].filter((each) => each.sessionID === event.sessionID && each.command === command)
        for (const call of ran.slice(0, 1)) {
          under.delete(call)
          if (!cut) for (const shell of Option.toArray(call.shell)) yield* registry.answered(shell)
        }
      }
    }).pipe(Effect.ignoreCause),
  )
  return (shell: Seen) =>
    Effect.suspend(() => {
      for (const call of under) {
        if (call.sessionID !== shell.sessionID || call.command !== shell.command || Option.isSome(call.shell)) continue
        call.shell = Option.some(shell)
        return registry.waitsOn(shell)
      }
      return Effect.void
    })
})
