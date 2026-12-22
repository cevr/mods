// A root's family in a Solid store shaped like OpenCode's TUI data, and the dock's readings of it mounted as the TUI
// mounts them (tui/live.tsx, tui/chrome.tsx): the units under the composer and who works, with no renderer. Each part
// of the world is its own item, so one token is one write to one part, as the host's data makes it.
import { familyReader, readerWithOwner, type FamilyReader, type PublishRows } from "@dotfiles/opencode-subagents/solid/reader"
import type { Reads } from "@dotfiles/opencode-subagents/opencode/view"
import { Option } from "effect"
import { createEffect, createMemo, createRoot, createSignal } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { dockUnits } from "./dock-units.ts"
import { useOthers, useWorking } from "./family.ts"

/** No steps, panes, lands or batches: one object each, as the TUI's memos keep them. */
const STEPS = new Map()
const NONE: ReadonlyArray<never> = []

export const NOW = 10_000_000
export const LIVE = 40
/** Any part of a message; a token writes `text`. */
type Part = { type: string; text?: string; name?: string; state?: object; time: { created?: number } }
type Item = { readonly type: string; readonly id: string; content: Array<Part> }
type Said = readonly [session: string, items: Array<Item>]

/** `ended` finished children of the root and `LIVE` running ones, with the root's calls that started the live ones. */
export function world(ended: number) {
  const old = Array.from({ length: ended }, (_, at) => `old_${at}`)
  const live = Array.from({ length: LIVE }, (_, at) => `live_${at}`)
  const text = (id: string, words: string): Item => ({ type: "assistant", id, content: [{ type: "text", text: words, time: {} }] })
  const start = (child: string): Item => ({
    type: "assistant",
    id: `start_${child}`,
    content: [{ type: "tool", name: "subagent", state: { status: "completed", input: { description: `implementor ${child} r1`, agent: "implementor" }, metadata: { sessionID: child }, output: "" }, time: { created: NOW } }],
  })
  const [store, setStore] = createStore({
    family: ["root", ...old, ...live],
    messages: Object.fromEntries<Array<Item>>([
      ["root", live.map(start)],
      ...old.map((id): Said => [id, [text(`${id}_m`, "Finished")]]),
      ...live.map((id): Said => [id, [text(`${id}_a`, "Read the brief."), text(`${id}_b`, "Work")]]),
    ]),
    shells: new Array<{ id: string; status: string; command: string; metadata: { sessionID: string } }>(),
  })
  const read: Array<string> = []
  type Heard = { readonly details: { readonly type: string; readonly data: object } }
  const listeners = new Set<(event: Heard) => void>()
  const place = new Map(store.family.map((id, at) => [id, at]))
  const parents = new Map<string, string>([["root", ""]])
  const reads: Reads<string> = {
    listen: (take) => {
      listeners.add(take)
      return () => void listeners.delete(take)
    },
    session: {
      get: (id) => {
        read.push(id)
        return {
          id, parentID: Option.getOrElse(Option.fromUndefinedOr(parents.get(id)), () => "root"), title: id, agent: "implementor",
          time: { created: Option.getOrElse(Option.fromUndefinedOr(place.get(id)), () => place.size), busy: NOW, idle: NOW + 1 },
          ...Option.match(Option.liftPredicate(id, (each) => each.startsWith("old")), { onNone: () => ({}), onSome: () => ({ outcome: "succeeded" as const }) }),
        }
      },
      root: () => "root",
      family: () => store.family,
      status: (id) => Option.match(Option.liftPredicate(id, (each) => each.startsWith("live")), { onNone: () => "idle" as const, onSome: () => "running" as const }),
      permission: { list: () => [] },
      form: { list: () => [] },
      message: { list: (id) => store.messages[id] ?? [] },
    },
    shell: { list: () => store.shells },
  }
  /** One text token in live child `at`'s newest message. */
  const token = (at: number, more = " on") =>
    setStore(produce((draft) => {
      const part = draft.messages[`live_${at}`]?.at(-1)?.content[0]
      if (part) part.text = (part.text ?? "").slice(-200) + more
    }))
  /** A shell of live child `at` starts; `shellEnds` ends every one. */
  const shellStarts = (at: number) => setStore("shells", (was) => [...was, { id: `sh_${at}`, status: "running", command: "bun test", metadata: { sessionID: `live_${at}` } }])
  const shellEnds = () => setStore("shells", [])
  /** One event of the host's stream, as each token is one too. */
  const tell = (type: string, data: { readonly sessionID: string }) => listeners.forEach((take) => take({ details: { type, data } }))
  return { reads, token, shellStarts, shellEnds, tell, read, listeners }
}

/** The reader over the host's own rows, or over an owner that answers each child when `says` is called. */
export const native = (): FamilyReader => familyReader()
export const owned = () => {
  const says: Array<PublishRows> = []
  const reader = readerWithOwner((_reads, _children, publish) => {
    says.push(publish)
    return () => {}
  })
  return { reader, says: (...input: Parameters<PublishRows>) => says.forEach((publish) => publish(...input)) }
}

/** The dock's units and who works, read as the TUI's components do. */
export const mount = (reads: Reads<string>, reader: FamilyReader) =>
  createRoot((dispose) => {
    const host = { family: (id: string) => reader.follow(reads, id) }
    const family = createMemo(() => host.family("root"))
    const take = dockUnits()
    const units = createMemo(() => take(family().rows(), STEPS, NONE, NONE, NONE))
    const front = createMemo(() => units().front(NOW))
    const busy = useWorking(host, () => Option.some("root"))
    const others = useOthers(host, () => Option.some("root"))
    const [drawn, setDrawn] = createSignal<ReadonlyArray<string>>([])
    createEffect(() => setDrawn(front().map((unit) => `${unit.name}: ${unit.update}`)))
    return { drawn, busy, others, dispose }
  })
