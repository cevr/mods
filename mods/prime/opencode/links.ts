// The reply links' host side in the TUI (tui/links.tsx): what a reply's
// candidates are, asked of Prime's server half by its RPC `LINKS` in the
// session's own location; the press, which asks again (a target gone since it
// was drawn opens nothing), opens Leaf beside the TUI's pane (opencode/leaf-pane.ts) and
// says what it did in one toast; and the open-link list (`<leader>o`), which
// offers the targets of the messages on screen. Nothing here blocks the TUI:
// every call runs in the background and answers in a toast.
import type { Plugin } from "@opencode/plugin/tui"
import { Effect, Layer, Option, Schema } from "effect"
import { LeafPane } from "./leaf-pane.ts"
import { type Candidate, keyOf, LINKS, Resolution, ResolveOutput, type Target, targetOf } from "../links.ts"
import type { LinkHost } from "../tui/links.tsx"

const decodeOutput = Schema.decodeUnknownOption(ResolveOutput)

/** A message's first row relative to the viewport's top, as the transcript overlay gives it. */
export interface Row {
  readonly messageID: string
  readonly row: number
}

/** The messages on screen: the one the top row is in (the last that starts at or above it) and every one starting below it, within `height` rows. */
export function visibleMessages(rows: ReadonlyArray<Row>, height: number): ReadonlyArray<string> {
  const above = rows.filter((entry) => entry.row <= 0)
  const top = Option.map(Option.fromNullishOr(above.at(-1)), (entry) => entry.messageID)
  return [...Option.toArray(top), ...rows.flatMap((entry) => Option.toArray(Option.liftPredicate(entry.messageID, () => entry.row > 0 && entry.row < height)))]
}

/** The words a press says when it opens nothing for want of a Rex pane: the command to run by hand. */
export const noPaneLine = (target: Target) => `No Rex pane here, so nothing opened: run \`leaf ${target.argv.join(" ")}\` in ${target.cwd}`

/** The words a press says when this host has no Leaf to run. */
export const noLeafLine = (target: Target) => `Leaf is not installed on this host (no leaf on its PATH), so nothing opened: ${target.label}`

/**
 * The reply links over `context`: each message's LinkHost, the open-link list, and the overlay's rows. `pane` is the
 * LeafPane a press opens through, built at the press (the live one reads the TUI's Rex variables then).
 */
export function replyLinks(context: Plugin.Context, pane: () => Layer.Layer<LeafPane>) {
  const drawn = new Map<string, Map<string, ReadonlyArray<Target>>>()
  const rows = new Map<string, ReadonlyArray<Row>>()
  const resolve = (directory: string, candidates: ReadonlyArray<Candidate>) =>
    context.client
      .rpc(LINKS)
      .resolve({ directory, candidates: [...candidates] }, { location: { directory } })
      .then((answer) => Option.getOrElse(decodeOutput(answer), () => ({ resolutions: [], host: "" })))
  const say = (message: string, tone: "info" | "error") => Effect.sync(() => context.ui.toast.show({ message, variant: tone }))
  const pressing = Effect.fn("ReplyLinks.press")(function* (target: Target) {
    const answer = yield* Effect.tryPromise(() => resolve(target.from, [target.candidate])).pipe(Effect.orElseSucceed(() => ({ resolutions: [], host: "" })))
    const fresh = Option.flatMap(
      Option.orElse(Option.fromNullishOr(answer.resolutions[0]), () => Option.liftPredicate<Resolution>(Resolution.cases.Missing.make({}), () => target.candidate._tag === "Pull")),
      (resolution) => targetOf(target.candidate, resolution, target.from),
    )
    if (Option.isNone(fresh)) return yield* say(`${target.raw} is no longer there; nothing opened`, "error")
    const leaf = yield* LeafPane
    yield* leaf.open(fresh.value.argv, fresh.value.cwd).pipe(
      Effect.flatMap(() => say(`Leaf: ${fresh.value.label}`, "info")),
      Effect.catchTags({
        NoPane: () => say(noPaneLine(fresh.value), "info"),
        NoLeaf: () => say(noLeafLine(fresh.value), "error"),
        OpenFailed: (failed) => say(`Leaf did not open: ${failed.message}`, "error"),
      }),
    )
  })
  const press = (target: Target) => void Effect.runFork(pressing(target).pipe(Effect.provide(pane())))
  const forMessage = (sessionID: string, messageID: string): LinkHost => ({
    directory: () => Option.map(Option.fromNullishOr(context.data.session.get(sessionID)), (session) => session.location.directory),
    resolve,
    press,
    selecting: () => Option.exists(Option.fromNullishOr(context.renderer.getSelection()), (selection) => selection.getSelectedText() !== ""),
    drawn: (targets) => {
      const session = Option.getOrElse(Option.fromNullishOr(drawn.get(sessionID)), () => new Map<string, ReadonlyArray<Target>>())
      drawn.set(sessionID, session.set(messageID, targets))
    },
  })
  /** The targets of the messages on screen, the newest message's first; every drawn message's when the overlay said nothing. */
  const onScreen = (sessionID: string): ReadonlyArray<Target> => {
    const session = Option.getOrElse(Option.fromNullishOr(drawn.get(sessionID)), () => new Map<string, ReadonlyArray<Target>>())
    const shown = visibleMessages(Option.getOrElse(Option.fromNullishOr(rows.get(sessionID)), () => []), context.renderer.height)
    const ids = Option.getOrElse(Option.liftPredicate(shown, (list) => list.length > 0), () => Array.from(session.keys()))
    const all = ids.toReversed().flatMap((id) => Option.getOrElse(Option.fromNullishOr(session.get(id)), () => []))
    return all.filter((target, index) => all.findIndex((other) => keyOf(other.candidate) === keyOf(target.candidate)) === index)
  }
  /** The open-link list for the session on screen: pick one to press it; with none, a toast says so. */
  const pick = (sessionID: string) => {
    const targets = onScreen(sessionID)
    if (targets.length === 0) return context.ui.toast.show({ message: "No link Leaf opens in the replies on screen", variant: "info" })
    void context.ui.dialog
      .select({ title: "Open in Leaf", options: targets.map((target) => ({ title: target.raw, description: target.label, value: target })) })
      .then((chosen) => Option.map(Option.fromNullishOr(chosen), press))
  }
  return { forMessage, pick, onScreen, rows: (sessionID: string, overlay: ReadonlyArray<Row>) => void rows.set(sessionID, overlay) }
}
