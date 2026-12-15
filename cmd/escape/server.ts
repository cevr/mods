/**
 * The escape mod's server plugin: what waited goes out as one message.
 *
 * - Queued prompts: when a session goes idle with two or more user prompts queued for after the turn (leader+Enter),
 *   the fork's `experimental.queue.deliver` hook asks how many of them to deliver together; `deliver` answers all of
 *   them, the texts joined by a newline (`@dotfiles/opencode-escape/take` SEPARATOR), the attachments in order. A
 *   queued control (a compaction, a move) still runs where it was queued: the host offers only the prompts before it.
 *   Steers keep their own delivery, one message each at the next step.
 * - Background results (kind "synthetic"): a root's results wait for its turn to end; the host offers those queued
 *   together and `digest` (`@dotfiles/opencode-escape/digest`) makes them one message, an index line per result then
 *   each one's full text, within its CAP of characters; the rest stay queued for the next turn.
 * - The user waiting: a step that delivers the user's prompt mid-work, or ahead of other waiting input, carries a
 *   notice (`waitingNotice`) that the user waits for the answer.
 *
 * On a host without these hooks it registers hooks nothing calls, and each queued input goes out alone.
 * tests/queue-merge.test.ts and tests/root-turn-stays-short.test.ts run it in OpenCode.
 */
import { Plugin } from "@opencode/plugin/effect"
import { Effect, Option } from "effect"
import { digest, waitingNotice, type Delivers, type Result } from "@dotfiles/opencode-escape/digest"
import { SEPARATOR } from "@dotfiles/opencode-escape/take"

/** The hook's event, as far as the plugin reads and sets it. */
export interface Deliver {
  readonly kind?: "user" | "synthetic"
  readonly prompts: ReadonlyArray<Result>
  take: number
  separator: string
  text?: string
  description?: string
}

/** Delivers every queued prompt the host offers as one message, joined by a newline; background results as a digest. */
export const deliver = (event: Deliver) => {
  if (event.kind === "synthetic") {
    // One result goes as itself (a take of one); the host reads the text and description for two or more.
    const made = digest(event.prompts)
    event.take = made.take
    event.text = made.text
    event.description = made.description
    return
  }
  event.take = event.prompts.length
  event.separator = SEPARATOR
}

/** The step hook's event, as far as the plugin reads and sets it. */
export interface Step {
  readonly first: boolean
  readonly delivers?: Delivers
  readonly messages: { readonly push: (notice: Notice) => number }
}

/** A message the step hook records before the step: the notice's text, marked as the escape mod's. */
export interface Notice {
  readonly text: string
  readonly metadata: { readonly source: string; readonly notice: string }
}

/** Tells the step that delivers the user's prompt mid-work that the user waits. */
export const step = (event: Step) => {
  Option.map(waitingNotice(event.first, Option.fromUndefinedOr(event.delivers)), (notice) =>
    event.messages.push({ text: notice, metadata: { source: "escape", notice: "user-waiting" } }),
  )
}

export default Plugin.define({
  id: "dotfiles-opencode.escape",
  effect: Effect.fn("Escape.plugin")(function* (ctx) {
    yield* ctx.session.hook("experimental.queue.deliver", (event) => Effect.sync(() => deliver(event)))
    yield* ctx.session.hook("experimental.step", (event) => Effect.sync(() => step(event)))
  }),
})
