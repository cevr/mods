// A child whose worker ends while the background shells it started are still running. Their results arrive after the
// end (the fork's `<background-result kind="shell">`, the wakes' settled-handles letter), each a synthetic message
// that resumes the session. A child the host resumes for them must END, never run agy again for the harness's own
// notice: its worker's answer is the one report its parent gets. Checks:
// - the agy worker answers and its parent has one report of it;
// - the shells' results reach the child (so the order happened);
// - the child runs one ACP turn only (the plugin logs one "worker … ended");
// - the parent still has exactly one report of the child, and the child is idle.
import { Duration, Effect, Option } from "effect"
import { cell, context, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { reportsOf } from "./handback-once.ts"

/** The cell the fake agy runs: three background shells still running when the turn ends. */
const SHELLS = `(async () => { const ids = []; for (let n = 1; n <= 3; n += 1) { const h = await tools.shell({ command: "sleep 6", background: true, description: "background " + n }); ids.push(h.id) } return "BG " + ids.join(" ") })()`

export const agyBackground: Scenario = {
  name: "agy-background",
  covers: ["mods/acp-agent/", "cmd/acp-agent/", "mods/kernel/", "cmd/kernel/", "mods/wake/", "cmd/wake/", "scenarios/fake-agy.ts"],
  always: false,
  server: true,
  limitMinutes: 6,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const parent = yield* session(server)
    const started = yield* cell(server, parent, printed("START", `tools.subagent({ agent: "agy", description: "background shells (lane: ${server.project})", prompt: ${quote(SHELLS)} }).then((h) => h.sessionID)`), "START", 60_000)
    const child = Option.getOrElse(started, () => "")
    const answered = yield* until(context(server, parent), (text) => reportsOf(text, child) > 0 && plain(text).includes("BG "), 90_000)
    // The shells end a few seconds after the worker did; their results go to the child and resume it.
    const arrived = yield* until(context(server, child), (text) => text.includes('<background-result kind="shell"'), 60_000)
    // Long enough for a resumed turn to run and end, were the child re-opened for the notices.
    yield* Effect.sleep(Duration.seconds(10))
    const turns = (logs: string) => logs.split("worker " + child + " ended").length - 1
    const logs = yield* server.logs
    const after = yield* context(server, parent)
    const listed = yield* cell(server, parent, printed("LIST", `tools.subagents({ action: "list" })`), "LIST", 60_000)
    const row = plain(Option.getOrElse(listed, () => "")).split("\n").find((line) => line.includes(child)) ?? ""
    return outcomeOf([
      [child.startsWith("ses_") && answered.held, `the agy worker answers and its parent has one report of it (${child || "no child"})`],
      [arrived.held, `the shells' results reached the child (so the order happened)`],
      [turns(logs) === 1, `the child ran one ACP turn only (${turns(logs)})`],
      [reportsOf(after, child) === 1, `the parent still has one report of the child (${reportsOf(after, child)})`],
      [/ended: completed/.test(row) && !/running/.test(row), `the child is idle (${row.slice(0, 200) || "no row"})`],
    ], [
      "note: the child's log lines: " + (logs.split("\n").filter((line) => line.includes(child)).join(" | ").slice(0, 600)),
    ])
  }),
}