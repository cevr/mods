// No count holds agy starts through the host's subagent tool: here the pool tracks no agy login (none in its own
// logins folder), so seventeen starts, past the sixteen the agent once capped them at, all run, none held and none an
// error; the seventeenth hands its reply back while sixteen hang. How many run where the pool tracks a login is its
// width (mods/acp-agent/admission.ts; a narrow width holds a start and never fails it: model.test.ts). No agy process
// is left after the stops. Needs a fork whose external agents may admit (ExternalAgent.admit, feat/quiet-reports).
import { Effect, Option } from "effect"
import { table } from "../../scripts/leaks.ts"
import { cell, context, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { reportsOf } from "./handback-once.ts"

/** This run's fake agy processes (their command lines name its scratch). */
export const agyProcs = (scratch: string) => Effect.sync(() => table().filter((proc) => proc.args.includes("fake-agy.ts") && proc.args.includes(scratch)).map((proc) => proc.args.slice(-80)))

/** How many of the starts hang: as many as the agent once capped workers at. */
const HANGING = 16

const WORD = `HELD_RAN_${HANGING + 1}`

/** HANGING + 1 agy starts, one after another; each start's child, launch status as the handle reads it, and reason. */
const starts = (lane: string) => `(async () => { const out = []; for (let n = 1; n <= ${HANGING + 1}; n += 1) { const h = await tools.subagent({ agent: "agy", description: "held w" + n + " (lane: ${lane})", prompt: n <= ${HANGING} ? "HANG " + n : ${quote(quote(WORD))} }); out.push([h.sessionID, h.observation?.phase?._tag ?? "none", h.observation?.phase?.reason ?? ""].join(" ")) } return out.join(" ||| ") })()`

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
    const fifth = rows[HANGING] ?? []
    const fifthID = fifth[0] ?? ""
    const ran = yield* until(context(server, parent), (text) => reportsOf(text, fifthID) > 0 && plain(text).includes(WORD), 90_000)
    const rest = yield* cell(server, parent, printed("STOPS", stop(ids.slice(0, HANGING))), "STOPS", 60_000)
    const left = (yield* until(mine, (procs) => procs.length === 0, 20_000)).value
    return outcomeOf([
      [rows.length === HANGING + 1 && ids.every((id) => id.startsWith("ses_")), `${HANGING + 1} agy starts answer, none an error (${said.slice(0, 300)})`],
      [rows.every((row) => row[1] !== "Held"), `none is held, the one past sixteen included (${rows.map((row) => row[1]).join(",")})`],
      [ran.held, "the seventeenth runs while sixteen hang, and hands its reply back"],
      [!Option.getOrElse(rest, () => "ERR").includes("ERR"), `the rest stop (${Option.getOrElse(rest, () => "no answer").slice(0, 200)})`],
      [left.length === 0, `no agy process is left (${left.join("; ") || "none"})`],
    ], [`note: starts answered: ${said.slice(0, 600)}`])
  }),
}
