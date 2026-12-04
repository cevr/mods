// The links of mods/prime/links.ts drawn into the host's Markdown, with no fork
// change: the same public inline hook the emphasis uses (opentui 0.9), each
// token a span over its own characters, underlined in the theme's interactive
// hue (a commit not yet on the default branch in its accent hue), with a
// `target` the renderer keeps per cell (`targetAt`), a file's `file://`
// hyperlink (OSC 8) where the renderer writes one, and the mark `❧` in a spare
// cell after it. What each candidate is comes from the server half, asked once
// per candidate for this message and kept; an answer redraws only the blocks
// that name it. A click on a token presses it; the pointer over one is a hand.
import { TextAttributes, type MarkdownInlineHook, type MarkdownInlineSpan, type MarkdownRenderable, type MouseEvent, type RGBA } from "@opentui/core"
import { Array as Arr, Option } from "effect"
import { createEffect } from "solid-js"
import { cut, fileLink, keyOf, MARK, Resolution, scan, spareAfter, TARGET_PREFIX, targetOf, type Candidate, type Found, type ResolveOutput, type Target, type Token } from "../links.ts"

/** What the hook asks of the host: the session's folder, what candidates are, the press, and where its targets go for the open-link list. */
export interface LinkHost {
  readonly directory: () => Option.Option<string>
  /** Each candidate's resolution, and the name of the host they are on (for a file's `file://` hyperlink). */
  readonly resolve: (directory: string, candidates: ReadonlyArray<Candidate>) => Promise<ResolveOutput>
  readonly press: (target: Target) => void
  /** Whether a drag selected text: then a release is a copy, not a press. */
  readonly selecting: () => boolean
  /** The message's targets as drawn now, newest drawing last. */
  readonly drawn: (targets: ReadonlyArray<Target>) => void
}

/** The theme's colours a token draws in, read at each draw. */
export interface LinkLook {
  readonly link: () => RGBA
  readonly lane: () => RGBA
}

/** A stretch the hook resolved: the target a press opens (none: only a hyperlink), and the hyperlink. */
interface Entry {
  readonly target: Option.Option<Target>
  readonly link: Option.Option<string>
}

/** The stretches of the drawn text that hold no candidate: a span the host linked (unless its text is its own URL) or gave a target. */
const excludedOf = (spans: ReadonlyArray<MarkdownInlineSpan>): ReadonlyArray<readonly [number, number]> =>
  spans.flatMap((span, index) => {
    const start = spans.slice(0, index).reduce((sum, before) => sum + before.text.length, 0)
    const linked = Option.exists(Option.fromNullishOr(span.link), (link) => link.url !== span.text)
    return Arr.filter([[start, start + span.text.length] as const], () => linked || Option.isSome(Option.fromNullishOr(span.target)))
  })

/** A token's span: its characters as drawn, underlined in its hue, its press target and hyperlink. */
function tokenSpan(base: MarkdownInlineSpan, text: string, entry: Entry, look: LinkLook): MarkdownInlineSpan {
  const linked = Option.match(entry.link, { onNone: () => ({}), onSome: (url) => ({ link: { url } }) })
  return Option.match(entry.target, {
    onNone: () => ({ ...base, text, ...linked }),
    onSome: (target) => ({
      ...base,
      text,
      ...linked,
      fg: Option.getOrElse(Option.liftPredicate(look.lane(), () => target.kind === "lane"), look.link),
      attributes: Option.getOrElse(Option.fromNullishOr(base.attributes), () => 0) | TextAttributes.UNDERLINE,
      target: `${TARGET_PREFIX}${keyOf(target.candidate)}`,
    }),
  })
}

/**
 * Hooks the links into one Markdown renderable, after any hook already set (the emphasis), on every block: a path, a
 * hash or a URL needs no marker to filter on. The stored text is never touched.
 */
