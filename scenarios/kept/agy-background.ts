// A child whose worker ends while the background shell it started is still running. Its result arrives after the
// end (the fork's `<background-result kind="shell">`, the wakes' settled-handles letter), each a synthetic message
// that resumes the session. A child the host resumes for them must END, never run agy again for the harness's own
// notice: its worker's answer is the one report its parent gets. Checks:
// - the agy worker answers and its parent has one report of it;
// - the shell's result reaches the child (so the order happened);
// - the child runs one ACP turn only (the plugin logs one "worker … ended");
// - the parent still has exactly one report of the child, and the child is idle.
import { Effect, Option } from "effect"
import { cell, context, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { reportsOf } from "./handback-once.ts"

/** The cell the fake agy runs: one background shell still running when the turn ends. */
const SHELLS = `(async () => { const h = await tools.shell({ command: "sleep 6", background: true, description: "background one" }); return "BG " + h.id })()`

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
    const answered = yield* until(context(server, parent), (text) => reportsOf(text, child) > 0 && plain(text).includes("cell said"), 90_000)
    // The shells end a few seconds after the worker did; their results go to the child and resume it.
    const arrived = yield* until(context(server, child), (text) => plain(text).includes('<background-result kind="shell"'), 60_000)
    const turns = (logs: string) => logs.split("worker " + child + " ended").length - 1
    // Bounded: a child re-opened for the notice runs agy again within the time its shell took to end.
    yield* until(server.logs, (logs) => turns(logs) > 1, 10_000)
    const logs = yield* server.logs
    const after = yield* context(server, parent)
    const phase = yield* cell(server, parent, printed("PHASE", `tools.subagent.handle(${quote(child)}).then((h) => (h.observation?.phase?._tag ?? "none") + " " + (h.observation?.state ?? ""))`), "PHASE", 60_000)
    const said = plain(Option.getOrElse(phase, () => ""))
    return outcomeOf([
      [child.startsWith("ses_") && answered.held, `the agy worker answers and its parent has one report of it (${child || "no child"})`],
      [arrived.held, `the shell's result reached the child (so the order happened)`],
      [turns(logs) === 1, `the child ran one ACP turn only (${turns(logs)})`],
      [reportsOf(after, child) === 1, `the parent still has one report of the child (${reportsOf(after, child)})`],
      [said.includes("Settled") && !said.includes("Running"), `the child is settled, not running (${said.slice(0, 200) || "no answer"})`],
    ], [
      "note: the child's log lines: " + (logs.split("\n").filter((line) => line.includes(child)).join(" | ").slice(0, 600)),
    ])
  }),
}