// A subagent blocked on its question to its orchestrator past its cell's cut (the scenario server's KERNEL_WAIT_MS),
// on the scratch server with the scripted model: its parent gets no report while the question is open, and exactly one
// after the answer, and that report holds the worker's reply after the answer and nothing the worker said while it
// waited (the "questions updated" record message is no input of its own).
import { Effect, Option, Schema } from "effect"
import { cell, context, kernelCall, onceSettled, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { reportsOf } from "./handback-once.ts"

const QUESTION = "ASKHELD which port?"
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** The texts of the assistant messages in a session's context, in order. */
const said = (text: string) => [...plain(text).matchAll(/"type":"assistant"[^]*?"text":"((?:[^"\\]|\\.)*)"/g)].map((found) => found[1] ?? "")

/** The body of the one report of `child` in the parent's context. */
const reportOf = (text: string, child: string) => {
  const from = plain(text).split(`sessionID="${child}"`).at(1) ?? ""
  return from.slice(from.indexOf(">") + 1).split("</background-result>").at(0)?.trim() ?? ""
}

export const askHeldReport: Scenario = {
  name: "ask-held-report",
  covers: ["mods/questions/", "cmd/questions/", "mods/orchestrate/", "cmd/orchestrate/", "mods/kernel/", "cmd/kernel/", "mods/wake/", "cmd/wake/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const parent = yield* session(server)
    const ask = `await tools.ask_orchestrator({ questions: [{ question: ${quote(QUESTION)}, assume: "8080" }] })`
    const started = yield* cell(
      server,
      parent,
      printed("START", `tools.subagent({ agent: "worker", model: "sim/sim-model", description: "Held ask", prompt: ${quote(kernelCall(ask))} }).then((h) => h.sessionID)`),
      "START",
    )
    const child = Option.getOrElse(started, () => "")
    // The cut keeps the ask as a handle; the worker stays held while its question is open.
    const cut = yield* until(context(server, child), (text) => plain(text).includes("still running"), 60_000)
    const early = yield* onceSettled(server, context(server, parent), () => false, 15_000).pipe(Effect.map((read) => reportsOf(read.value, child)), Effect.orElseSucceed(() => -1))
    const answered = yield* cell(server, parent, printed("ANSWER", `tools.answer_subagent({ answers: [{ id: ${quote(`${child}:q1`)}, text: "3000" }] })`), "ANSWER")
    const heard = yield* until(context(server, parent), (text) => reportsOf(text, child) > 0, 90_000)
    const after = (yield* onceSettled(server, context(server, parent), (text) => reportsOf(text, child) <= 1)).value
    const worker = (yield* context(server, child))
    const replies = said(worker)
    const report = reportOf(after, child)
    const last = replies.at(-1) ?? ""
    return outcomeOf(
      [
        [child.startsWith("ses_"), `the parent's cell starts a worker (${child || "none"})`],
        [cut.held, "the worker's ask outlasts its cell's wait and is kept as a handle"],
        [early === 0, `no report while the question is open (${early})`],
        [Option.isSome(answered) && heard.held, `the answer goes (${Option.getOrElse(answered, () => "no answer").slice(0, 120)}) and a report comes`],
        [reportsOf(after, child) === 1, `exactly one report (${reportsOf(after, child)})`],
        [report === last.replaceAll("\\n", "\n").trim(), "the report is the worker's reply after the answer, and only it"],
      ],
      [`note: the worker said, in order: ${encodeJson(replies)}`, `note: the report: ${encodeJson(report)}`, `note: the worker's context: ${plain(worker).slice(-3000)}`],
    )
  }),
}
