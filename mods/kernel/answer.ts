// What one kernel call answers, folded from the events the call recorded: the
// notes on what happened to the kernel, then the cell's output and display,
// or the reason the worker was lost.
import type { Fold } from "@dotfiles/decider/decider"
import { Array as Arr, Match, Option } from "effect"
import { lineWords, stoppedWords, unrunWords, type Standing } from "./cell-line.ts"
import type { Engine } from "./engine.ts"
import { MAX_CONTINUATIONS } from "./limits.ts"
import { viewOf } from "./output.ts"
import { byRoutine } from "./routine.ts"
import type { CutNote, Event } from "./session.ts"
import { showed, showOnce, type Shown } from "./shown.ts"
import { statusLines } from "./status.ts"

/** How the call ended: the cell ran (and threw or not), or the worker was lost under it. */
export type Outcome =
  | { readonly _tag: "Pending" }
  | {
      readonly _tag: "Ran"
      readonly ok: boolean
      readonly output: string
      readonly display: string
      readonly attached: ReadonlyArray<string>
      readonly cut: Option.Option<CutNote>
      /** The calls it left running past their holds, each by its handle. */
      readonly kept: ReadonlyArray<{ readonly name: string; readonly handle: string }>
      /** Its turn ended and it runs on: its handle, and where it stood. */
      readonly runsOn: Option.Option<Standing & { readonly handle: string; readonly unkept?: boolean }>
    }
  | { readonly _tag: "Lost"; readonly message: string }

export interface CellAnswerState {
  readonly notes: ReadonlyArray<string>
  readonly outcome: Outcome
}

const note = (state: CellAnswerState, text: string): CellAnswerState => ({ ...state, notes: [...state.notes, text] })

/** The most characters a new kernel's notice takes. */
export const MAX_NOTICE_CHARS = 160
/** The most lost names a notice gives; the rest are a count. */
const NOTICE_NAMES = 3
/** The most unkept bindings a cell's note names; the rest are a count. */
export const MAX_UNKEPT_NAMED = 8

const plural = (count: number, one: string) => {
  if (count === 1) return `1 ${one}`
  return `${count} ${one}s`
}

/** The names past those shown, as a count after `lead`; nothing when none are left. */
const more = (rest: number, lead: string) => {
  if (rest === 0) return ""
  return `${lead}and ${rest} more`
}

/** How a notice ends on each engine: it names the call that lists what the kernel holds. */
const NOTICE_TAIL: Record<Engine, string> = { bun: "; kernel.bindings() lists what it holds]", psychoscript: "; kernel.bindings() lists what it holds]" }

/**
 * A new kernel that lost bindings, in one line within `MAX_NOTICE_CHARS`: the
 * counts, as many of the first three lost names as fit, and, on Bun, the call that
 * lists what it holds. The names it restored are never listed: a session
 * holds hundreds, and a planned restart is no news.
 */
export const startNotice = (restored: number, lost: ReadonlyArray<string>, engine: Engine = "bun"): string => {
  const head = `[new kernel; ${plural(restored, "binding")} restored, ${lost.length} lost`
  const tail = NOTICE_TAIL[engine]
  for (let shown = Math.min(NOTICE_NAMES, lost.length); shown > 0; shown--) {
    const line = `${head}: ${lost.slice(0, shown).join(", ")}${more(lost.length - shown, " ")}${tail}`
    if (line.length <= MAX_NOTICE_CHARS) return line
  }
  return `${head}${tail}`
}

/** The bindings a cell made that a restart loses: at most `MAX_UNKEPT_NAMED` by name, then a count. */
export const unkeptNote = (unkept: ReadonlyArray<{ readonly name: string; readonly reason: string }>): string => {
  const named = unkept.slice(0, MAX_UNKEPT_NAMED).map((item) => `${item.name} (${item.reason})`)
  return `[not kept across restarts: ${named.join(", ")}${more(unkept.length - named.length, " … ")}]`
}

