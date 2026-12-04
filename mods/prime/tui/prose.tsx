// Prose that reads like the transcript: the host's Markdown, with the reply's
// emphasis (`[[Word]]` chips, the queue's lead labels) drawn into it
// (tui/emphasis.ts), and its tables drawn as lists where their grid does not
// fit (tui/table.ts). Both attach when the Markdown mounts, before its first
// highlight, so no frame shows the pill as typed.
import type { BoxRenderable } from "@opentui/core"
import { Option } from "effect"
import { onMount } from "solid-js"
import type { Label, Pill } from "../emphasis.ts"
import { attach, findMarkdown, type Look } from "./emphasis.ts"
import type { Host } from "./host.ts"
import { attachLinks, type LinkHost, type LinkLook } from "./links.tsx"
import { fitTables } from "./table.ts"
import { chipColors, toneColor } from "./tone.ts"

/** The look of the theme in use, read at each draw. */
export const lookOf = (host: Host): Look => ({
  chip: (pill: Pill) => chipColors(host.theme(), pill.word.tone, pill.word.form),
  mark: (label: Label) => toneColor(host.theme(), label.tone),
})

/** The theme's link hues, read at each draw: a token in the interactive hue, a commit not yet landed in the accent. */
export const linkLookOf = (host: Host): LinkLook => ({
  link: () => host.theme().hue.interactive[300],
  lane: () => host.theme().hue.accent[300],
})

/** The host's Markdown for `content`, its tables fitted; with `emphasis`, its chips and labels drawn; with `links`, its Leaf links (tui/links.tsx). */
export function Prose(props: { host: Host; content: string; streaming: boolean; emphasis: boolean; links: Option.Option<LinkHost> }) {
  const Markdown = props.host.Markdown
  let box = Option.none<BoxRenderable>()
  onMount(() => {
    Option.map(Option.flatMap(box, findMarkdown), (markdown) => {
      if (props.emphasis) attach(markdown, lookOf(props.host))
      Option.map(props.links, (links) => attachLinks(markdown, links, linkLookOf(props.host)))
      fitTables(markdown)
    })
  })
  return (
    <box flexShrink={0} ref={(found: BoxRenderable) => (box = Option.some(found))}>
      <Markdown content={props.content} streaming={props.streaming} />
    </box>
  )
}
