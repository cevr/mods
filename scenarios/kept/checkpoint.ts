// The checkpoint from the log on the built pair (mods/log-view/SPEC.md, section "Checkpoint from the log"; first row M4
// of the memory-compaction run): the scratch server's orchestrate plugin with its `checkpoint` option naming the
// orchestrator `derived`. A root records the owner's directive (his turn) and puts him a question, he says one more
// thing, and the owner's /compact runs:
//
// - no compaction request reaches the scripted model (it would answer one with its SUMMARY), and the boundary costs
//   the server seconds of CPU, under 10;
// - the checkpoint cites his directive's turn with its words (under the commitments' store label), the question owed him
//   citing its turn with when it was asked, and his later turn word for word; it carries no time but the ask's own;
// - sessions_read() with no arguments still reads the turn before it; memory adds no recall note (the checkpoint says it);
// - the fork keeps its tail beside a hook's summary (core session/compaction.ts: `keepID` is set whatever `deliver`
//   answers), so his last turn is still in the context after the boundary.
//
// Then with the ledger's binary missing: the checkpoint still comes, as cheaply, with its first line, his turn and each
// section read from the ledger UNREAD, never "- none". Last, the control: with the option naming the orchestrator
// `summary`, the model is asked for a summary and the count of summary asks sees it, so the zero above is not blind.
import { Array as Arr, Effect, Match, Option, Predicate, Schema } from "effect"
import { linesUnder, SECTIONS, storedHeading, UNREAD } from "../../mods/log-view/checkpoint-grammar.ts"
import { SUMMARY } from "../../sim/verify-model.ts"
import { answerOf, cell, context, kernelCall, plain, printed, prompt, session, until } from "../runner/drive.ts"
import { cpuOf } from "../runner/kit.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import type { Server } from "../runner/server.ts"

const DIRECTIVE = "CKPT_DOCK_K4"
const ASK = "CKPT_ASK_K4"
const LATER = "CKPT_LATER_K4"
const ISO = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g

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

/** How many of the model's kept requests are OpenCode asking for a summary. */
const summaryAsks = (server: Server) => Effect.map(server.requests, (bodies) => bodies.filter(asksSummaryIn).length)

/** The session's context from its newest compaction on, as a person reads it. */
const afterBoundary = (text: string) => plain(text.slice(text.lastIndexOf('"type":"compaction"')))

/** The checkpoint's text in a context: from its first line to the heading of what is never carried. */
const checkpointIn = (text: string, root: string) => {
  const readable = plain(text)
  const from = readable.lastIndexOf(`Checkpoint of ${root}`)
  const to = readable.indexOf(SECTIONS.never, from)
  if (from < 0 || to < 0) return ""
  return readable.slice(from, to + SECTIONS.never.length)
}

const decodeLast = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.Unknown })) })))
const encodeAny = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** The last message of each model request since `from`, its head: what the model was asked. */
const lastAsks = (server: Server, from: number) =>
  Effect.map(server.requests, (bodies) =>
    bodies.slice(from).map((body) => Option.getOrElse(Option.flatMap(decodeLast(body), (request) => Option.map(Arr.last(request.messages), (message) => message.role + ": " + encodeAny(message.content).slice(0, 120))), () => "undecoded")),
  )

/** The CPU time the server may spend on a boundary, in ms (kit.ts `cpuOf`): seconds, whatever load the host is under. */
const BOUNDARY_CPU_MS = 10_000

/** A root that says `words` and is compacted by the owner's /compact: its checkpoint and what the boundary cost the server. */
const compacted = (server: Server, root: string) =>
  Effect.gen(function* () {
    const asked = yield* summaryAsks(server)
    const { value: done, cpuMs } = yield* cpuOf(server, Effect.andThen(
      server.post(`/api/session/${root}/compact`, {}),
      until(context(server, root), (text) => checkpointIn(text, root).includes("## Never carried"), 60_000),
    ))
    return { text: done.value, held: done.held, cpuMs, asked: (yield* summaryAsks(server)) - asked }
  })