/** A cell whose bindings were not stored this time: storing them took past `ms`, the wait it may take. */
export const unsavedNote = (ms: number): string =>
  `[bindings not saved this time: storing them took past the ${ms / 1000} s this cell may wait; they live on in this kernel, and the next cell's save stores them]`

/** A cell that ran on and ended, its kernel gone before what it set was stored. */
export const endUnsavedNote = "[what this cell set since its answer was not saved: the kernel ended before it was stored]"

/** The bytes of bindings past which every cell's answer names how much the kernel holds, so the session can drop them. */
export const HELD_NOTE_BYTES = 20 * 1000 * 1000

/** A kernel that holds `bytes` of bindings: how many MB, and the largest by name. */
export const heldNote = (bytes: number, largest: ReadonlyArray<string>): string =>
  `[this kernel holds ${Math.round(bytes / 1_000_000)} MB of bindings${Arr.match(largest, { onEmpty: () => "", onNonEmpty: (names) => `; the largest: ${names.join(", ")}` })}]`

/** Why a cell was cut, as its answer's first line says it. */
const WHY = {
  waiting: "its calls waited the kernel's waiting bound",
  idle: "it was asleep when its compute ran out",
  compute: "it computed past its compute limit",
  started: "a call it awaited answered with work still running",
  asking: "a permission ask stood open past its limit",
  status: "this session's prompt cache neared the end of its lifetime while its calls ran",
  timer: "it sat idle on a timer, with no call in flight, past the kernel's waiting bound",
} as const

/** Calls by name, with the handle each became when it has one. */
const named = (calls: ReadonlyArray<{ readonly name: string; readonly handle?: string }>) =>
  calls.map((call) => Option.match(Option.fromUndefinedOr(call.handle), { onNone: () => call.name, onSome: (handle) => `${call.name} → ${handle}` })).join(", ")

/** A map's items in flight: how many, and each by its handle or item. */
const runningOf = (running: ReadonlyArray<string>) => {
  if (running.length === 0) return "0 running"
  return `${running.length} running (${running.join(", ")})`
}

/** The calls a cell left running past their holds, in one line after its display: nothing when it left none. */
export const keptLines = (kept: ReadonlyArray<{ readonly name: string; readonly handle?: string }>): ReadonlyArray<string> => {
  const { waking, routine } = byRoutine(kept)
  return [
    ...Arr.filter([`[still running, each a handle whose end wakes this session: ${named(waking)}]`], () => waking.length > 0),
    ...Arr.filter([`[still running, each a handle whose failure wakes this session; its success comes with the next request: ${named(routine)}]`], () => routine.length > 0),
  ]
}

/** The line of a cell that runs on past its answer, or of one that no registry could keep and was stopped there. */
export const runsOnLine = (cell: Standing & { readonly handle: string; readonly unkept?: boolean }): string => {
  const stopped = `[stopped: the cell's turn ended at ${lineWords(cell)} and no handle registry could keep it, so what it waited on may have run${Option.match(unrunWords(cell), { onNone: () => "", onSome: (words) => `, ${words}` })}, and nothing will wake for it]`
  if (cell.unkept === true) return stopped
  return `[still running: ${cell.handle}, at ${lineWords(cell)}. It runs on to its last line, and its end wakes this session with the rest. Stop it with tools.handles.cancel("${cell.handle}")]`
}

/**
 * A cut cell's lines, after its output (spec "How a cell ends"): why it ended and that the code after did not run,
 * then each kind of call the cut names, each `tools.map` in flight, and what a poll should be instead. Nothing for a
 * cell that ran to its end.
 */
export const cutLines = (cut: Option.Option<CutNote>, engine: Engine = "bun"): ReadonlyArray<string> =>
  Option.match(cut, { onNone: () => [], onSome: (each) => linesOf(each, CUT_WORDS[engine]) })

