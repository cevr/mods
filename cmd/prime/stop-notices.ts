// The shared play of the stop-notice sims (prime-stop-notices-*.sim.test.tsx): the owner's recording's shape, a turn
// that ran a command and thought, then ended, and a background shell's stop notice that came in after it; once
// finished, once failed, and once beside other notices (a settled-handles letter, a worker's stop notice). Each case's
// transcript at the level the file opens on, then with the notice's line clicked open, at the width it is given.
import { Array as Arr, Effect, Schema } from "effect"
import * as App from "../../sim-tui/app.ts"
import { type Model, ranShell, reasoning, text } from "../../sim-tui/server.ts"

export type Ending = "completed" | "error"
export const ASK = {
  finished: "Run the turn script.",
  failed: "Run the turn script again.",
  beside: "Run it once more.",
  inRow: "Run it, then go on.",
} as const
const COMMAND = "sh /tmp/turn-a.sh 2>&1"
/** What the shell answered: more lines than a notice's head shows, as in the recording. */
export const OUTPUT = ["1 failure vitrine-storm-tests (LATEST, 1, 7)", "{", '  "message": "Server Error"', "}", "line 5", "line 6", "line 7"]
const asJson = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))
/** A background shell's stop notice as the shell tool delivers it: its answer inside the envelope, its command as its title. */
const shellNotice = (state: Ending) => ({
  text: `<background-result kind="shell" id="sh_1" state="${state}" command="${COMMAND}">\n${OUTPUT.join("\n")}\n</background-result>`,
  description: COMMAND,
  metadata: asJson({ source: "shell", state }),
})
const handles = { text: "1 handle settled. Read each with `await tools.handles.get(id)`.", description: "1 handle settled", metadata: asJson({ source: "handles" }) }
const worker = {
  text: '<background-result kind="subagent" id="w" state="completed">\nAll fixed.\n</background-result>',
  description: "Fix the parser",
  metadata: asJson({ source: "subagent", state: "completed", agent: "implementor" }),
}
/**
 * Each prompt's turn: a thought and a command, then a step that says nothing and ends the turn; the last prompt's turn
 * stays on its command, so the notices land right under the host's activity row, as one between two steps does.
 */
export const model: Model = ({ step, text: prompt }) =>
  [[reasoning("Start the script."), ranShell({ id: "call_a", command: COMMAND, output: "started\n" })], ...Arr.filter([[text("")]], () => prompt !== ASK.inRow)][step] ?? []

const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
/** The transcript from the prompt down, each line's end trimmed, blank lines kept between, the blank tail dropped. */
const transcript = (ask: string) => (frame: ReadonlyArray<string>) => {
  const lines = frame.map((line) => line.trimEnd())
  const start = lines.findIndex((line) => line === ` ┃ ${ask}`)
  const composer = lines.findLastIndex((line) => line === " ┃")
  const shown = lines.slice(start, composer)
  return shown.slice(0, shown.findLastIndex((line) => line !== "") + 1)
}
const cellOf = (frame: ReadonlyArray<string>, words: string) => {
  const y = frame.findIndex((line) => line.includes(words))
  const line = frame[y] ?? ""
  return { x: Array.from(line.slice(0, line.indexOf(words))).length + 1, y }
}

/** Each case's transcript, folded and clicked open, at `boot`'s width. */
export const play = (boot: App.BootOptions, key: string, seed: number, lines: Record<keyof typeof ASK, string>) =>
  App.seed(boot, { key, seed, model, title: () => "stop" }, (tui) =>
    Effect.gen(function* () {
      const frames: Record<string, { readonly folded: ReadonlyArray<string>; readonly opened: ReadonlyArray<string> }> = {}
      const after = {
        finished: [shellNotice("completed")],
        failed: [shellNotice("error")],
        beside: [handles, shellNotice("completed"), worker],
        inRow: [shellNotice("completed"), handles],
      }
      for (const each of ["finished", "failed", "beside", "inRow"] as const) {
        const ask = ASK[each]
        const root = tui.server.session({ title: ask })
        tui.server.enqueue(root, ask, "steer")
        yield* tui.advance(3_000)
        for (const notice of after[each]) tui.server.notice(root, notice)
        yield* tui.navigate(root)
        yield* tui.until(ask, has(lines[each]))
        yield* tui.advance(500)
        const folded = transcript(ask)(tui.text())
        const at = cellOf(tui.text(), lines[each])
        yield* tui.mouse({ action: "move", ...at })
        yield* tui.advance(200)
        yield* tui.mouse({ action: "down", ...at })
        yield* tui.mouse({ action: "up", ...at })
        yield* tui.advance(500)
        const opened = transcript(ask)(tui.text())
        frames[each] = { folded, opened }
      }
      return frames
    }),
  )
