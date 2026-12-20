// The open fold's header pinned over the transcript (mods/prime/fold-pin.ts, tui/transcript.tsx FoldPin), played on
// the simulated TUI (sim-tui/) for prime-fold-pin.sim.test.tsx (120 columns) and prime-fold-pin-narrow.sim.test.tsx
// (37): one ask whose run of work folds to one activity row; a click opens it; scrolled to the bottom its header is
// gone and the pin draws it as the transcript's first row; scrolled up, it draws under the pinned prompt; a click on
// it folds the run again, its folded row in view.
import { Effect } from "effect"
import * as App from "../../sim-tui/app.ts"
import { called, type Model, ranRead, ranShell, reasoning, text } from "../../sim-tui/server.ts"

export const ASK = "Sweep the plan."
export const DONE = "Swept."
/** The transcript's first row, under the one-row top bar. */
export const FIRST = 1
const CHECKS = 12

/** One step of work (a thought and a command a check, two reads, three tools), taller than the view, then the answer. */
export const model: Model = ({ step }) =>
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
    [text(DONE)],
  ][step] ?? []

/** A row the activity row draws: `+` folded, `−` open, then its words (the 2 thoughts the run counts lead them). */
export const header = (mark: "+" | "−") => (line: string) => line.trimStart().startsWith(`${mark} `) && /\d+ (thought|command|read|tool)/.test(line)

export type Frames = {
  readonly open: ReadonlyArray<string>
  readonly bottom: ReadonlyArray<string>
  readonly away: ReadonlyArray<string>
  readonly folded: ReadonlyArray<string>
}

const done = (shown: ReadonlyArray<string>) => shown.join("\n").includes(DONE) && !shown.join("\n").includes("Executing")

export const play = (boot: App.BootOptions, key: string, seed: number) =>
  App.seed(boot, { key, seed, model, title: () => "sweep" }, (tui) =>
    Effect.gen(function* () {
      const wheel = (direction: "up" | "down") => tui.mouse({ action: "scroll", x: 10, y: 8, direction })
      const click = (y: number) =>
        Effect.gen(function* () {
          yield* tui.mouse({ action: "move", x: 4, y })
          yield* tui.mouse({ action: "down", x: 4, y })
          yield* tui.mouse({ action: "up", x: 4, y })
        })
      yield* tui.type(ASK)
      yield* tui.press({ name: "enter" })
      yield* tui.until("done", done)
      yield* tui.advance(300)
      yield* click(tui.text().findIndex(header("+")))
      yield* tui.until("open", (shown) => shown.some(header("−")))
      yield* tui.advance(300)
      const open = tui.text()
      // Down to the bottom: the open row's header leaves the screen and the answer shows.
      for (let step = 0; step < 40 && !(done(tui.text()) && !tui.text().slice(FIRST + 1).some(header("−"))); step++) {
        yield* wheel("down")
        yield* tui.advance(150)
      }
      yield* tui.advance(300)
      const bottom = tui.text()
      // Up a little, into the run's rows: the prompt pins over the first row.
      for (let step = 0; step < 40 && !(tui.text()[FIRST] ?? "").includes(`┃ ${ASK}`); step++) {
        yield* wheel("up")
        yield* tui.advance(150)
      }
      yield* tui.advance(300)
      const away = tui.text()
      // The pinned header folds the run (with none pinned there is nothing to press, and the run stays open).
      const pinned = away.findIndex(header("−"))
      if (pinned >= 0) {
        yield* click(pinned)
        yield* tui.until("folded", (shown) => shown.some(header("+")))
      }
      yield* tui.advance(300)
      if (process.env.FOLD_PIN_DEBUG) console.log([open, bottom, away, tui.text()].map((f) => f.join("\n")).join("\n=====\n"))
      return { open, bottom, away, folded: tui.text() } satisfies Frames
    }),
  )
