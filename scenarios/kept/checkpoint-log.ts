// The checkpoint from the log on the built pair (mods/log-view/SPEC.md, section "Checkpoint from the log"): a scratch
// server with the orchestrate plugin's `checkpoint` option ABSENT, so the orchestrator's default decides. A root hears
// the owner's directive, sets a queue of two items and ends one, asks him two questions and withdraws one, starts a
// worker that hands back and one that is still working (its shell blocks on a FIFO), hears him once more, and the
// owner's /compact runs:
//
// - no request reaches the scripted model between the /compact and the checkpoint (it would answer a compaction
//   request with its SUMMARY, which the context does not hold), and the boundary costs the server seconds of CPU, under 10;
// - the checkpoint is the view of the root's log (the grammar of mods/log-view/checkpoint-grammar.ts): it opens with how
//   to read what it replaced and names no checkpoint before it; the open question and the item not done are listed,
//   each citing a turn, the withdrawn question and the done item are not; the working worker stands under running and
//   the other under handed back; his two turns are carried word for word;
// - the next turn's request to the model carries that text;
// - every turn the text cites opens with sessions_read.
//
// Not driven here (no helper of the runner answers a question as the owner, and an alarm has no record in the log
// yet): a question the owner ANSWERED, and an alarm. The view's laws hold the answered question
// (mods/log-view/checkpoint-view.test.ts); the alarm waits on a ruling (the todo questions there).
import { Array as Arr, Effect, FileSystem, Match, Option, Predicate, Schema } from "effect"
import { CHAIN, linesUnder, OPENING, saidUnder, SECTIONS } from "../../mods/log-view/checkpoint-grammar.ts"
import { table } from "../../scripts/leaks.ts"
import { SUMMARY } from "../../sim/verify-model.ts"
import { answerOf, cell, context, kernelCall, plain, printed, prompt, quote, session, until } from "../runner/drive.ts"
import { cpuOf } from "../runner/kit.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"
import { exec, type Server } from "../runner/server.ts"
import { reportsOf } from "./handback-once.ts"

/** The CPU time the server may spend on a boundary, in ms (kit.ts `cpuOf`): seconds, whatever load the host is under. */
const BOUNDARY_CPU_MS = 10_000

const DIRECTIVE = "CKPT_LOG_DOCK_K5"
const LATER = "CKPT_LOG_LATER_K5"
const NEXT = "CKPT_LOG_NEXT_K5"
const OPEN_ASK = "CKPT_LOG_OPEN_K5"
const GONE_ASK = "CKPT_LOG_GONE_K5"
const OPEN_ITEM = "CKPT_LOG_ITEM_K5"
const DONE_ITEM = "CKPT_LOG_BUILT_K5"
const BACK_WORD = "CKPT_LOG_BACK_K5"
const HELD_WORD = "CKPT_LOG_HELD_K5"

/**
 * A model request read loosely: its messages, each its role and text. Not through sim/verify-model.ts's ChatRequest:
 * its Option field is built with the effect copy that file loads, and a scenario's run loads another, so with it every
 * body read as undecodable and a count of summary asks was 0 whatever the model was asked.
 */
const Content = Schema.Union([Schema.String, Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) }))])
const decodeBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.optional(Schema.NullOr(Content)) })) })),
)
const textOf = (content: Option.Option<typeof Content.Type>): string =>
  Option.match(content, {
    onNone: () => "",
    onSome: (some) => Match.value(some).pipe(Match.when(Predicate.isString, (text) => text), Match.orElse((parts) => parts.map((part) => part.text ?? "").join(""))),
  })
const messagesIn = (body: string): ReadonlyArray<{ readonly role: string; readonly text: string }> =>
  Option.match(decodeBody(body), { onNone: () => [], onSome: (request) => request.messages.map((message) => ({ role: message.role, text: textOf(Option.fromNullishOr(message.content)) })) })
/** OpenCode's asks for a summary (sim/verify-model.ts SUMMARY_ASKS): the last message of a compaction's request opens with one. */
const SUMMARY_ASKS = ["You MUST summarize the conversation above", "Update the existing checkpoint in the conversation above"]
const asksSummaryIn = (body: string): boolean => Option.exists(Arr.last(messagesIn(body)), (message) => SUMMARY_ASKS.some((ask) => message.text.includes(ask)))
/** The host's title request (sim/verify-model.ts asksTitle): a system message that names conversations. */
const asksTitleIn = (body: string): boolean => messagesIn(body).some((message) => message.role === "system" && message.text.includes("You name conversations"))

/** How many of the model's kept requests are OpenCode asking for a summary. */
const summaryAsks = (server: Server) => Effect.map(server.requests, (bodies) => bodies.filter(asksSummaryIn).length)

/** The working worker's shell: it blocks reading a FIFO in the scenario's folder until the scenario writes to it. */
const blocked = (fifo: string) => "cat " + fifo
const running = (fifo: string) => Effect.sync(() => table().filter((proc) => proc.args === blocked(fifo)).length > 0)