export function attachLinks(markdown: MarkdownRenderable, host: LinkHost, look: LinkLook): void {
  const known = new Map<string, Resolution>()
  const asked = new Set<string>()
  const pressable = new Map<string, Target>()
  const where = { host: "" }
  const ask = (directory: string, candidates: ReadonlyArray<Candidate>) => {
    const fresh = Arr.dedupeWith(
      candidates.filter((candidate) => candidate._tag !== "Pull" && !asked.has(keyOf(candidate))),
      (a, b) => keyOf(a) === keyOf(b),
    )
    if (fresh.length === 0) return
    fresh.forEach((candidate) => asked.add(keyOf(candidate)))
    void host.resolve(directory, fresh).then((answer) => {
      where.host = answer.host
      fresh.forEach((candidate, index) => Option.map(Option.fromNullishOr(answer.resolutions[index]), (resolution) => known.set(keyOf(candidate), resolution)))
      markdown.rerunInlineHook((source) => fresh.some((candidate) => source.includes(candidate.raw)))
    }, () => fresh.forEach((candidate) => asked.delete(keyOf(candidate))))
  }
  const entryOf = (directory: string, found: Found): Option.Option<Entry> => {
    const resolution = Option.fromNullishOr(known.get(keyOf(found.candidate)))
    const answer = Option.orElse(resolution, () => Option.liftPredicate<Resolution>(Resolution.cases.Missing.make({}), () => found.candidate._tag === "Pull"))
    return Option.flatMap(answer, (resolved) => {
      const target = targetOf(found.candidate, resolved, directory)
      const link = Option.filter(fileLink(where.host, resolved), () => Option.isSome(target) || found.candidate._tag === "Path")
      return Option.liftPredicate({ target, link }, (entry) => Option.isSome(entry.target) || Option.isSome(entry.link))
    })
  }
  const mine: MarkdownInlineHook = (spans, context) => {
    const directory = host.directory()
    if (Option.isNone(directory)) return spans
    const text = spans.map((span) => span.text).join("")
    const found = scan(text, excludedOf(spans))
    ask(directory.value, found.map((one) => one.candidate))
    const entries = found.flatMap((one) => Option.toArray(Option.map(entryOf(directory.value, one), (entry) => ({ one, entry }))))
    entries.forEach(({ entry }) => Option.map(entry.target, (target) => pressable.set(keyOf(target.candidate), target)))
    host.drawn(Array.from(pressable.values()))
    if (entries.length === 0) return spans
    const tokens: ReadonlyArray<Token> = entries.map(({ one, entry }, index) => ({
      start: one.start,
      end: one.end,
      index,
      mark: context.conceal && Option.isSome(entry.target) && spareAfter(text, one.end),
    }))
    return cut(spans.map((span) => span.text), tokens).flatMap((pieces, index) => {
      return Option.match(Option.fromNullishOr(spans[index]), {
        onNone: () => [],
        onSome: (base) =>
          pieces.map((piece): MarkdownInlineSpan => {
            if (piece.mark) return { ...base, text: MARK, fg: look.link() }
            return Option.match(Option.fromNullishOr(entries[piece.token]), {
              onNone: () => ({ ...base, text: piece.text }),
              onSome: ({ entry }) => tokenSpan(base, piece.text, entry, look),
            })
          }),
      })
    })
  }
  const prior = Option.fromUndefinedOr(markdown.inlineHook)
  // Every block: "" is in every source.
  markdown.inlineHookFilter = [""]
  markdown.inlineHook = Option.match(prior, { onNone: () => mine, onSome: (host) => (spans, context) => mine(host(spans, context), context) })
  const ours = (event: MouseEvent) =>
    Option.flatMap(
      Option.filter(Option.fromNullishOr(markdown.targetAt(event.x, event.y)), (target) => target.startsWith(TARGET_PREFIX)),
      (target) => Option.fromNullishOr(pressable.get(target.slice(TARGET_PREFIX.length))),
    )
  markdown.onMouseMove = (event) => markdown.ctx.setMousePointer(Option.match(ours(event), { onNone: () => "default", onSome: () => "pointer" }))
  markdown.onMouseOut = () => markdown.ctx.setMousePointer("default")
  markdown.onMouseUp = (event) => {
    if (host.selecting()) return
    Option.map(ours(event), (target) => {
      event.stopPropagation()
      host.press(target)
    })
  }
}

/** Records which messages the transcript overlay has on screen, for the open-link list; draws nothing. */
export function LinkWatch(props: {
  readonly input: { readonly sessionID: string; readonly messages: ReadonlyArray<{ readonly messageID: string; readonly row: number }> }
  readonly rows: (sessionID: string, rows: ReadonlyArray<{ readonly messageID: string; readonly row: number }>) => void
}) {
  createEffect(() => props.rows(props.input.sessionID, props.input.messages))
  return []
}