/** What a cut says on each engine. */
const CUT_WORDS: Record<Engine, { readonly retired: (calls: number) => string; readonly startSeveral: string }> = {
  bun: {
    retired: (calls) => `Bindings kept; this kernel was retired, and kernel.cut lists the ${plural(calls, "call")} it made`,
    startSeveral: "tools.start.<tool>(…) or tools.map(items, fn)",
  },
  // Bun's words: the same kernel.cut, tools.map and kept bindings.
  psychoscript: {
    retired: (calls) => `Bindings kept; this kernel was retired, and kernel.cut lists the ${plural(calls, "call")} it made`,
    startSeveral: "tools.start.<tool>(…) or tools.map(items, fn)",
  },
}

/** Why it ended, what of it did not run, and what stands. A cell that found as many running on as may says so. */
const headOf = (cut: CutNote, words: (typeof CUT_WORDS)[Engine]): string => {
  const why = Option.match(Option.fromUndefinedOr(cut.full), {
    onNone: () => `${WHY[cut.reason]}; the code after it did not run`,
    onSome: (at) => `${WHY[cut.reason]}, and ${MAX_CONTINUATIONS} cells run on already, the most at once; it stopped in ${lineWords(at)}${Option.match(unrunWords(at), { onNone: () => "", onSome: (unrun) => `; ${unrun}` })}`,
  })
  if (cut.spared === true) return `[cut: ${why}. Bindings kept; kernel.cut lists the ${plural(cut.calls, "call")} it made]`
  return `[cut: ${why}. ${words.retired(cut.calls)}]`
}

const linesOf = (cut: CutNote, words: (typeof CUT_WORDS)[Engine]): ReadonlyArray<string> => {
  const lines = [headOf(cut, words)]
  const running = Option.getOrElse(Option.fromUndefinedOr(cut.running), () => [])
  if (running.length > 0) lines.push(...statusLines(running.map((call) => ({ ...call, last: Option.fromUndefinedOr(call.last) }))))
  else lines.push(...keptLines(cut.detached))
  if (cut.interrupted.length > 0) lines.push(`[stopped at the bound; each may have run, and nothing will wake for it: ${named(cut.interrupted)}]`)
  if (cut.finished.length > 0) lines.push(`[finished before the cut: ${named(cut.finished)}]`)
  if (cut.started.length > 0)
    lines.push(`[started, still running; each tells its own end: ${named(cut.started)}. To start several and go on, write ${words.startSeveral}]`)
  for (const map of cut.maps) {
    lines.push(`[map of ${map.items}: ${map.finished} finished, ${runningOf(map.running)}, ${map.notStarted} not started; tools.map(kernel.cut.maps[i].remaining, fn) runs the rest]`)
  }
  if (cut.sleeps > 0) lines.push(`[it awaited ${plural(cut.sleeps, "timer")}: one call watches and wakes you, tools.start.job({ command, until })]`)
  return lines
}

