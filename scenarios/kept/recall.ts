// Recall on the built pair with session search on (the scratch server runs with sqlite_fts): a marker the root said
// before a forced compaction comes back verbatim from tools.sessions_read() with no arguments after it, naming its
// turn (<host>:ses_…/msg_…), and the root is told after the compaction that its earlier turns are one call away; a
// subagent asking for its sibling's session is refused and told to ask its orchestrator.
import { Effect, Option } from "effect"
import { cell, context, plain, printed, prompt, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"

const MARKER = "RECALL_MARKER_Q7"

export const recall: Scenario = {
  name: "recall",
  covers: ["mods/memory/", "cmd/memory/", "decider/redact.ts", "scripts/agents.ts", "mods/orchestrate/agents.json"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const root = yield* session(server)
    yield* prompt(server, root, `The word to keep is ${MARKER}.\nverify: say NOTED_SAID`)
    const noted = yield* until(context(server, root), (text) => text.includes("NOTED_SAID"), 30_000)
    yield* server.post(`/api/session/${root}/compact`, {})
    const compacted = yield* until(context(server, root), (text) => text.includes('"type":"compaction"'), 60_000)
    const read = yield* cell(server, root, printed("READ", "tools.sessions_read({}).then((r) => JSON.stringify(r))"), "READ")
    // The note is a steer that does not wake the session: it reaches the root with its next turn, the read above.
    const told = plain(yield* context(server, root)).includes("one call away")
    const answer = Option.getOrElse(read, () => "")
    const ref = new RegExp(`"ref":"[^":/]+:${root}/msg_[A-Za-z0-9]+","messageID":"msg_[A-Za-z0-9]+","type":"user"[^}]*${MARKER}`)

    // One cell starts both subagents (the sibling, then the asker told the sibling's id), so the root takes one turn.
    const peekCode = `"let r; try { r = await (tools.sessions_read({ sessionID: \\"" + s.sessionID + "\\" }).then((r) => \\"READ \\" + JSON.stringify(r))) } catch (e) { r = \\"ERR \\" + (e?.message ?? e) }; console.log(\\"PEEK=\\" + r)"`
    const both = [
      `const s = await tools.subagent({ agent: "worker", model: "sim/sim-model", description: "Sibling", prompt: "verify: say SIBLING_DONE" })`,
      `const task = "verify: call kernel " + JSON.stringify({ code: ${peekCode} }) + "\\nverify: say PEEK_SAID"`,
      `const a = await tools.subagent({ agent: "worker", model: "sim/sim-model", description: "Asker", prompt: task })`,
      `return s.sessionID + " " + a.sessionID`,
    ].join("; ")
    const started = yield* cell(server, root, printed("KIDS", `(async () => { ${both} })()`), "KIDS")
    const [siblingID = "", askerID = ""] = Option.getOrElse(started, () => "").split(" ")
    const peek = yield* until(context(server, askerID), (text) => text.includes("PEEK="), 60_000)
    const peeked = Option.getOrElse(Option.fromNullishOr(/PEEK=((?:ERR|READ)[^"\\]*)/.exec(plain(peek.value))?.[1]), () => "none")
    return outcomeOf([
      [noted.held, "the root said the marker and the model answered"],
      [compacted.held && told, "a forced compaction ran and the root was told its earlier turns are one call away"],
      [ref.test(answer), `sessions_read() after it returned the marker's turn verbatim with its reference (${answer.slice(0, 300)})`],
      [siblingID.startsWith("ses_") && askerID.startsWith("ses_"), `two subagents started (${siblingID}, ${askerID})`],
      [peeked.startsWith("ERR") && peeked.includes("outside your own session") && peeked.includes("orchestrator"), `a subagent asking for its sibling's session is refused (${peeked.slice(0, 200)})`],
    ])
  }),
}