/** The checkpoint's text in a context: from its first line to the heading of what is never carried. */
const checkpointIn = (text: string, root: string) => {
  const readable = plain(text)
  const from = readable.lastIndexOf("Checkpoint of " + root)
  const to = readable.indexOf(SECTIONS.never, from)
  if (from < 0 || to < 0) return ""
  return readable.slice(from, to + SECTIONS.never.length)
}

/** The rows a section lists, and whether each cites a turn of the root. */
const listed = (summary: string, heading: string, root: string) => {
  const said = saidUnder(summary, heading, root)
  return { rows: said.map((line) => line.row), cited: said.every((line) => line.cites.length > 0 && line.cites.every((turn) => turn.startsWith("msg_"))) }
}

export const checkpointLog: Scenario = {
  name: "checkpoint-log",
  covers: ["mods/log-view/", "cmd/orchestrate/server.ts", "cmd/orchestrate/checkpoint-rows.ts", "mods/orchestrate/checkpoint.ts", "cmd/memory/", "cmd/questions/", "cmd/queue/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const fs = yield* FileSystem.FileSystem
    const fifo = scratch.dir + "/checkpoint-log.fifo"
    yield* exec("fifo", "/usr/bin/mkfifo", [fifo], { cwd: scratch.dir, env: {} })
    const root = yield* session(server)
    // His directive and the cell that writes the queue and the questions, in one turn.
    const plant = [
      "const set = await tools.queue({ set: [{ id: \"built-k5\", text: \"Compile " + DONE_ITEM + "\", state: \"running\" }, { id: \"item-k5\", text: \"Ship " + OPEN_ITEM + "\", state: \"running\" }] })",
      "const asked = await tools.ask_user_async({ questions: [{ question: \"Deploy " + OPEN_ASK + " on Friday?\", assume: \"not on Friday\" }, { question: \"Rename " + GONE_ASK + " first?\", assume: \"no\" }] })",
      "const withdrawn = await tools.ask_user_async({ withdraw: [\"q2\"] })",
      "const done = await tools.queue({ upsert: [{ id: \"built-k5\", state: \"done\" }] })",
      "return JSON.stringify([set, asked, withdrawn, done]).slice(0, 700)",
    ].join("; ")
    yield* prompt(server, root, "Ship the dock row today, " + DIRECTIVE + ".\n" + kernelCall(printed("PLANTED", "(async () => { " + plant + " })()")) + "\nverify: say PLANTED_SAID")
    const planted = Option.getOrElse(yield* answerOf(server, root, "PLANTED"), () => "none")
    yield* until(server.get("/api/session/active"), (text) => !text.includes(root), 60_000)
    // A worker that hands back, and one whose shell is still running when the compaction comes.
    const backStarted = yield* cell(server, root, printed("BACK", "tools.subagent({ agent: \"worker\", model: \"sim/sim-model\", description: \"Hand back\", prompt: \"verify: say " + BACK_WORD + "\" }).then((h) => h.sessionID)"), "BACK")
    const back = Option.getOrElse(backStarted, () => "none")
    const heard = yield* until(context(server, root), (text) => reportsOf(text, back) > 0, 90_000)
    yield* until(server.get("/api/session/active"), (text) => !text.includes(root), 60_000)
    const task = kernelCall("await tools.shell({ command: " + quote(blocked(fifo) + "; echo CKPT_LOG_SHELL_DONE") + ", description: \"Checkpoint sleeper\", background: true })") + "\nverify: say " + HELD_WORD
    const heldStarted = yield* cell(server, root, printed("HELD", "tools.subagent({ agent: \"worker\", model: \"sim/sim-model\", description: \"Still working\", prompt: " + quote(task) + " }).then((h) => h.sessionID)"), "HELD")
    const held = Option.getOrElse(heldStarted, () => "none")
    const ran = yield* until(running(fifo), (up) => up, 30_000)
    yield* prompt(server, root, "And keep " + LATER + " word for word.\nverify: say LATER_SAID")
    yield* until(context(server, root), (text) => text.split("LATER_SAID").length > 2, 30_000)
    yield* until(server.get("/api/session/active"), (text) => !text.includes(root), 30_000)

    // The owner's /compact.
    // Nothing else asks the model meanwhile: the root is idle, one worker is done and the other waits on its shell.
    const asksBefore = yield* summaryAsks(server)
    const requestsBefore = (yield* server.requests).length
    const { value: done, cpuMs } = yield* cpuOf(server, Effect.andThen(
      server.post("/api/session/" + root + "/compact", {}),
      until(context(server, root), (text) => checkpointIn(text, root) !== "", 60_000),
    ))
    const asks = (yield* summaryAsks(server)) - asksBefore
    // The model's requests since, but the host's title requests: auto-title retitles a session once a compaction ends
    // (mods/auto-title/retitle.ts), which is not the compaction asking the model.
    // Wait for auto-title's retitle to be seen before counting, so a late request cannot slip past the count.
    const retitled = yield* until(server.requests, (bodies) => bodies.slice(requestsBefore).some(asksTitleIn), 30_000)
    const since = (yield* server.requests).slice(requestsBefore)
    const titles = since.filter(asksTitleIn).length
    const requests = since.length - titles
    const modelSummary = plain(done.value).includes(SUMMARY)
    const summary = checkpointIn(done.value, root)
    const lines = summary.split("\n")
    const questions = listed(summary, SECTIONS.questions, root)
    const queue = listed(summary, SECTIONS.queue, root)
    const working = listed(summary, SECTIONS.running, root)
    const handed = listed(summary, SECTIONS.handed, root)
    const his = linesUnder(summary, SECTIONS.turns)
    const turnOf = (words: string) => his.some((line) => line.startsWith("- [" + root + "/msg_") && line.includes("] " + words))
    const cited = Arr.dedupe([...summary.matchAll(new RegExp("\\[(?:[^\\]\\s:]+:)?" + root + "/(msg_[A-Za-z0-9]+)\\]", "g"))].map((match) => String(match[1])))

    // The next turn: its request to the model carries the checkpoint.
    yield* prompt(server, root, "verify: say " + NEXT)
    yield* until(context(server, root), (text) => text.split(NEXT).length > 2, 30_000)
    yield* until(server.get("/api/session/active"), (text) => !text.includes(root), 30_000)
    const carried = (yield* server.requests).some((body) => body.includes(NEXT) && plain(body).includes("Checkpoint of " + root) && plain(body).includes(SECTIONS.questions))

    // Every turn the text cites opens with sessions_read.
    const reads = "Promise.all(" + quote(cited) + ".map((id) => tools.sessions_read({ messageID: id, limit: 1 }).then((r) => (JSON.stringify(r).includes(id) ? \"ok\" : \"miss:\" + id), (e) => \"err:\" + id + \":\" + (e?.message ?? e)))).then((all) => all.join(\",\"))"
    const opened = Option.getOrElse(yield* cell(server, root, printed("OPENED", reads), "OPENED"), () => "none")

    // The working worker's shell ends when the scenario writes to its FIFO.
    if (ran.held) yield* fs.writeFileString(fifo, "go\n").pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "release", reason: String(cause) })))

    return outcomeOf(
      [
        [planted.includes("q1") && planted.includes("q2") && planted.includes("item-k5"), "the root set its queue, asked him twice and withdrew one (" + planted.slice(0, 200) + ")"],
        [back.startsWith("ses_") && heard.held, "a worker handed back (" + back + ")"],
        [held.startsWith("ses_") && ran.held, "a worker is still working: its shell runs (" + held + ")"],
        [done.held && requests === 0 && asks === 0 && !modelSummary, "the compaction made no request to the model (" + requests + " made, " + titles + " title asks left out (the retitle seen before the count: " + retitled.held + "), " + asks + " read as a summary ask; the model's summary in the context: " + modelSummary + "; a checkpoint from the log: " + done.held + ")"],
        [done.held && cpuMs < BOUNDARY_CPU_MS, "the boundary costs the server seconds (" + cpuMs + " ms of CPU)"],
        [OPENING.every((part) => (lines[0] ?? "").includes(part)) && lines[1] === CHAIN + "none", "it opens with how to read what it replaced and names no checkpoint before it (" + (lines[1] ?? "").slice(0, 80) + ")"],
        [Bun.deepEquals(questions, { rows: ["question:q1"], cited: true }) && linesUnder(summary, SECTIONS.questions).join("\n").includes(OPEN_ASK), "the open question is listed, citing a turn; the withdrawn one is not (" + questions.rows.join(", ") + ")"],
        [Bun.deepEquals(queue, { rows: ["queue:item-k5"], cited: true }) && linesUnder(summary, SECTIONS.queue).join("\n").includes(OPEN_ITEM), "the item not done is listed, citing a turn; the done one is not (" + queue.rows.join(", ") + ")"],
        [Bun.deepEquals(working, { rows: ["subagent:" + held], cited: true }), "the working worker stands under running (" + working.rows.join(", ") + ")"],
        [Bun.deepEquals(handed, { rows: ["subagent:" + back], cited: true }), "the other stands under handed back (" + handed.rows.join(", ") + ")"],
        [turnOf("Ship the dock row today, " + DIRECTIVE + ".") && turnOf("And keep " + LATER + " word for word."), "his two turns are carried word for word, each citing itself (" + his.length + " lines)"],
        [!linesUnder(summary, SECTIONS.questions).join("\n").includes(GONE_ASK) && !linesUnder(summary, SECTIONS.queue).join("\n").includes(DONE_ITEM), "nothing ended is listed as open"],
        [carried, "the next turn's request to the model carries the checkpoint"],
        [cited.length > 0 && opened.split(",").every((each) => each === "ok") && opened.split(",").length === cited.length, "every turn it cites opens with sessions_read (" + cited.length + " cited: " + opened.slice(0, 200) + ")"],
      ],
      ["checkpoint: " + summary.slice(0, 3_000)],
    )
  }),
}
