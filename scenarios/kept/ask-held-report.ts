// A subagent blocked on its question to its orchestrator past its cell's cut (the scenario server's KERNEL_WAIT_MS),
// on the scratch server with the scripted model. Three askers, one parent:
// - cut: while the question is open the asker's model is asked nothing more and its parent gets no report; after the
//   answer the parent gets exactly one report, and its body is exactly the asker's one reply after the answer (the fork
//   joins every answer of a task into its report, so a reply made while waiting would show there);
// - archive: an asker archived while it waits stops within seconds and its parent is told exactly once (cancelled),
//   and nothing more comes after;
// - restart (measured, the follow-up's gap): a restart in the middle of the wait; the notes say what the asker then
//   says and what the parent's report holds.
import { Effect, Option, Schema } from "effect"
import { cell, context, kernelCall, onceSettled, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import type { Server } from "../runner/server.ts"
import { reportsOf } from "./handback-once.ts"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const Context = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Array(
      Schema.Struct({ type: Schema.String, content: Schema.optional(Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }))) }),
    ),
  }),
)
const decodeContext = Schema.decodeUnknownOption(Context)

/** The texts of the assistant messages in a session's context that said something, in order. */
const said = (text: string) =>
  Option.match(decodeContext(text), {
    onNone: () => ["(context unreadable)"],
    onSome: (read) =>
      read.data
        .filter((message) => message.type === "assistant")
        .map((message) => (message.content ?? []).flatMap((part) => Option.toArray(Option.fromUndefinedOr(part.text))).join(""))
        .filter((spoken) => spoken.length > 0),
  })

/** The body of the one report of `child` in the parent's context, and its state. */
const reportOf = (text: string, child: string) => {
  const from = plain(text).split(`sessionID="${child}"`).at(1) ?? ""
  return {
    state: /state="([^"]*)"/.exec(from)?.[1] ?? "",
    body: from.slice(from.indexOf(">") + 1).split("</background-result>").at(0)?.trim() ?? "",
  }
}

/** Past the cut: the scenario server's kernel wait (4 s), with room for the hold's one-second reads. */
const PAST_CUT_MS = 12_000

const pause = (ms: number) => Effect.sleep(`${ms} millis`)

/** The parent's cell starts a worker whose one cell asks `question`; its id once the parent holds the question. */
const asking = (server: Server, parent: string, question: string, mark: string) =>
  Effect.gen(function* () {
    const ask = `await tools.ask_orchestrator({ questions: [{ question: ${quote(question)}, assume: "8080" }] })`
    const started = yield* cell(
      server,
      parent,
      printed(mark, `tools.subagent({ agent: "worker", model: "sim/sim-model", description: ${quote(question)}, prompt: ${quote(kernelCall(ask))} }).then((h) => h.sessionID)`),
      mark,
    )
    const child = Option.getOrElse(started, () => "")
    const asked = yield* until(context(server, parent), (text) => plain(text).includes(question), 60_000)
    yield* pause(PAST_CUT_MS)
    return { child, asked: asked.held }
  })

const answering = (server: Server, parent: string, child: string, mark: string) =>
  cell(server, parent, printed(mark, `tools.answer_subagent({ answers: [{ id: ${quote(`${child}:q1`)}, text: "3000" }] })`), mark)

const running = (server: Server, child: string) => Effect.map(server.get("/api/session/active"), (text) => text.includes(child))

