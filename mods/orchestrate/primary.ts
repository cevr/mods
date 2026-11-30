// The orchestrator is the one primary agent (owner, 2026-11-30: "There shouldn't be a build or plan agent"). The
// host's build and plan stay defined, since the orchestrator is made from build's fields, but hidden, so the agent
// picker and Tab offer neither. A root session still on one of them (one made before the orchestrator, or by a
// Tab into plan) runs its next input as the orchestrator. Plan's mode reminders, which such a session's stored
// prompt and history can still hold, are taken out of every request.
import { Array as Arr, Option, Predicate } from "effect"
import { ORCHESTRATOR } from "./role.ts"

/** The host's primary agents the orchestrator replaces: kept, hidden. */
export const REPLACED: ReadonlyArray<string> = ["build", "plan"]

/** The agent a session moves to at its next input, when it is a root session on a replaced agent; a subagent keeps its role. */
export const movedTo = (session: { readonly parentID?: string; readonly agent?: string }): Option.Option<string> =>
  Option.some(ORCHESTRATOR).pipe(Option.filter(() => Predicate.isUndefined(session.parentID) && Predicate.isString(session.agent) && REPLACED.includes(session.agent)))

/**
 * The plan agent's two texts, by the fixed words the host's own text holds (the fork's
 * packages/core/src/plugin/plan.ts `selected` and `unselected`; primary.test.ts fails when the fork's text drifts):
 * the mode it puts a session in, from its first sentence to its last (a plan directory between them), and the note
 * the host sends when a session leaves it, whole.
 */
export const PLAN_SELECTED = { from: "You are in Plan mode.", to: "Tell them they need to switch agents." } as const
export const PLAN_UNSELECTED =
  "You are no longer the Plan agent, so you are NO LONGER in Plan mode. The previous Plan restrictions no longer apply. Any Plan mode instructions from earlier in this conversation are no longer active."

/** `text` with every span from `from` through the next `to` cut out; a `from` with no `to` after it stays. */
const cutSpans = (text: string, from: string, to: string): string => {
  const start = text.indexOf(from)
  if (start < 0) return text
  const end = text.indexOf(to, start + from.length)
  if (end < 0) return text
  return text.slice(0, start) + cutSpans(text.slice(end + to.length), from, to)
}

/** `text` with no run of more than one blank line. */
const oneBlank = (text: string): string => {
  if (!text.includes("\n\n\n")) return text
  return oneBlank(text.split("\n\n\n").join("\n\n"))
}

/** `text` without the plan agent's texts, and the blank lines they leave; the text itself when it holds neither. */
export const withoutPlanMode = (text: string): string => {
  const cut = cutSpans(text, PLAN_SELECTED.from, PLAN_SELECTED.to).split(PLAN_UNSELECTED).join("")
  if (cut === text) return text
  return oneBlank(cut).trim()
}

interface TextLike {
  readonly type: string
  readonly text?: string
}

/** A request's system parts without plan's texts; a part left empty is dropped. */
export const systemWithoutPlanMode = <P extends { readonly type: "text"; readonly text: string }>(system: ReadonlyArray<P>): ReadonlyArray<P> =>
  Arr.flatMap(system, (part) => {
    const text = withoutPlanMode(part.text)
    if (text === part.text) return [part]
    if (text === "") return []
    return [{ ...part, text }]
  })

/** A request's messages without plan's texts: a text part left empty is dropped, and a message left with no content. */
export const messagesWithoutPlanMode = <M extends { readonly role: string; readonly content: ReadonlyArray<TextLike> }>(messages: ReadonlyArray<M>): ReadonlyArray<M> =>
  Arr.flatMap(messages, (message) => {
    if (message.role !== "system" && message.role !== "user") return [message]
    const touched = message.content.some((part) => part.type === "text" && Predicate.isString(part.text) && withoutPlanMode(part.text) !== part.text)
    if (!touched) return [message]
    const content = Arr.flatMap(message.content, (part) => {
      if (part.type !== "text" || !Predicate.isString(part.text)) return [part]
      const text = withoutPlanMode(part.text)
      if (text === "") return []
      return [{ ...part, text }]
    })
    if (content.length === 0) return []
    return [{ ...message, content }]
  })
