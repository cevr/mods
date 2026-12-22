// A session's message as the kept range reads it (mods/orchestrate/kept-range.ts): its words as the host's kept tail
// shows them (the fork's core session/recent-text.ts), a call's input and the shown part of its output among them.
import type { SessionMessage } from "@opencode/schema/session-message"
import { Match, Option, Schema } from "effect"
import { OUTPUT_SHOWN, type Turn } from "@dotfiles/opencode-orchestrate/kept-range"

const encodeInput = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

type Assistant = Extract<SessionMessage.Info, { readonly type: "assistant" }>

const partWords = (part: Assistant["content"][number]): ReadonlyArray<string> => {
  if (part.type === "text") return [part.text]
  if (part.type === "reasoning") return []
  const { state } = part
  const called = [part.name, encodeInput(state.input)]
  if (state.status === "error") return [...called, state.error.message]
  if (state.status !== "completed") return called
  const output = state.content.flatMap((each) => Option.toArray(Option.map(Option.liftPredicate(each, (piece) => piece.type === "text"), (piece) => piece.text)))
  return [...called, output.join("\n").slice(0, OUTPUT_SHOWN)]
}

/** One message as a turn: its words empty when the kept tail leaves it out. */
export const turnOf = (message: SessionMessage.Info): Turn => ({
  id: message.id,
  type: message.type,
  words: Match.value(message).pipe(
    Match.when({ type: "user" }, (user) => user.text),
    Match.when({ type: "synthetic" }, (synthetic) => synthetic.text),
    Match.when({ type: "skill" }, (skill) => skill.text),
    Match.when({ type: "shell" }, (shell) => [shell.command, Option.getOrElse(Option.fromUndefinedOr(shell.output), () => ({ output: "" })).output.slice(0, OUTPUT_SHOWN)].join("\n")),
    Match.when({ type: "assistant" }, (assistant) => assistant.content.flatMap(partWords).join("\n")),
    Match.orElse(() => ""),
  ),
})
