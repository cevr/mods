// The derived checkpoint on the built pair (row M4 of the memory-compaction run): the scratch server's orchestrate plugin
// with its `checkpoint` option naming the orchestrator `derived`. A root records the owner's directive (his turn) and
// puts him a question, he says one more thing, and the owner's /compact runs:
//
// - no compaction request reaches the scripted model (it would answer one with its SUMMARY), and the boundary takes
//   seconds, under 10;
// - the checkpoint cites his directive's turn with its words, the ask owed him with when it was asked, and his later
//   turn word for word; it carries no time but the ask's own;
// - sessions_read() with no arguments still reads the turn before it; memory adds no recall note (the checkpoint says it);
// - the fork keeps its tail beside a hook's summary (core session/compaction.ts: `keepID` is set whatever `deliver`
//   answers), so his last turn is still in the context after the boundary.
//
// Then with the ledger's binary missing: the checkpoint still comes, in seconds, with its cursor, his turn and each
// ledger section UNREAD by name, never "- none".
import { Array as Arr, Clock, Effect, Option, Schema } from "effect"
import { asksSummary, ChatRequest } from "../../sim/verify-model.ts"
import { answerOf, cell, context, kernelCall, plain, printed, prompt, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import type { Server } from "../runner/server.ts"

const DIRECTIVE = "CKPT_DOCK_K4"
const ASK = "CKPT_ASK_K4"
const LATER = "CKPT_LATER_K4"
const ISO = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g

const decodeChat = Schema.decodeUnknownOption(Schema.fromJsonString(ChatRequest))

/** How many of the model's kept requests are OpenCode asking for a summary. */
const summaryAsks = (server: Server) => Effect.map(server.requests, (bodies) => bodies.filter((body) => Option.exists(decodeChat(body), asksSummary)).length)

/** The session's context from its newest compaction on, as a person reads it. */
const afterBoundary = (text: string) => plain(text.slice(text.lastIndexOf('"type":"compaction"')))

/** The checkpoint's text in a context: from its cursor line to its last section's last line. */
const checkpointIn = (text: string, root: string) => {
  const readable = plain(text)
  const from = readable.lastIndexOf(`Checkpoint of ${root}`)
  if (from < 0) return ""
  const end = Option.getOrElse(Option.liftPredicate(readable.indexOf("- what runs: list them", from), (at) => at >= 0), () => readable.length)
  return readable.slice(from, end)
}

/** A root that says `words` and is compacted by the owner's /compact: its checkpoint and how long the boundary took. */
const compacted = (server: Server, root: string) =>
  Effect.gen(function* () {
    const asked = yield* summaryAsks(server)
    const began = yield* Clock.currentTimeMillis
    yield* server.post(`/api/session/${root}/compact`, {})
    const done = yield* until(context(server, root), (text) => checkpointIn(text, root).includes("## Never carried"), 60_000)
    const took = (yield* Clock.currentTimeMillis) - began
    return { text: done.value, held: done.held, took, asked: (yield* summaryAsks(server)) - asked }
  })

export const checkpoint: Scenario = {
  name: "checkpoint",
  covers: ["cmd/orchestrate/checkpoint-rows.ts", "mods/orchestrate/checkpoint.ts", "cmd/memory/recall.ts", "sim/host.ts"],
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
    const section = (from: string, to: string) => unread.slice(unread.indexOf(from), unread.indexOf(to))

    return outcomeOf(
      [
        [planted.includes("added dock-k4") && planted.includes("q1"), `the root recorded his directive and asked him (${planted.slice(0, 160)})`],
        [first.held && first.asked === 0, `the compaction asked the model for no summary (${first.asked} asked; done: ${first.held})`],
        [first.took < 10_000, `the boundary took seconds (${first.took} ms)`],
        [new RegExp(`^- dock-k4 \\[${root}/msg_[A-Za-z0-9]+\\]: .*${DIRECTIVE}`).test(directiveLine), `his directive cites his turn with his words (${directiveLine.slice(0, 160)})`],
        [new RegExp(`^- q1 \\[${root}:q1\\] \\(asked \\d{4}-`).test(askLine), `the ask owed him, with when it was asked (${askLine.slice(0, 160)})`],
        [new RegExp(`^- \\[${root}/msg_[A-Za-z0-9]+\\] And keep ${LATER} word for word`).test(laterLine), `his later turn, word for word (${laterLine.slice(0, 120)})`],
        [times.length === 1 && askLine.includes(times[0] ?? "-"), `no time but the ask's own (${times.join(", ")})`],
        [read.includes(DIRECTIVE), `sessions_read() with no arguments reads the turn before the checkpoint (${read.length} chars)`],
        [!noted, "memory adds no recall note after a derived checkpoint"],
        [tail.split(LATER).length - 1 >= 2, `the fork's kept tail stands beside the hook's summary: his last turn is in the context after the boundary (${tail.split(LATER).length - 1} mentions)`],
        [second.held && second.asked === 0 && second.took < 10_000, `with the ledger missing the checkpoint still comes, in seconds, with no summary asked (${second.took} ms, ${second.asked} asked)`],
        [unread.startsWith(`Checkpoint of ${lone}: `) && unread.includes(`] Only this, ${LATER}.`), "with the ledger missing: its cursor line and his turn"],
        [["UNREAD-units", "UNREAD-hand-backs"].every((id) => section("## Work", "## His turns").includes(id)) && section("## Standing rules", "## Ended").includes("UNREAD-rules"), `with the ledger missing: each ledger section UNREAD by name (${unread.match(/UNREAD-[a-z-]+/g)?.join(", ") ?? "none"})`],
      ],
      [`checkpoint: ${summary.slice(0, 1_500)}`, `missing ledger: ${unread.slice(0, 1_000)}`],
    )
  }),
}
