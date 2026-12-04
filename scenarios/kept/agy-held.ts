// A held agy start through the host's subagent tool answers held, never an error, and runs once its hold opens: CAP
// agy children that hang take the CAP running slots, the next start answers "held" with the cap as its reason, and
// when one of them is stopped the held one runs and hands its reply back. No agy process is left after the stops.
// Needs a fork whose external agents may admit (ExternalAgent.admit, feat/quiet-reports).
import { Effect, Option } from "effect"
import { CAP } from "../../mods/acp-agent/admission.ts"
import { table } from "../../scripts/leaks.ts"
import { cell, context, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { reportsOf } from "./handback-once.ts"

/** This run's fake agy processes (their command lines name its scratch). */
export const agyProcs = (scratch: string) => Effect.sync(() => table().filter((proc) => proc.args.includes("fake-agy.ts") && proc.args.includes(scratch)).map((proc) => proc.args.slice(-80)))

const WORD = `HELD_RAN_${CAP + 1}`

/** CAP + 1 agy starts, one after another; each start's child, launch status as the handle reads it, and reason. */
const starts = (lane: string) => `(async () => { const out = []; for (let n = 1; n <= ${CAP + 1}; n += 1) { const h = await tools.subagent({ agent: "agy", description: "held w" + n + " (lane: ${lane})", prompt: n <= ${CAP} ? "HANG " + n : ${quote(quote(WORD))} }); out.push([h.sessionID, h.observation?.phase?._tag ?? "none", h.observation?.phase?.reason ?? ""].join(" ")) } return out.join(" ||| ") })()`

const stop = (ids: ReadonlyArray<string>) => `Promise.all(${quote([...ids])}.map((id) => tools.subagent.handle(id).then((h) => h.stop()).then(() => "ok", (e) => "ERR " + e.message))).then((all) => all.join(","))`

export const agyHeld: Scenario = {
  name: "agy-held",
  covers: ["mods/acp-agent/", "cmd/acp-agent/", "mods/kernel/", "cmd/kernel/", "mods/orchestrate/", "cmd/orchestrate/", "mods/subagents/", "scenarios/fake-agy.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const mine = agyProcs(scratch.root)
    const parent = yield* session(server)
    const said = Option.getOrElse(yield* cell(server, parent, printed("HELD", starts(server.project)), "HELD", 90_000), () => "")
    const rows = said.split(" ||| ").map((row) => row.split(" "))
    const ids = rows.map((row) => row[0] ?? "")
    const fifth = rows[CAP] ?? []
    const fifthID = fifth[0] ?? ""
    const before = reportsOf(yield* context(server, parent), fifthID)
    const stopped = yield* cell(server, parent, printed("STOP1", stop(ids.slice(0, 1))), "STOP1", 60_000)
    const ran = yield* until(context(server, parent), (text) => reportsOf(text, fifthID) > 0 && plain(text).includes(WORD), 90_000)
    const rest = yield* cell(server, parent, printed("STOPS", stop(ids.slice(1))), "STOPS", 60_000)
    const left = (yield* until(mine, (procs) => procs.length === 0, 20_000)).value
    return outcomeOf([
      [rows.length === CAP + 1 && ids.every((id) => id.startsWith("ses_")), `${CAP + 1} agy starts answer, none an error (${said.slice(0, 300)})`],
      [fifth[1] === "Held" && fifth.slice(2).join(" ").includes(`${CAP} agy workers already run`), `the one past the cap answers held on it (${fifth.join(" ").slice(0, 200)})`],
      [rows.slice(0, CAP).every((row) => row[1] !== "Held"), `the first ${CAP} are not held (${rows.slice(0, CAP).map((row) => row[1]).join(",")})`],
      [before === 0, `the held child has not reported before a slot opens (${before})`],
      [Option.getOrElse(stopped, () => "ERR") === "ok", `one hanging child stops (${Option.getOrElse(stopped, () => "no answer")})`],
      [ran.held, "the held child then runs and hands its reply back"],
      [!Option.getOrElse(rest, () => "ERR").includes("ERR"), `the rest stop (${Option.getOrElse(rest, () => "no answer").slice(0, 200)})`],
      [left.length === 0, `no agy process is left (${left.join("; ") || "none"})`],
    ], [`note: starts answered: ${said.slice(0, 600)}`])
  }),
}
