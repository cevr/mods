// A subagent's idle report: when an execution of a session with a parent
// ends, OpenCode tells the parent, and the report wakes it. host.ts runs this
// rule at an execution's end; host-laws.ts (`report`) holds it to real
// OpenCode.
//
// From the fork (packages/core/src/session/execution/subagent-report.ts
// `prepare`, packages/core/src/session/subagent-completion.ts `deliver`):
// - a period that ends with an answer reports `completed`, its body every
//   answer of the task since the last report, joined (`answersOf`), else the last
//   assistant message's text (`Subagent completed without a text response.`
//   when it has none); a failed one reports `error`, its body the failure's
//   message; a period with no assistant message of its own (control work, a
//   compaction alone) reports nothing; an execution the server's stop
//   interrupts reports nothing;
// - the report is a synthetic steer in the parent, its text the background-result envelope (upstream e51247f626;
//   mods/subagents/envelope.ts reads it and the older `<subagent …>` alike)
//   `<background-result kind="subagent" sessionID="…" state="…" description="…">\n<body>\n</background-result>`,
//   its description the child's title (`Subagent` without one), its metadata
//   `{ source: "subagent", childID, agent, state }` (the agent `subagent`
//   when the child has none: a plugin's `session.create` sets none);
// - the body lists the child's background shells still running
//   (`formatBody`), and a completed period's state then reads `running`;
// - it is admitted under a fresh message id and wakes the parent; a parent
//   that is gone gets nothing.
//
// Not modelled: the fork's outbox, which redelivers a report a stopped server
// recorded but did not admit (packages/core/src/session/execution/restart.ts).
import { Option } from "effect"
import { render } from "../mods/subagents/envelope.ts"
import type { JsonObject } from "./runtime.ts"

/** The body of a completed period with no text. */
export const NO_TEXT = "Subagent completed without a text response."
/** The body of a failed period whose error the world did not keep. */
export const FAILED = "Subagent failed"

/** How a child's period ended, as far as its report reads it: its status and body, or nothing to report. */
export type Ended = Option.Option<{ readonly status: "completed" | "error" | "cancelled"; readonly body: string }>

/** The body of a period the owner's stop ended (the fork's subagent-report.ts, an interrupted outcome). */
export const CANCELLED = "Subagent cancelled"

/** The report a parent is sent, as an inbox item's parts. */
export interface Report {
  readonly text: string
  readonly description: string
  readonly metadata: JsonObject
}

/** A period's messages, as far as its report reads them. */
type Said = { readonly type: "assistant"; readonly text: string } | { readonly type: "error"; readonly message: string } | { readonly type: string }

const isAssistant = (message: Said): message is Extract<Said, { readonly type: "assistant" }> => message.type === "assistant"
const isError = (message: Said): message is Extract<Said, { readonly type: "error" }> => message.type === "error"

/** How a period ended, from the messages it added: failed with its error's message, answered with its last assistant's text, or control work alone. */
export const periodOf = (messages: ReadonlyArray<Said>, failed: boolean): Ended => {
  if (failed)
    return Option.some({
      status: "error",
      body: Option.getOrElse(
        Option.map(Option.fromNullishOr(messages.findLast(isError)), (error) => error.message),
        () => FAILED,
      ),
    })
  return Option.map(Option.fromNullishOr(messages.findLast(isAssistant)), (assistant) => ({
    status: "completed" as const,
    body: Option.getOrElse(
      Option.liftPredicate(assistant.text, (text) => text.length > 0),
      () => NO_TEXT,
    ),
  }))
}

/** How the fork joins a task's answers into one report body (subagent-report.ts `ANSWER_JOIN`). */
export const ANSWER_JOIN = "\n\n"

type Read = { readonly type: string; readonly text?: string; readonly call?: Option.Option<unknown> }

/**
 * Every answer the child gave to its task since its last report: the replies that called no tool and said something,
 * after the first task (a user message) past the report. None when no task came since it. The fork's
 * execution.ts `answers`, read by subagent-report.ts `resolveBody`: a period that ends answered reports them all,
 * joined, so a reply the child gave while it waited is not replaced by the one after.
 */
export const answersOf = (sinceReport: ReadonlyArray<Read>): ReadonlyArray<string> => {
  const task = sinceReport.findIndex((message) => message.type === "user")
  if (task < 0) return []
  return sinceReport
    .slice(task + 1)
    .filter((message) => message.type === "assistant" && Option.isNone(message.call ?? Option.none()))
    .flatMap((message) => Array.from(Option.toArray(Option.liftPredicate(message.text ?? "", (text) => text.length > 0))))
}

/** How a period ended, as the fork's `resolveBody` reads it: the task's answers since the last report, joined, else the period's own (`periodOf`). */
export const endedOf = (sinceReport: ReadonlyArray<Read & Said>, period: ReadonlyArray<Said>, failed: boolean): Ended => {
  const answers = answersOf(sinceReport)
  if (failed || answers.length === 0) return periodOf(period, failed)
  return Option.some({ status: "completed", body: answers.join(ANSWER_JOIN) })
}

/** A one-line form of a command, as the fork's `formatBody` cleans it. */
const clean = (value: string) => value.replace(/\s+/g, " ").trim()

/** The body with the background still running listed under it, and the state the report's tag reads. */
const withRunning = (status: "completed" | "error" | "cancelled", body: string, shells: ReadonlyArray<{ readonly id: string; readonly command: string }>) => {
  if (shells.length === 0) return { body, state: status }
  const lines = shells.map((shell) => `- shell (${shell.id}): ${clean(shell.command)}`).join("\n")
  const state = Option.getOrElse(
    Option.map(
      Option.liftPredicate(status, (value) => value === "completed"),
      () => "running",
    ),
    () => status,
  )
  return { body: `${body}\n\nBackground work still running:\n${lines}`, state }
}

/**
 * The report of a child's period, or none for a period with nothing to report. The child's description is the one
 * its subagent call gave (its title, `Subagent` without one) and its agent the one it runs as (`subagent` when it was
 * created with none).
 */
export const reportOf = (
  child: { readonly id: string; readonly description: string; readonly agent: string },
  ended: Ended,
  shells: ReadonlyArray<{ readonly id: string; readonly command: string }>,
): Option.Option<Report> =>
  Option.map(ended, ({ status, body }) => {
    const shown = withRunning(status, body, shells)
    return {
      text: render("background-result", "subagent", { sessionID: child.id, state: shown.state, description: child.description }, shown.body),
      description: child.description,
      metadata: { source: "subagent", childID: child.id, agent: child.agent, state: status },
    }
  })
