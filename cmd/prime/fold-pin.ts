// The open fold's header pinned over the transcript (mods/prime/fold-pin.ts, tui/transcript.tsx FoldPin), played on
// the simulated TUI (sim-tui/) for prime-fold-pin.sim.test.tsx (120 columns) and prime-fold-pin-narrow.sim.test.tsx
// (37). Short: one ask whose run of work folds to one activity row, then a one-line answer; a click opens the row;
// scrolled to the bottom its header is gone and the pin draws it as the transcript's first row; scrolled up, it draws
// under the pinned prompt; a click on it folds the run again. Tall: the same with an answer taller than the view, so
// the view stays scrolled up once the run folds: the folded row lands right under the pinned prompt, in view.
import { Boolean as Bool, Effect } from "effect"
import * as App from "../../sim-tui/app.ts"
import { called, type Model, ranRead, ranShell, reasoning, text } from "../../sim-tui/server.ts"

export const ASK = "Sweep the plan."
export const DONE = "Swept."
/** The tall answer's last line. */
export const LAST = "- swept item 30"
/** The transcript's first row, under the one-row top bar. */
export const FIRST = 1
const CHECKS = 12
const TALL = [DONE, "", ...Array.from({ length: 30 }, (_, index) => `- swept item ${String(index + 1).padStart(2, "0")}`)].join("\n")

/** One step of work (a thought and a command a check, two reads, three tools), taller than the view, then the answer. */
const model =
  (answer: string): Model =>
  ({ step }) =>
    [
      [
        reasoning("Read the plan."),
        ranRead({ id: "call_read_a", path: "plan.md", output: "plan" }),
        ranRead({ id: "call_read_b", path: "notes.md", output: "notes" }),
        ...Array.from({ length: CHECKS }, (_, index) => [
          reasoning(`Run check ${index + 1}.`),
          ranShell({ id: `call_check_${index}`, command: `bun run check-${index + 1}`, output: "ok\n" }),
        ]).flat(),
        ...Array.from({ length: 3 }, (_, index) => called({ id: `call_todo_${index}`, tool: "todowrite", input: { todos: [] }, output: "[]" })),
      ],
      [text(answer)],
    ][step] ?? []

/** A row the activity row draws: `+` folded, `−` open, then its words. */
export const header = (mark: "+" | "−") => (line: string) => line.trimStart().startsWith(`${mark} `) && /\d+ (thought|command|read|tool)/.test(line)

export type Frames = {
  /** Opened, its header in view. */
  readonly open: ReadonlyArray<string>
  /** Short only: at the bottom, its header scrolled off. */
  readonly bottom: ReadonlyArray<string>
  /** Scrolled up into its rows, the prompt pinned. */
  readonly away: ReadonlyArray<string>
  /** After a click on the pinned header. */
  readonly folded: ReadonlyArray<string>
}

const joined = (shown: ReadonlyArray<string>) => shown.join("\n")
/** A row of the run's own (a check's thought or command) shows below the pinned rows. */
const inRun = (shown: ReadonlyArray<string>) => shown.slice(FIRST + 2).some((line) => /check[ -]\d/.test(line))
const asked = (shown: ReadonlyArray<string>) => (shown[FIRST] ?? "").includes(`┃ ${ASK}`)

export const play = (boot: App.BootOptions, key: string, seed: number, tall: boolean) =>
  App.seed(boot, { key: `${key}-${Bool.match(tall, { onTrue: () => "tall", onFalse: () => "short" })}`, seed, model: model(Bool.match(tall, { onTrue: () => TALL, onFalse: () => DONE })), title: () => "sweep" }, (tui) =>
    Effect.gen(function* () {
      const wheel = (direction: "up" | "down") => tui.mouse({ action: "scroll", x: 10, y: 8, direction })
      const scrollUntil = (direction: "up" | "down", ready: (shown: ReadonlyArray<string>) => boolean) =>
        Effect.gen(function* () {
          for (let step = 0; step < 60 && !ready(tui.text()); step++) {
            yield* wheel(direction)
            yield* tui.advance(150)
          }
          yield* tui.advance(300)
          return tui.text()
        })
      const click = (y: number) =>
        Effect.gen(function* () {
          yield* tui.mouse({ action: "move", x: 4, y })
          yield* tui.mouse({ action: "down", x: 4, y })
          yield* tui.mouse({ action: "up", x: 4, y })
        })
      yield* tui.type(ASK)
      yield* tui.press({ name: "enter" })
      const end = Bool.match(tall, { onTrue: () => LAST, onFalse: () => DONE })
      yield* tui.until("done", (shown) => joined(shown).includes(end) && !joined(shown).includes("Executing"))
      yield* tui.advance(300)
      // Up to the folded row, clear of the pinned prompt, and open it.
      yield* scrollUntil("up", (shown) => shown.findIndex(header("+")) > FIRST + 1)
      yield* click(tui.text().findIndex(header("+")))
      yield* tui.until("open", (shown) => shown.some(header("−")))
      yield* tui.advance(300)
      const open = tui.text()
      // Short: down to the bottom, where the open row's header has left the screen and nothing is away.
      let bottom: ReadonlyArray<string> = []
      if (!tall) bottom = yield* scrollUntil("down", (shown) => joined(shown).includes(DONE) && !shown.slice(FIRST + 1).some(header("−")))
      // Down past the header (tall: to the answer), then up into the run's rows, the prompt pinned.
      if (tall) yield* scrollUntil("down", (shown) => joined(shown).includes(LAST))
      const away = yield* scrollUntil("up", (shown) => asked(shown) && inRun(shown))
      // The pinned header folds the run (with none pinned there is nothing to press, and the run stays open).
      const pinned = away.findIndex(header("−"))
      if (pinned >= 0) {
        yield* click(pinned)
        yield* tui.until("folded", (shown) => !shown.some(header("−")))
      }
      yield* tui.advance(300)
      return { open, bottom, away, folded: tui.text() } satisfies Frames
    }),
  )
