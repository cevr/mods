// The agy worker pool holds a fifth start behind four running workers (latched, never an error), on the fake agy, and a
// stop of each leaves no agy or tool server process. The list is the judge of each worker's state: five starts typed in one
// cell come back before the fifth's admission is decided, so its own answer may still say it runs.
import { Effect, Option } from "effect"
import { table } from "../../scripts/leaks.ts"
import { cell, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"

/** This run's fake agy processes (their command lines name its scratch): the workers' `acp` sessions and their tool servers. */
const agyProcs = (scratch: string) => Effect.sync(() => table().filter((proc) => proc.args.includes("fake-agy.ts") && proc.args.includes(scratch)).map((proc) => proc.args.slice(-80)))

const start = (lane: string) => `(async () => { const all = []; for (const n of [1, 2, 3, 4, 5]) all.push(await tools.acp_agent({ action: "start", description: "worker agy w" + n + " — hang (lane: ${lane})", prompt: "HANG " + n }).then((r) => String(r).replace(/\\n/g, " ").slice(0, 300), (e) => "ERR " + e.message)); return all.join(" ||| ") })()`

export const agyLatch: Scenario = {
  name: "agy-latch",
  covers: ["mods/acp-agent/", "cmd/acp-agent/", "scenarios/fake-agy.ts", "mods/pool/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const mine = agyProcs(scratch.root)
    const id = yield* session(server)
    const started = Option.getOrElse(yield* cell(server, id, printed("STARTS", start(server.project)), "STARTS", 90_000), () => "")
    const answers = started.split(" ||| ").filter((answer) => answer !== "")
    const sessions = [...started.matchAll(/ses_[A-Za-z0-9]+/g)].map((found) => found[0])
    const running = yield* mine
    const listed = Option.getOrElse(yield* cell(server, id, printed("LIST", 'tools.acp_agent({ action: "list" })'), "LIST"), () => "")
    const ours = listed.split("\n").filter((row) => /worker agy w\d — hang/.test(row))
    const rows = { running: ours.filter((row) => /\s running\s/.test(row)).length, latched: ours.filter((row) => /\s latched\s/.test(row)) }
    const stops = yield* cell(server, id, printed("STOPS", `Promise.all(${quote(sessions)}.map((sessionID) => tools.acp_agent({ action: "stop", sessionID }).then(() => "ok", (e) => "ERR " + e.message)))`), "STOPS", 60_000)
    const left = (yield* until(mine, (procs) => procs.length === 0, 20_000)).value
    return outcomeOf([
      [answers.length === 5 && !answers.some((answer) => answer.startsWith("ERR")), `five starts answer, none an error (${answers.length})`],
      [rows.running === 4 && rows.latched.length === 1 && /4 agy workers already run/.test(rows.latched[0] ?? ""), `four run and the fifth latches behind them (${rows.running} running; "${(rows.latched[0] ?? "none").slice(0, 200)}")`],
      [running.length > 0, `the four run on the fake agy (${running.length} processes)`],
      [!Option.getOrElse(stops, () => "ERR").includes("ERR"), `each stops (${Option.getOrElse(stops, () => "no answer").slice(0, 200)})`],
      [left.length === 0, `no agy process is left (${left.join("; ") || "none"})`],
    ], [...answers.map((answer) => `note: start answered: ${answer.slice(0, 300)}`), `note: list: ${listed.slice(0, 1500)}`])
  }),
}
