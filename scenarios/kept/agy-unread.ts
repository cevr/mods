// An agy subagent that starts on a login whose usage is not read (its read fails, so no read login has room) says so
// where its start is read: the start's answer and its handle's observation carry one note line naming the read's
// reason, and the server logs it once at info. A start on a login read fresh carries no such note. The pool report
// gives the login's row before any start and, after it, why its usage is not read.
import { Effect, Option, Schema } from "effect"
import { cell, printed, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, type Server } from "../runner/server.ts"

/** An agy start as its handle first reads it: its session, the answer's note and the observation's, as JSON. */
const START = (name: string) =>
  `tools.subagent({ agent: "agy", description: "worker agy ${name} (lane: /nonexistent/loop-probe-x/${name})", prompt: "say hi" }).then((h) => JSON.stringify({ id: h.sessionID, note: h.note ?? "", observed: h.observation?.note ?? "" }), (e) => JSON.stringify({ error: e.message }))`

const Started = Schema.fromJsonString(Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  note: Schema.optionalKey(Schema.String),
  observed: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
}))
const decodeStarted = Schema.decodeUnknownOption(Started)

/** The start's answer, read. */
const started = (said: Option.Option<string>) => {
  const text = Option.getOrElse(said, () => "{}")
  const parsed: Partial<Record<"id" | "note" | "observed" | "error", string>> = Option.getOrElse(decodeStarted(text.slice(text.indexOf("{"))), () => ({ error: "unreadable" }))
  return { id: parsed.id ?? "", note: parsed.note ?? "", observed: parsed.observed ?? "", error: parsed.error ?? "", text }
}

const UNREAD = /agy: usage not read for login dark \(.*ECONNREFUSED.*\); started because no read login has room/

/** The pool report, as its status gives it; each read under a mark of its own. */
let reads = 0
const report = (server: Server, id: string) =>
  Effect.suspend(() => {
    reads += 1
    const mark = `POOL${reads}`
    return Effect.map(cell(server, id, printed(mark, 'tools.pool_push({ action: "status" })'), mark), (said) => Option.getOrElse(said, () => ""))
  })

/** Server log lines that tell of a start on a not-read login, for `child`. */
const told = (logs: string, child: string) => logs.split("\n").filter((line) => line.includes(child) && /usage not read/.test(line))

export const agyUnread: Scenario = {
  name: "agy-unread",
  covers: ["mods/acp-agent/", "cmd/acp-agent/", "mods/kernel/", "cmd/kernel/", "cmd/orchestrate/", "scenarios/fake-agy.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    // A login read fresh with room: the start is paced and carries no note.
    yield* server.restart(DEFAULT_KNOBS)
    const id = yield* session(server)
    const read = started(yield* cell(server, id, printed("R1", START("r1")), "R1", 60_000))
    // A login never read whose read fails (a new label, so no reading of it is shared): the start goes on it unpaced
    // and says why.
    yield* server.restart({ ...DEFAULT_KNOBS, usage: "fails", label: "dark" })
    const again = yield* session(server)
    // Before any start, the report gives the login's row too.
    const early = yield* until(report(server, again), (text) => /agy \/ dark/.test(text), 30_000)
    const unread = started(yield* cell(server, again, printed("U1", START("u1")), "U1", 60_000))
    const logged = yield* until(Effect.map(server.logs, (logs) => told(logs, unread.id)), (lines) => lines.length > 0, 10_000)
    // The pool report gives the login's row, and why its usage is not read.
    const row = yield* until(report(server, again), (text) => /agy \/ dark/.test(text) && /usage not read: .*ECONNREFUSED/.test(text), 30_000)
    const logs = yield* server.logs
    return outcomeOf([
      [unread.id.startsWith("ses_") && unread.error === "", `the start on the not-read login runs (${unread.text.slice(0, 200)})`],
      [UNREAD.test(unread.note), `its start answer notes the login is not read, and why ("${unread.note}")`],
      [UNREAD.test(unread.observed), `its handle's observation notes the same ("${unread.observed}")`],
      [logged.held && logged.value.length === 1 && /level=INFO/.test(logged.value[0] ?? ""), `the server logs it once at info (${logged.value.join(" | ").slice(0, 300)})`],
      [read.id.startsWith("ses_") && !/usage not read/.test(read.note + read.observed), `a start on a read login carries no such note (${read.text.slice(0, 200)})`],
      [told(logs, read.id).length === 0, "and no such log line"],
      [row.held, `the pool report gives the login's row and why its usage is not read (${row.value.slice(-300)})`],
      [early.held, `before any start the pool report gives the login's row (${early.value.slice(-300)})`],
    ])
  }),
}
