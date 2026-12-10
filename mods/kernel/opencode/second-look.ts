// The second look (../second-look.ts) over the host: the tool registry's `execute.after` of the shell tool judges each
// look at a shell; a second one answers TURN_ENDS in place of the handle's text, and carries it in the result's
// metadata (TURN_ENDS_KEY) so a cell's call throws it (./toolbox.ts). Each session's turn starts at its
// `experimental.wake`; a deleted session's looks go (`forget`, from the plugin's own `session.deleted` handler).
//
// The host cannot end a turn from a tool's answer today: the fork's session runner ends one after a tool call only for
// Code Mode's structured-output tool, by name (packages/core/src/session/runner/step.ts `endsTurnTool`). The answer is
// the terminal one; ending the turn on it is that seam's.
import type { Plugin } from "@opencode/plugin/effect"
import type { ToolHooks } from "@opencode/plugin/effect/tool"
import { Clock, Effect, Option, Schema } from "effect"
import { lookOf, makeLooks, seenOf, TURN_ENDS_KEY, turnEndsText, type Looks } from "../second-look.ts"

/** The shell tool's name in the registry. */
export const SHELL = "shell"

type After = ToolHooks["execute.after"]

const decodeJson = Schema.decodeUnknownOption(Schema.Json)

/** One finished tool call, judged: a second look at a running shell's state answers TURN_ENDS. */
export const judge = (looks: Looks, event: After, at: number): void => {
  if (event.tool !== SHELL || event.status !== "completed") return
  const result = event.result
  const looked = Option.all({ id: Option.flatMap(decodeJson(event.input), lookOf), seen: Option.flatMap(decodeJson(result.output), seenOf) })
  if (Option.isNone(looked)) return
  const { id, seen } = looked.value
  const { verdict, prior } = looks.look(event.sessionID, id, seen, at)
  if (verdict !== "end-turn" || Option.isNone(prior)) return
  const text = turnEndsText(id, prior.value, at)
  event.result = { ...result, content: [{ type: "text", text }], metadata: { ...result.metadata, [TURN_ENDS_KEY]: text } }
}

/** Installs the second look on the host; the plugin's own `session.deleted` handler forgets a session's looks. */
export const install = Effect.fnUntraced(function* (ctx: Plugin.Context) {
  const looks = makeLooks()
  yield* ctx.session.hook("experimental.wake", (event) => Effect.sync(() => looks.woke(event.sessionID)))
  yield* ctx.tool.hook("execute.after", (event) => Effect.flatMap(Clock.currentTimeMillis, (at) => Effect.sync(() => judge(looks, event, at))))
  return looks
})
