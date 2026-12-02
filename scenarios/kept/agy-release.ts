// A stop of an idle agy child goes to the acp-agent plugin through the host's own release hook (ExternalAgent.release),
// and ends the agy it kept: the child answers, its agy stays for a follow-up, the parent stops it, the plugin logs the
// host's release of that child, and no agy process is left. Needs a fork whose external agents are released
// (feat/quiet-reports); on one without, the kernel's release call is the fallback and this scenario fails.
import { Effect, Option } from "effect"
import { cell, context, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { agyProcs } from "./agy-held.ts"
import { reportsOf } from "./handback-once.ts"

const WORD = "RELEASED_IDLE_3"

export const agyRelease: Scenario = {
  name: "agy-release",
  covers: ["mods/acp-agent/", "cmd/acp-agent/", "mods/kernel/", "cmd/kernel/", "scenarios/fake-agy.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const mine = agyProcs(scratch.root)
    const parent = yield* session(server)
    const started = yield* cell(server, parent, printed("START", `tools.subagent({ agent: "agy", description: "release me (lane: ${server.project})", prompt: ${quote(quote(WORD))} }).then((h) => h.sessionID)`), "START", 60_000)
    const child = Option.getOrElse(started, () => "")
    const answered = yield* until(context(server, parent), (text) => reportsOf(text, child) > 0 && plain(text).includes(WORD), 60_000)
    const kept = yield* mine
    const stopped = yield* cell(server, parent, printed("STOP", `tools.subagent.handle(${quote(child)}).then((h) => h.stop()).then(() => "ok", (e) => "ERR " + e.message)`), "STOP", 60_000)
    // The whole log, by the child's own id: a slice by length is not where a new line lands when the log folder holds
    // other files after the server's log (the stall plugin's profiles of a slow server).
    const line = `acp-agent: the host released ${child}`
    const released = yield* until(server.logs, (logs) => logs.includes(line), 20_000)
    const left = (yield* until(mine, (procs) => procs.length === 0, 20_000)).value
    return outcomeOf([
      [child.startsWith("ses_") && answered.held, `the agy child answers (${child || Option.getOrElse(started, () => "no answer")})`],
      [kept.length > 0, `its agy is kept while it is idle (${kept.length} processes)`],
      [Option.getOrElse(stopped, () => "ERR") === "ok", `the parent stops it (${Option.getOrElse(stopped, () => "no answer")})`],
      [released.held, "the host's release reaches the plugin"],
      [left.length === 0, `no agy process is left (${left.join("; ") || "none"})`],
    ])
  }),
}