export const askHeldReport: Scenario = {
  name: "ask-held-report",
  covers: ["mods/questions/", "cmd/questions/", "mods/orchestrate/", "cmd/orchestrate/", "mods/kernel/", "cmd/kernel/", "mods/wake/", "cmd/wake/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const parent = yield* session(server)

    // Cut: no step while the question is open, then one report, exactly the reply after the answer.
    const cut = yield* asking(server, parent, "ASKHELD which port?", "START")
    const waitingSaid = said(yield* context(server, cut.child))
    const early = reportsOf(yield* context(server, parent), cut.child)
    const answered = yield* answering(server, parent, cut.child, "ANSWER")
    const heard = yield* until(context(server, parent), (text) => reportsOf(text, cut.child) > 0, 90_000)
    const after = (yield* onceSettled(server, context(server, parent), (text) => reportsOf(text, cut.child) <= 1)).value
    const replies = said(yield* context(server, cut.child))
    const report = reportOf(after, cut.child)

    // Archive: stops within seconds, told once.
    const archived = yield* asking(server, parent, "ASKARCHIVE which host?", "START2")
    const runningBefore = yield* running(server, archived.child)
    yield* server.patch(`/api/session/${archived.child}`, { archived: true })
    const stopped = yield* until(running(server, archived.child), (still) => !still, 10_000)
    yield* pause(20_000)
    const afterArchive = yield* onceSettled(server, context(server, parent), () => true)
    const archiveReport = reportOf(afterArchive.value, archived.child)

    // Restart in the middle of the wait (measured).
    const restarted = yield* asking(server, parent, "ASKRESTART which region?", "START3")
    yield* server.restart(yield* server.knobs)
    yield* pause(PAST_CUT_MS)
    const saidAfterRestart = said(yield* context(server, restarted.child))
    const restartRunning = yield* running(server, restarted.child)
    const earlyRestart = reportsOf(yield* context(server, parent), restarted.child)
    yield* answering(server, parent, restarted.child, "ANSWER3")
    const restartHeard = yield* until(context(server, parent), (text) => reportsOf(text, restarted.child) > 0, 90_000)
    const restartAfter = (yield* onceSettled(server, context(server, parent), () => true)).value

    return outcomeOf(
      [
        [cut.child.startsWith("ses_") && cut.asked, `the parent's cell starts a worker (${cut.child || "none"}) and holds its question`],
        [waitingSaid.length === 0, `past the cut, while the question is open, the asker's model said nothing (${encodeJson(waitingSaid)})`],
        [early === 0, `no report while the question is open (${early})`],
        [Option.isSome(answered) && heard.held, `the answer goes (${Option.getOrElse(answered, () => "no answer").slice(0, 120)}) and a report comes`],
        [reportsOf(after, cut.child) === 1, `exactly one report (${reportsOf(after, cut.child)})`],
        [replies.length === 1, `the asker replied once, after the answer (${replies.length})`],
        [report.body === (replies.at(-1) ?? "").trim(), "the report's body is exactly the asker's reply after the answer"],
        [archived.child.startsWith("ses_") && archived.asked && runningBefore, "a second asker is held on its question, running"],
        [stopped.held, "archived, it stops running within seconds"],
        [reportsOf(afterArchive.value, archived.child) === 1 && archiveReport.state === "cancelled", `its parent is told once, cancelled (${reportsOf(afterArchive.value, archived.child)}, ${archiveReport.state})`],
        [restartHeard.held && reportsOf(restartAfter, restarted.child) === 1, `a restart in the middle of the wait still gives one report (${reportsOf(restartAfter, restarted.child)})`],
        [saidAfterRestart.length === 0 && earlyRestart === 0, `past the restart, while the question is open, the asker said nothing and its parent heard nothing (${saidAfterRestart.length}, ${earlyRestart})`],
        [reportOf(restartAfter, restarted.child).body === (said(yield* context(server, restarted.child)).at(-1) ?? "").trim(), "past the restart, the report's body is exactly the asker's reply after the answer"],
      ],
      [
        `note: the cut asker said, in order: ${encodeJson(replies)}`,
        `note: the cut report: ${encodeJson(report)}`,
        `note: the archive report: ${encodeJson(archiveReport)}`,
        `note: restart: past the restart, before the answer, the asker said ${encodeJson(saidAfterRestart)}, running ${restartRunning}, reports ${earlyRestart}`,
        `note: restart: the asker said in all ${encodeJson(said(yield* context(server, restarted.child)))}`,
        `note: restart: the report ${encodeJson(reportOf(restartAfter, restarted.child))}`,
      ],
    )
  }),
}
