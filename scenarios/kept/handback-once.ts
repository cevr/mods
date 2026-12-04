// A subagent's hand-back reaches its parent once and wakes it: the parent's cell starts a worker on the scripted
// model, the worker answers, and the parent's session holds exactly one report of it, with a turn of the parent after.
import { Effect, Option } from "effect"
import { cell, context, onceSettled, plain, printed, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"

const WORD = "HANDBACK_OK_7"

/** The reports of `child` in the parent's session: the background results that name it. */
export const reportsOf = (text: string, child: string) =>
  [...plain(text).matchAll(/<background-result[^>]*sessionID="?([^"\s>]+)/g)].filter((found) => found[1] === child).length

export const handbackOnce: Scenario = {
  name: "handback-once",
  covers: ["mods/orchestrate/", "cmd/orchestrate/", "mods/kernel/", "cmd/kernel/", "mods/wake/", "cmd/wake/", "mods/subagents/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const parent = yield* session(server)
    const started = yield* cell(
      server,
      parent,
      printed("START", `tools.subagent({ agent: "worker", model: "sim/sim-model", description: "Hand back once", prompt: "verify: say ${WORD}" }).then((h) => h.sessionID)`),
      "START",
    )
    const child = Option.getOrElse(started, () => "")
    const heard = yield* until(context(server, parent), (text) => reportsOf(text, child) > 0 && text.includes(WORD), 90_000)
    // A second report would come with the turns the first began (the parent's wake): by the time the server settled.
    const watched = yield* onceSettled(server, context(server, parent), (text) => reportsOf(text, child) <= 1)
    const after = watched.value
    const reports = reportsOf(after, child)
    const woke = after.lastIndexOf('"type":"assistant"') > after.lastIndexOf("<background-result")
    return outcomeOf([
      [child.startsWith("ses_"), `the parent's cell starts a worker (${Option.getOrElse(started, () => "no answer")})`],
      [heard.held, `its hand-back reaches the parent with the worker's answer`],
      [reports === 1, `exactly one report of it (${reports})`],
      [woke, "the parent takes a turn after it"],
    ], [`note: the parent's session ends: ${plain(after).slice(-1500)}`])
  }),
}