/** The answer's fold on `engine`: the notes it writes name only what that engine's cells have. */
export const cellAnswerOf = (engine: Engine): Fold<CellAnswerState, Event> => ({
  initial: { notes: [], outcome: { _tag: "Pending" } },
  evolve: (state, event) =>
    Match.value(event).pipe(
      Match.tagsExhaustive({
        KernelReset: (event) => note(state, ["[kernel reset]", ...(event.stopped ?? []).map(({ handle, ...at }) => `[running cell ${handle} ${stoppedWords(at)}]`)].join("\n")),
        KernelStarted: (event): CellAnswerState => {
          // A start that lost nothing is no news.
          const lost = event.lost || []
          if (lost.length === 0) return state
          return note(state, startNotice((event.restored || []).length, lost, engine))
        },
        CellRan: (event): CellAnswerState => {
          const unkept = event.unkept.length === 0 ? state : note(state, unkeptNote(event.unkept))
          const unsaved = Option.match(Option.fromUndefinedOr(event.unsaved), { onNone: () => unkept, onSome: (ms) => note(unkept, unsavedNote(ms)) })
          const noted = Option.match(
            Option.filter(Option.fromUndefinedOr(event.held), (held) => held.bytes > HELD_NOTE_BYTES),
            { onNone: () => unsaved, onSome: (held) => note(unsaved, heldNote(held.bytes, held.largest)) },
          )
          return {
            ...noted,
            outcome: { _tag: "Ran", ok: event.ok, output: event.output, display: event.display, attached: event.attached ?? [], cut: Option.fromUndefinedOr(event.cut), kept: Option.getOrElse(Option.fromUndefinedOr(event.kept), () => []), runsOn: Option.fromUndefinedOr(event.runsOn) },
          }
        },
        KernelLost: (event): CellAnswerState => ({ ...state, outcome: { _tag: "Lost", message: event.message } }),
        KernelStopped: () => state,
      }),
    ),
})

/** The answer's fold on Bun. */
export const CellAnswer: Fold<CellAnswerState, Event> = cellAnswerOf("bun")

/**
 * The answer the model reads: `ok` false is the tool's error. `attached` is
 * set when a cell that did not throw attached files: the images to show after
 * the text (attachment.ts). A cell that threw attaches nothing.
 */
export interface Answer {
  readonly ok: boolean
  readonly text: string
  readonly attached?: ReadonlyArray<string>
}

const joined = (parts: ReadonlyArray<string>) => parts.filter((part) => part !== "").join("\n")

/** What the cell itself wrote: its output, then its display. */
const written = (outcome: Outcome): string =>
  Match.value(outcome).pipe(
    Match.tag("Ran", ({ output, display }) => joined([output.trimEnd(), display])),
    Match.orElse(() => ""),
  )

/**
 * The call's answer in at most about `viewChars` characters. A lost worker's
 * reason is read whole, after the notes; a call that recorded no outcome has
 * no output.
 */
export const read = (state: CellAnswerState, viewChars: number, engine: Engine = "bun"): Answer => answerWith(state, written(state.outcome), viewChars, engine)

/** An answer, and what the session was shown with it. */
export interface Told {
  readonly answer: Answer
  readonly shown: Shown
}

/**
 * The same answer for a session that was shown `shown`, with each long run it already read as one line (shown.ts), and
 * the record with this answer in it. Only what the cell wrote is looked at, before the cut, so the room goes to new
 * text: a failed cell's words and the kernel's notes are always whole.
 */
export const readOnce = (state: CellAnswerState, viewChars: number, engine: Engine, shown: Shown): Told => {
  const told = (body: string, known: Shown): Told => {
    const answer = answerWith(state, body, viewChars, engine)
    return { answer, shown: showed(known, answer.text) }
  }
  const body = written(state.outcome)
  if (state.outcome._tag !== "Ran" || !state.outcome.ok) return told(body, shown)
  const once = showOnce(shown, body)
  return told(once.text, once.shown)
}

/** The answer around `body`, what the cell wrote as the session reads it. */
const answerWith = (state: CellAnswerState, body: string, viewChars: number, engine: Engine): Answer => {
  const { notes, outcome } = state
  if (outcome._tag === "Lost") return { ok: false, text: [...notes, outcome.message].join("\n") }
  const text = joined(outcome._tag === "Ran" ? [...notes, body, ...keptLines(outcome.kept), ...Option.toArray(Option.map(outcome.runsOn, runsOnLine)), ...cutLines(outcome.cut, engine)] : notes)
  const ok = outcome._tag === "Ran" ? outcome.ok : true
  const attached = outcome._tag === "Ran" && ok && outcome.attached.length > 0 ? { attached: outcome.attached } : {}
  return { ok, text: viewOf(text === "" ? "(no output)" : text, viewChars), ...attached }
}
