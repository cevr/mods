// A start on a host whose one agy login is signed out is held for a sign-in, never failed: the worker's row in the
// list is latched and says why, and its stop withdraws it. The server is started again as the other scenarios have it after.
import { Effect, Option, Ref } from "effect"
import { cell, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS } from "../runner/server.ts"

const TITLE = "worker agy s1 — signed out"

export const agySignedOut: Scenario = {
  name: "agy-signed-out",
  covers: ["mods/acp-agent/", "cmd/acp-agent/", "scenarios/fake-agy.ts", "mods/pool/", "cmd/pool/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    yield* server.restart({ ...DEFAULT_KNOBS, login: "signed-out" })
    const id = yield* session(server)
    const start = Option.getOrElse(
      yield* cell(server, id, printed("SOUT", `tools.acp_agent({ action: "start", description: "${TITLE} (lane: ${server.project})", prompt: "say hi" })`), "SOUT"),
      () => "no answer",
    )
    const sessionID = Option.getOrElse(Option.fromNullishOr(/ses_[A-Za-z0-9]+/.exec(start)?.[0]), () => "")
    // Each read prints under a mark of its own: a cell's mark is read from the whole session.
    const reads = yield* Ref.make(0)
    const list = Effect.flatMap(Ref.updateAndGet(reads, (n) => n + 1), (n) =>
      Effect.map(cell(server, id, printed(`LIST${n}`, 'tools.acp_agent({ action: "list" })'), `LIST${n}`), (said) => Option.getOrElse(said, () => "")),
    )
    const row = (text: string) => Option.getOrElse(Option.fromNullishOr(text.split("\n").find((line) => line.includes(sessionID) && sessionID !== "")), () => "")
    const held = yield* until(Effect.map(list, row), (line) => /\slatched\s/.test(line) && /sign/i.test(line), 30_000)
    const stopped = yield* cell(server, id, printed("SSTOP", `tools.acp_agent({ action: "stop", sessionID: ${quote(sessionID)} })`), "SSTOP")
    yield* server.restart(DEFAULT_KNOBS)
    return outcomeOf([
      [sessionID !== "" && !start.startsWith("ERR"), `a start on the signed-out login answers with a session, not an error ("${start.slice(0, 200)}")`],
      [held.held, `its row is latched for a sign-in ("${held.value.trim().slice(0, 240)}")`],
      [!/error/.test(held.value), "never an error row"],
      [!Option.getOrElse(stopped, () => "ERR").startsWith("ERR"), `its stop withdraws it (${Option.getOrElse(stopped, () => "no answer").slice(0, 160)})`],
    ])
  }),
}
