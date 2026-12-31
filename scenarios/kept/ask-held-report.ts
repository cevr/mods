// A subagent blocked on its question to its orchestrator past its cell's cut (the scenario server's KERNEL_WAIT_MS),
// on the scratch server with the scripted model. Three askers, one parent:
// - cut: while the question is open the asker's model is asked nothing more and its parent gets no report; after the
//   answer the parent gets exactly one report, and its body is exactly the asker's one reply after the answer (the fork
//   joins every answer of a task into its report, so a reply made while waiting would show there);
// - archive: an asker archived while it waits stops, its question unanswered, and its parent is told exactly once (cancelled),
//   and nothing more comes after;
// - restart: an asker whose cell calls another tool before it asks; a restart in the middle of the wait loses the kept
//   ask; the asker still says nothing until its answer, and its one report is exactly its reply after it.
// Each "nothing happens" is stated on the whole record after a later awaited step (no timed wait): a reply or report
// that leaked while a question was open would be in that record.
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

/** What every lost cell's words say, once each (mods/wake/handle.ts `cellOf`). */
const LOST = "nothing was rerun"

/** A session's cells in the wakes registry, each by its phase (mods/wake/handle.ts `HANDLES` list): a cell is the one handle, never a call it awaits. */
const Listed = Schema.fromJsonString(Schema.Struct({ output: Schema.Struct({ handles: Schema.Array(Schema.Struct({ state: Schema.String, tool: Schema.optional(Schema.String) })) }) }))
const decodeListed = Schema.decodeUnknownOption(Listed)
const cellHandles = (server: Server, child: string) =>
  server.postAt(server.project, "/api/rpc/dotfiles-opencode.wake.handles/list", { input: { sessionID: child } }).pipe(
    Effect.map((text) =>
      Option.match(decodeListed(text), {
        onNone: (): ReadonlyArray<string> => [],
        onSome: (listed) => listed.output.handles.filter((handle) => handle.tool === "cell").map((handle) => handle.state),
      }),
    ),
  )

/** The parent's cell starts a worker whose one cell asks `question`; its id once the parent holds the question. */
const asking = (server: Server, parent: string, question: string, mark: string, first = "") =>
  Effect.gen(function* () {
    const ask = `${first}await tools.ask_orchestrator({ questions: [{ question: ${quote(question)}, assume: "8080" }] })`
    const started = yield* cell(
      server,
      parent,
      printed(mark, `tools.subagent({ agent: "worker", model: "sim/sim-model", description: ${quote(question)}, prompt: ${quote(kernelCall(ask))} }).then((h) => h.sessionID)`),
      mark,
    )
    const child = Option.getOrElse(started, () => "")
    const asked = yield* until(context(server, parent), (text) => plain(text).includes(question), 60_000)
    // The asker's cell, still waiting on the answer, is an Open handle in the registry.
    const cut = yield* until(cellHandles(server, child), (states) => states.includes("Open"), 60_000)
    return { child, asked: asked.held && cut.held }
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
    const answered = yield* answering(server, parent, cut.child, "ANSWER")
    const heard = yield* until(context(server, parent), (text) => reportsOf(text, cut.child) > 0, 90_000)
    const after = (yield* onceSettled(server, context(server, parent), (text) => reportsOf(text, cut.child) <= 1)).value
    const replies = said(yield* context(server, cut.child))
    const report = reportOf(after, cut.child)

    // Archive: stops within seconds, told once.
    const archived = yield* asking(server, parent, "ASKARCHIVE which host?", "START2")
    const runningBefore = yield* running(server, archived.child)
    yield* server.patch(`/api/session/${archived.child}`, { archived: true })
    // Nothing else can end it: its question is never answered.
    const toldArchive = yield* until(Effect.all([context(server, parent), running(server, archived.child)]), ([text, still]) => reportsOf(text, archived.child) > 0 && !still, 60_000)
    const [archiveText, archiveRunning] = toldArchive.value
    const archiveReport = reportOf(archiveText, archived.child)

    // Restart in the middle of the wait (measured).
    // Its cell calls another tool first: that call's end runs the tool hooks with the kernel call's context, and must
    // not make the ask read as the model's own (the wake would then not hold it past the restart). The ask is put only
    // once that call returned, so a question asked proves it ran.
    const restarted = yield* asking(server, parent, "ASKRESTART which region?", "START3", `await tools.read({ path: "." }); `)
    yield* server.restart(yield* server.knobs)
    yield* answering(server, parent, restarted.child, "ANSWER3")
    const restartHeard = yield* until(context(server, parent), (text) => reportsOf(text, restarted.child) > 0, 90_000)
    const restartAfter = (yield* onceSettled(server, context(server, parent), () => true)).value
    const restartContext = yield* context(server, restarted.child)
    const restartReplies = said(restartContext)
    // The restart's loss: the cell went with its server. Nobody waits on the cell itself, so its words start no turn
    // (mods/wake/handle.ts H14): they are kept for the asker's next request, the one its answer starts.
    const lossesTold = plain(restartContext).split(LOST).length - 1
    // The whole record, after every step above: the archived asker's reports so far (a second one would be here by
    // now: its execution ended before the restart, and every step since was awaited).
    const archiveCount = reportsOf(restartAfter, archived.child)

    return outcomeOf(
      [
        [cut.child.startsWith("ses_") && cut.asked, `the parent's cell starts a worker (${cut.child || "none"}), holds its question, and its cell is an Open handle`],
        [Option.isSome(answered) && heard.held, `the answer goes (${Option.getOrElse(answered, () => "no answer").slice(0, 120)}) and a report comes`],
        // The whole record once the report is in: any reply made while the question was open, or any report before the
        // answer, would show here as a second reply or a second report, or in the body.
        [reportsOf(after, cut.child) === 1, `exactly one report (${reportsOf(after, cut.child)})`],
        [replies.length === 1, `the asker replied once in all, so nothing while its question was open (${replies.length})`],
        [report.body === (replies.at(-1) ?? "").trim(), "the report's body is exactly the asker's reply after the answer"],
        [archived.child.startsWith("ses_") && archived.asked && runningBefore, "a second asker is held on its question, running"],
        [!archiveRunning, "archived, it stops running, its question unanswered"],
        [toldArchive.held && archiveReport.state === "cancelled", `its parent is told, cancelled (${archiveReport.state})`],
        [archiveCount === 1, `and told once: after every later step (the restart case, its answer and report) still one report (${archiveCount})`],
        [restarted.asked && lossesTold === 1, `a third asker's cell is lost with the restart, and it is told so once (${lossesTold})`],
        [restartHeard.held && reportsOf(restartAfter, restarted.child) === 1, `a restart in the middle of the wait still gives one report (${reportsOf(restartAfter, restarted.child)})`],
        [restartReplies.length === 1, `past the restart the asker replied once in all, so nothing before its answer (${restartReplies.length})`],
        [reportOf(restartAfter, restarted.child).body === (restartReplies.at(-1) ?? "").trim(), "past the restart, the report's body is exactly the asker's reply after the answer"],
      ],
      [
        `note: the cut asker said, in order: ${encodeJson(replies)}`,
        `note: the cut report: ${encodeJson(report)}`,
        `note: the archive report: ${encodeJson(archiveReport)}`,
        `note: restart: the asker said, in order: ${encodeJson(restartReplies)}`,
        `note: restart: the report ${encodeJson(reportOf(restartAfter, restarted.child))}`,
      ],
    )
  }),
}
