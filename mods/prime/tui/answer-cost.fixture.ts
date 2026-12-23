// A transcript in a Solid store shaped like OpenCode's TUI data, holding letters of the owner's answers, with every
// read of a part counted: `visits` when code reads a part's type, `decodes` when a schema reads a question an asking
// call put. What the transcript's rows read of it is here too: one row measurement (the pin, ask.ts), one pass over the
// notices on screen (tui/notice.tsx, tui/answer.tsx), and what the prompts' index learns (opencode/asks.ts). It needs
// the Solid build that re-runs computations (answer-cost.count.ts).
import { keptPer } from "@dotfiles/opencode-subagents/solid/reader"
import { Option } from "effect"
import { createMemo, createRoot, createSignal } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { isOwnerAnswer, ownerAnswers } from "../answer.ts"
import { EMPTY_INDEX, NO_PIN, pinnedAsk, withLoaded, withPage, type MessageRow } from "../ask.ts"
import { activityWords, noticeFold, underAnswerRow } from "../notices.ts"
import { keepBy } from "../keep.ts"
import type { Message, Part } from "../session.ts"

const PARTS = 10
/** Messages mounted on screen, the letters among them. */
const MOUNTED = 40

export const count = { visits: 0, decodes: 0 }
/** What `run` read of the parts, and what it gave. */
export const counted = <A>(run: () => A) => {
  count.visits = 0
  count.decodes = 0
  const value = run()
  return { value, visits: count.visits, decodes: count.decodes }
}

/** A part whose type counts the reads of it. */
const seen = (part: Part): Part =>
  Object.defineProperty({ ...part }, "type", {
    enumerable: true,
    get: () => {
      count.visits++
      return part.type
    },
  })

const question = (words: string) =>
  Object.defineProperty({ question: words, options: [{ label: "yes" }, { label: "no" }], assume: "yes" }, "question", {
    enumerable: true,
    get: () => {
      count.decodes++
      return words
    },
  })

export const text = (words: string): Part => seen({ type: "text", text: words })
export const shell = (id: string): Part =>
  seen({ type: "tool", id, name: "shell", state: { status: "completed", input: { command: "ls" }, content: [] }, time: { created: 1 } })
export const ask = (id: string, words: string, tool = "ask_user_async"): Part =>
  seen({ type: "tool", id, name: tool, state: { status: "completed", input: { questions: [question(words)] }, content: [] }, time: { created: 1 } })
export const step = (id: string, created: number, content: ReadonlyArray<Part>): Message => ({ id, type: "assistant", time: { created }, content })
export const letter = (id: string, created: number, words: string): Message => ({
  id, type: "synthetic", time: { created }, text: "Answer", description: "answered q1",
  metadata: { source: "questions", answers: [{ id: "q1", question: words, assume: "yes", answer: "no", matches: false }] },
})

/** `parts` parts, ten a step, with `letters` asking calls spread over them and their letters among the newest messages. */
export function transcript(parts: number, letters: number) {
  const steps = Math.max(1, parts / PARTS)
  const asking = new Map(Array.from({ length: letters }, (_, at) => [Math.floor((at * parts) / letters), at]))
  const messages = Array.from({ length: steps }, (_, at) =>
    step(`s${at}`, at + 1, Array.from({ length: PARTS }, (_, within) => {
      const index = at * PARTS + within
      return Option.match(Option.fromUndefinedOr(asking.get(index)), {
        onSome: (each) => ask(`ask${each}`, `question ${each}?`),
        onNone: () => [shell(`call${index}`), text(`words ${index}`)][index % 2] ?? text(""),
      })
    })),
  )
  const answers = Array.from({ length: letters }, (_, at) => letter(`l${at}`, steps + at + 1, `question ${at}?`))
  const last = steps + letters + 1
  return [{ id: "prompt", type: "user", time: { created: 0 }, text: "ship it" } satisfies Message, ...messages, ...answers, step("live", last, [text("Work")])]
}

/** `initial` as the host's store holds it, with what a scrolled-up TUI reads of it. */
export function world(initial: ReadonlyArray<Message>) {
  const [store, setStore] = createStore<{ messages: Array<Message> }>({ messages: [...initial] })
  const edit = (change: (messages: Array<Message>) => void) => setStore(produce((draft) => change(draft.messages)))
  const push = (id: string, part: Part) =>
    edit((messages) => {
      const at = messages.findIndex((message) => message.id === id)
      const found = messages[at]
      if (found?.type === "assistant") Object.assign(found, { content: [...found.content, part] })
    })
  /** One token of the newest step's words. */
  const token = (more: string) =>
    edit((messages) => {
      const found = messages.findLast((message) => message.type === "assistant")
      if (found?.type !== "assistant") return
      const part = found.content.at(-1)
      if (part && "text" in part) Object.assign(part, { text: part.text + more })
    })
  // Kept as the TUI keeps what it finds (opencode/host.ts).
  const messages = keepBy(store.messages, keptPer)
  return createRoot((dispose) => {
    const mounted = () => messages.slice(-MOUNTED)
    const [scrolled, setScrolled] = createSignal(0)
    const rows = (): ReadonlyArray<MessageRow> => mounted().map((message, at) => ({ messageID: message.id, row: at * 3 - 115 + scrolled() }))
    const read = withPage(EMPTY_INDEX, [{ id: "prompt", time: 0, text: "ship it" }], Option.none())
    const pin = createMemo(() => pinnedAsk(messages, rows(), read), NO_PIN)
    const notices = createMemo(() =>
      mounted().map((message) => ({
        answers: ownerAnswers(messages, message),
        own: isOwnerAnswer(messages, message),
        fold: noticeFold(messages, message.id),
        words: activityWords(message),
        apart: underAnswerRow(messages, message.id),
      })),
    )
    const learned = createMemo(() => withLoaded(read, messages))
    return { messages, edit, push, token, pin, notices, learned, measure: () => setScrolled((at) => at - 1), dispose }
  })
}
