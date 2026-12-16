// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The notices other programs put in a session (the host's `◈` notice row: a settled-handles letter, a monitor's
// fire, mail) in the Prime transcript on the simulated TUI (sim-tui/), on a phone's 40 columns, at its first SEEDS
// seeds: a run of them with nothing else drawn between reads as one line that tallies them by kind, the calls
// summed, never as handles (`◈ 5 calls ended, 1 monitor, 1 message`); a prompt or a reply breaks the run; a lone letter folds too
// (`◈ 1 call ended`); a click on the line opens each notice's own row under it, and the next closes it
// (mods/prime/notices.ts). Drawing only: the session keeps every message as it was delivered.
import { Effect, Match, Schema } from "effect"
import * as App from "../../sim-tui/app.ts"
import type { Model } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-notices.sim.test.tsx"
/** Seeds this file runs: a seed opens one session at rest, well under a second of CPU. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 40, height: 40 }

App.bootTest(BOOT)

/** No prompt is sent in this scenario. */
const model: Model = () => []
const asJson = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))
/** The wakes' settled-handles letter (mods/wake/handle.ts `letterOf`): its title counts the handles. */
const handles = (count: number) => {
  const counted = `${count} ${Match.value(count).pipe(Match.when(1, () => "handle"), Match.orElse(() => "handles"))}`
  return {
    text: `${counted} settled. Read each with \`await tools.handles.get(id)\`.\n- sh_${count} shell: settled at 10:00`,
    description: `${counted} settled`,
    metadata: asJson({ source: "handles", handles: [], more: 0 }),
  }
}
const MONITOR = { text: "Monitor w000005 changed.", description: "monitor w000005 changed · The deploy", metadata: asJson({ source: "wake", kind: "monitor" }) }
const MAIL = { text: "✉ Message from a session.", description: "Message from the builder", metadata: asJson({ source: "mail" }) }
const LINE = "◈ 5 calls ended, 1 monitor, 1 message"
/** When each turn ended, in the double's clock (tui/notice.tsx StepEnd). */
const ENDED = "10:00 AM ET · 15:00 UTC"

const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
/** The transcript from the first prompt to the last notice, each line trimmed, blank lines dropped. */
const transcript = (frame: ReadonlyArray<string>) => {
  const lines = frame.map((line) => line.trim())
  const start = lines.findIndex((line) => line.includes("Start."))
  const end = lines.findLastIndex((line) => line.includes("◈"))
  return lines.slice(start, end + 1).filter((line) => line !== "")
}
const cellOf = (frame: ReadonlyArray<string>, words: string) => {
  const y = frame.findIndex((line) => line.includes(words))
  const line = frame[y] ?? ""
  return { x: Array.from(line.slice(0, line.indexOf(words))).length + 1, y }
}

seeded("a run of notices is one line tallying them by kind; a prompt breaks it; a click opens each notice's own row", ({ seed, expect }) =>
  App.seed(BOOT, { key: "prime-notices", seed, model }, (tui) =>
    Effect.gen(function* () {
      const session = tui.server.session({ title: "Notices" })
      tui.server.history(session, [{ ask: "Start.", steps: ["Begun."] }])
      for (const notice of [handles(3), handles(1), handles(1), MONITOR, MAIL]) tui.server.notice(session, notice)
      tui.server.history(session, [{ ask: "Next.", steps: ["Done."] }])
      tui.server.notice(session, handles(1))
      yield* tui.navigate(session)
      yield* tui.until("the notices", has("Done."))
      yield* tui.advance(1_000)
      const folded = transcript(tui.text())
      expect(folded).toEqual(["┃ Start.", "Begun.", ENDED, LINE, "┃ Next.", "Done.", ENDED, "◈ 1 call ended"])
      // Every line fits the phone's row.
      expect(tui.text().every((line) => Array.from(line.trimEnd()).length <= 40)).toBe(true)

      const at = cellOf(tui.text(), LINE.slice(2))
      yield* tui.mouse({ action: "move", ...at })
      yield* tui.advance(200)
      yield* tui.mouse({ action: "down", ...at })
      yield* tui.mouse({ action: "up", ...at })
      yield* tui.until("the run opened", has("3 background calls ended"))
      yield* tui.advance(300)
      expect(transcript(tui.text())).toEqual([
        "┃ Start.",
        "Begun.",
        ENDED,
        LINE,
        "◈ 3 background calls ended",
        "◈ 1 background call ended",
        "◈ 1 background call ended",
        "◈ monitor w000005 changed · The",
        "deploy",
        "✉ Message from the builder",
        "┃ Next.",
        "Done.",
        ENDED,
        "◈ 1 call ended",
      ])
      const again = cellOf(tui.text(), LINE.slice(2))
      yield* tui.mouse({ action: "move", ...again })
      yield* tui.advance(200)
      yield* tui.mouse({ action: "down", ...again })
      yield* tui.mouse({ action: "up", ...again })
      yield* tui.until("the run closed", (frame) => !has("3 background calls ended")(frame))
      expect(transcript(tui.text())).toEqual(folded)
    }),
  ),
)

App.closeTest()