export const checkpoint: Scenario = {
  name: "checkpoint",
  covers: ["cmd/orchestrate/checkpoint-rows.ts", "mods/log-view/checkpoint.ts", "cmd/memory/recall.ts", "sim/host.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const knobs = yield* server.knobs
    yield* server.restart({ ...knobs, checkpoint: { orchestrator: "derived" } })
    const root = yield* session(server)
    // His directive and the cell that records it in one turn: the add quotes his newest turn, this one.
    const plant = [
      `const added = await tools.commitments({ action: "add", source_kind: "owner-ask", source_ref: "chat", parts: [{ id: "dock-k4", title: "the dock row" }] })`,
      `const asked = await tools.ask_user_async({ questions: [{ question: "Deploy ${ASK} on Friday?", assume: "not on Friday" }] })`,
      `return JSON.stringify([added, asked]).slice(0, 400)`,
    ].join("; ")
    yield* prompt(server, root, `Ship the dock row today, ${DIRECTIVE}.\n${kernelCall(printed("PLANTED", `(async () => { ${plant} })()`))}\nverify: say PLANTED_SAID`)
    const planted = Option.getOrElse(yield* answerOf(server, root, "PLANTED"), () => "none")
    yield* until(server.get("/api/session/active"), (text) => !text.includes(root), 60_000)
    yield* prompt(server, root, `And keep ${LATER} word for word.\nverify: say LATER_SAID`)
    yield* until(context(server, root), (text) => text.split("LATER_SAID").length > 2, 30_000)
    yield* until(server.get("/api/session/active"), (text) => !text.includes(root), 30_000)

    const first = yield* compacted(server, root)
    const summary = checkpointIn(first.text, root)
    const times = Arr.dedupe(summary.match(ISO) ?? [])
    const askLine = summary.split("\n").find((line) => line.includes(ASK)) ?? ""
    const directiveLine = summary.split("\n").find((line) => line.startsWith("- dock-k4 ")) ?? ""
    const laterLine = summary.split("\n").find((line) => line.includes(LATER)) ?? ""
    const tail = afterBoundary(first.text)
    const read = Option.getOrElse(yield* cell(server, root, printed("READ", "tools.sessions_read({}).then((r) => JSON.stringify(r))"), "READ"), () => "")
    const afterRead = plain(yield* context(server, root))
    const noted = afterRead.slice(afterRead.lastIndexOf(`Checkpoint of ${root}`)).includes("[memory] ")

    // The ledger's binary missing: the same compaction, on a root that says one thing.
    yield* server.restart({ ...knobs, ledger: "missing", checkpoint: { orchestrator: "derived" } })
    const lone = yield* session(server)
    yield* prompt(server, lone, `Only this, ${LATER}.\nverify: say LONE_SAID`)
    yield* until(context(server, lone), (text) => text.split("LONE_SAID").length > 2, 30_000)
    yield* until(server.get("/api/session/active"), (text) => !text.includes(lone), 30_000)
    const second = yield* compacted(server, lone)
    const unread = checkpointIn(second.text, lone)
    const ledgerSections = ["Standing rules and rulings", "Unrouted hand-backs"].map((name) => linesUnder(unread, storedHeading(name)))

    // The control: the orchestrator named `summary`, so the model is asked, and the count of summary asks sees it.
    yield* server.restart({ ...knobs, checkpoint: { orchestrator: "summary" } })
    const told = yield* session(server)
    yield* prompt(server, told, `Only this, ${LATER}.\nverify: say TOLD_SAID`)
    yield* until(context(server, told), (text) => text.split("TOLD_SAID").length > 2, 30_000)
    yield* until(server.get("/api/session/active"), (text) => !text.includes(told), 30_000)
    const sent = (yield* server.requests).length
    const asksBefore = yield* summaryAsks(server)
    yield* server.post(`/api/session/${told}/compact`, {})
    const summarised = yield* until(context(server, told), (text) => plain(text).includes(SUMMARY.slice(SUMMARY.indexOf("- "))), 60_000)
    const controlAsks = (yield* summaryAsks(server)) - asksBefore
    const controlLast = yield* lastAsks(server, sent)

    return outcomeOf(
      [
        [planted.includes("added dock-k4") && planted.includes("q1"), `the root recorded his directive and asked him (${planted.slice(0, 160)})`],
        [first.held && first.asked === 0, `the compaction asked the model for no summary (${first.asked} asked; done: ${first.held})`],
        [first.cpuMs < BOUNDARY_CPU_MS, `the boundary costs the server seconds (${first.cpuMs} ms of CPU)`],
        [new RegExp(`^- dock-k4 \\[${root}/msg_[A-Za-z0-9]+\\]: .*${DIRECTIVE}`).test(directiveLine), `his directive cites his turn with his words (${directiveLine.slice(0, 160)})`],
        [new RegExp(`^- question:q1 \\[${root}/msg_[A-Za-z0-9]+\\] .*\\(asked \\d{4}-`).test(askLine), `the question owed him cites its turn, with when it was asked (${askLine.slice(0, 160)})`],
        [new RegExp(`^- \\[${root}/msg_[A-Za-z0-9]+\\] And keep ${LATER} word for word`).test(laterLine), `his later turn, word for word (${laterLine.slice(0, 120)})`],
        [times.length === 1 && askLine.includes(times[0] ?? "-"), `no time but the ask's own (${times.join(", ")})`],
        [read.includes(DIRECTIVE), `sessions_read() with no arguments reads the turn before the checkpoint (${read.length} chars)`],
        [!noted, "memory adds no recall note after a derived checkpoint"],
        [tail.split(LATER).length - 1 >= 2, `the fork's kept tail stands beside the hook's summary: his last turn is in the context after the boundary (${tail.split(LATER).length - 1} mentions)`],
        [second.held && second.asked === 0 && second.cpuMs < BOUNDARY_CPU_MS, `with the ledger missing the checkpoint still comes, for seconds of the server's work, with no summary asked (${second.cpuMs} ms of CPU, ${second.asked} asked)`],
        [unread.startsWith(`Checkpoint of ${lone}: `) && unread.includes(`] Only this, ${LATER}.`), "with the ledger missing: its first line and his turn"],
        [ledgerSections.every((lines) => lines.length === 1 && Option.exists(Arr.head(lines), (line) => line.startsWith(UNREAD))), `with the ledger missing: each section read from it UNREAD, never none (${ledgerSections.map((lines) => lines.join(" ").slice(0, 80)).join(" | ")})`],
        [summarised.held && controlAsks >= 1, `the control: named summary, the model summarised and the count of summary asks saw it (${controlAsks} counted; the requests' last messages: ${controlLast.join(" || ").slice(0, 600)})`],
      ],
      [`checkpoint (${summary.length} characters), whole:\n${summary}`, `missing ledger: ${unread.slice(0, 1_000)}`, `control requests: ${controlLast.join(" || ").slice(0, 1_500)}`],
    )
  }),
}
