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
 * The plan agent's two texts (the fork's packages/core/src/plugin/plan.ts `selected` and `unselected`): the mode it
 * puts a session in, and the note the host sends when a session leaves it.
 */
const PLAN_MODE: ReadonlyArray<RegExp> = [
  /You are in Plan mode\.[\s\S]*?Tell them they need to switch agents\./g,
  /You are no longer the Plan agent, so you are NO LONGER in Plan mode\.[^\n]*/g,
]

/** `text` without the plan agent's texts, and the blank lines they leave; the text itself when it holds neither. */
export const withoutPlanMode = (text: string): string => {
  if (!PLAN_MODE.some((pattern) => text.search(pattern) >= 0)) return text
  return PLAN_MODE.reduce((rest, pattern) => rest.replace(pattern, ""), text)
    .replace(/\n{3,}/g, "\n\n")
    .trim()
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
