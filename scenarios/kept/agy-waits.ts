// An agy worker that waits on its own background work goes on with the result, as a regular session does: the fake agy
// runs a cell that starts a background shell and ends its turn saying WAITING (fake-agy.ts WAIT-ON-SHELL); the shell's
// end reaches the child as the harness's notice, the plugin gives agy that notice on its own conversation, and agy
// answers with what it carried. Checks:
// - the parent gets a report of the child that carries the shell's result, after anything the child said while it waited
//   (a report holds every answer the parent has not been given, in order: the waiting reply may come first, never last);
// - the shell's result reached the child, and agy ran two ACP turns (the task, then the result);
// - once the server settled the parent still has exactly one report of the child;
// - the parent stops the child and no agy process is left.
import { Effect, Option } from "effect"
import { cell, context, onceSettled, plain, printed, quote, session, until } from "../runner/drive.ts"
import { gate } from "../runner/kit.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { agyProcs } from "./agy-held.ts"
import { reportsOf } from "./handback-once.ts"

const RESULT = "SHELL_DONE_42"

/** The cell the fake agy runs: a background shell that prints RESULT once the scenario opens `url` (kit.ts `gate`), after the turn ended. */
const waits = (url: string) => `/* WAIT-ON-SHELL */ (async () => { const h = await tools.shell({ command: "curl -s ${url}; echo ${RESULT}", background: true, description: "the build" }); return "BG " + h.id })()`

export const agyWaits: Scenario = {
  name: "agy-waits",
  covers: ["mods/acp-agent/", "cmd/acp-agent/", "mods/kernel/", "cmd/kernel/", "mods/wake/", "cmd/wake/", "scenarios/fake-agy.ts"],
  always: false,
  server: true,
  limitMinutes: 5,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const mine = agyProcs(scratch.root)
    const page = yield* gate
    const parent = yield* session(server)
    const started = yield* cell(server, parent, printed("START", `tools.subagent({ agent: "agy", description: "waits on its build (lane: ${server.project})", prompt: ${quote(waits(page.url("build")))} }).then((h) => h.sessionID)`), "START", 60_000)
    const child = Option.getOrElse(started, () => "")
    const turns = (logs: string) => logs.split("worker " + child + " ended").length - 1
    // The turn that started the build ended while it runs: the build ends only now.
    yield* until(server.logs, (logs) => turns(logs) > 0, 60_000)
    yield* page.open("build")
    const answered = yield* until(context(server, parent), (text) => reportsOf(text, child) > 0, 120_000)
    const arrived = yield* until(context(server, child), (text) => plain(text).includes('<background-result kind="shell"') && plain(text).includes(RESULT), 30_000)
    const watched = yield* onceSettled(server, context(server, parent), (text) => reportsOf(text, child) === 1)
    const logs = yield* server.logs
    const stopped = yield* cell(server, parent, printed("STOP", `tools.subagent.handle(${quote(child)}).then((h) => h.stop()).then(() => "ok", (e) => "ERR " + e.message)`), "STOP", 60_000)
    const left = (yield* until(mine, (procs) => procs.length === 0, 20_000)).value
    // The child's reports in the parent's session: the background results that name it (not the waiting letter).
    const told = plain(answered.value).split("<background-result").slice(1).filter((block) => new RegExp(`^[^>]*sessionID="?${child}`).test(block)).join(" | ")
    return outcomeOf([
      [child.startsWith("ses_") && answered.held, `the parent gets a report of the agy child (${child || Option.getOrElse(started, () => "no answer")})`],
      [told.includes("notice said") && told.includes(RESULT) && told.lastIndexOf(RESULT) > told.lastIndexOf("WAITING"), `the report carries the shell's result, and it comes after the waiting reply (${told.slice(0, 400)})`],
      [arrived.held, "the shell's result reached the child"],
      [turns(logs) === 2, `agy ran two turns, the task and then the result (${turns(logs)})`],
      [watched.held, `once the server settled the parent has exactly one report of the child (${reportsOf(watched.value, child)})`],
      [Option.getOrElse(stopped, () => "ERR") === "ok", `the parent stops the child (${Option.getOrElse(stopped, () => "no answer")})`],
      [left.length === 0, `no agy process is left (${left.join("; ") || "none"})`],
    ])
  }),
}
