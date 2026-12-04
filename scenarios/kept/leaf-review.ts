// A Leaf review end to end on the built pair, with no owner: the session's cell asks for a plan review
// (`tools.leaf_review_plan`) and gets the acknowledgment at once, with the command that opens it; the owner's terminal
// runs that command (`bun cmd/leaf/open.ts <id> <generation>` from the tree, as its own process), and Leaf
// (scenarios/fake-leaf-notes.sh, the fake Leaf approving with notes) writes its verdict; the verdict arrives in the session
// as one message with Leaf's notes verbatim, which wakes it, and the agent's next message carries the notes. First, a
// subagent's cell names both review tools: each is withheld from it, and its answer says why (only a root session opens an
// owner review) and what to do instead (hand the plan to its orchestrator); nothing reaches the spool.
import { Effect, FileSystem, Option, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { answerOf, cell, context, onceSettled, kernelCall, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"

/** The fake Leaf's notes (tests/leaf-review/fake-leaf.sh), as the letter must carry them. */
const NOTES = "1. A note on the first block.\n2. Approved means nothing here: only the verdict field counts."
const LAST = "2. Approved means nothing here: only the verdict field counts."

/** The receipt the tool's value is: the command the owner runs. */
const Receipt = Schema.fromJsonString(Schema.Struct({ reviewId: Schema.String, command: Schema.Struct({ argv: Schema.Array(Schema.String) }) }))
const decodeReceipt = Schema.decodeUnknownOption(Receipt)

/** What a subagent's cell is told when it names either review tool: why, and what to do instead, in one answer. */
const WITHHELD = (tool: string) =>
  `ERR tools.${tool} is not offered to this agent: Only an orchestrator's root session opens an owner review. Hand your plan or diff to your orchestrator`

/** How many letters of review `id` the session holds: each is one synthetic message, its description its head. */
const lettersOf = (text: string, id: string) => plain(text).split(`"description":"Leaf review ${id} · `).length - 1

export const leafReview: Scenario = {
  name: "leaf-review",
  covers: ["mods/leaf/", "cmd/leaf/", "mods/kernel/tools.ts", "mods/kernel/opencode/toolbox.ts", "mods/kernel/worker/program.ts", "scenarios/fake-leaf-notes.sh", "tests/leaf-review/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    yield* fs.writeFileString(`${server.project}/plan.md`, "# Plan\n\n1. Ship the small thing.\n")
    const parent = yield* session(server)

    // A subagent's cell names both review tools: each answers why it is not offered, and nothing reaches the spool.
    const spool = `${server.home}/.local/state/opencode/leaf-review`
    // No spool folder yet is an empty spool.
    const spooled = fs.readDirectory(spool, { recursive: true }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    const spoolBefore = yield* spooled
    const asks = `await (async () => { ${printed("CHILD_PLAN", `tools.leaf_review_plan({ path: "plan.md" })`)} })()\nawait (async () => { ${printed("CHILD_CHANGES", "tools.leaf_review_changes({})")} })()`
    const spawned = yield* cell(server, parent, printed("CHILD", `tools.subagent({ agent: "worker", model: "sim/sim-model", description: "Leaf child", prompt: ${quote(kernelCall(asks))} }).then((h) => h.sessionID)`), "CHILD")
    const child = Option.getOrElse(spawned, () => "")
    const childPlan = Option.getOrElse(yield* answerOf(server, child, "CHILD_PLAN"), () => "")
    const childChanges = Option.getOrElse(yield* answerOf(server, child, "CHILD_CHANGES"), () => "")
    const spoolAfter = yield* spooled

    const acked = yield* cell(server, parent, printed("ACK", `tools.leaf_review_plan({ path: "plan.md" })`), "ACK")
    const ack = Option.getOrElse(acked, () => "")
    const receipt = decodeReceipt(ack)
    const id = Option.getOrElse(Option.map(receipt, (each) => each.reviewId), () => "")
    const argv = Option.getOrElse(Option.map(receipt, (each) => each.command.argv), (): ReadonlyArray<string> => [])
    const before = yield* context(server, parent)
    const acknowledged = plain(before).includes(`Leaf review ${id} (plan, round 1) is recorded. This is an acknowledgment, not a verdict.`)

    // The owner's terminal runs the acknowledgment's command as it is: the tree's launcher, the server's state folder.
    const out = `${scratch.evidence}/leaf-review`
    yield* fs.makeDirectory(out, { recursive: true })
    const terminal = ChildProcess.make(Option.getOrElse(Option.fromUndefinedOr(argv[0]), () => "bun"), argv.slice(1), {
      cwd: server.project,
      env: { HOME: server.home, XDG_STATE_HOME: `${server.home}/.local/state`, PATH: "/usr/bin:/bin" },
      extendEnv: false,
      stdin: "ignore",
      forceKillAfter: "5 seconds",
    })
    const opened = yield* spawner.spawn(terminal)
    const [said, code] = yield* Effect.all([opened.all.pipe(Stream.decodeText(), Stream.mkString), opened.exitCode], { concurrency: 2 })
    yield* fs.writeFileString(`${out}/launcher.log`, said)

    const heard = yield* until(context(server, parent), (text) => lettersOf(text, id) > 0 && plain(text).includes(`you said ${LAST}`), 60_000)
    // A second letter of the same verdict would wake the session again: read once the server settled after the first.
    const watched = yield* onceSettled(server, context(server, parent), (text) => lettersOf(text, id) <= 1)
    const after = plain(watched.value)
    const letterAt = after.indexOf(`Leaf review ${id} · approved with notes`)
    const replyAt = after.indexOf(`you said ${LAST}`)
    yield* fs.writeFileString(`${out}/session.json`, watched.value)
    return outcomeOf(
      [
        [child !== "" && childPlan.startsWith(WITHHELD("leaf_review_plan")), `a subagent's plan review is refused with why and what to do instead (${childPlan.slice(0, 400)})`],
        [child !== "" && childChanges.startsWith(WITHHELD("leaf_review_changes")), `a subagent's changes review is refused with why and what to do instead (${childChanges.slice(0, 400)})`],
        [spoolAfter.length === spoolBefore.length, `a subagent's refused review writes nothing to the spool (${spoolBefore.length} entries before, ${spoolAfter.length} after)`],
        [acknowledged && id !== "" && argv.length === 4 && argv[1] === `${server.tree}/opencode/cmd/leaf/open.ts`, `the tool answers at once with an acknowledgment and the tree's command (${ack.slice(0, 400)})`],
        [lettersOf(before, id) === 0, "no verdict is in the session before the owner reviews"],
        [code === 0, `the owner's terminal opens the review in Leaf (exit ${code}; its output: ${out}/launcher.log)`],
        [heard.held && letterAt >= 0, "the verdict arrives in the session as approved with notes"],
        [after.includes(NOTES), "the letter carries Leaf's notes verbatim"],
        [lettersOf(after, id) === 1, `exactly one letter of the review (${lettersOf(after, id)})`],
        [replyAt > letterAt && letterAt >= 0, "the agent's next message carries the notes (it answers the letter's last line)"],
      ],
      [`note: the session: ${out}/session.json`],
    )
  }).pipe(
    Effect.scoped,
    Effect.catchTag("PlatformError", (error) => Effect.fail(new ScenarioFailed({ step: "leaf-review", reason: String(error) }))),
  ),
}
