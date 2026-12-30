// A subagent's background shells as its report settles them (fork: a finished subagent's shell job rows are closed
// unless detached), on a real scratch server, each read three ways: the parent's report, the host's job rows for the
// child (`/api/experimental/job`), and the kernel's reading of the child (mods/kernel/child-lifecycle.ts `present`,
// through its handle's `observation`).
// - detached: a child's `detached: true` shell may never end, so what the child says while it runs reaches the parent at
//   once, once, as progress naming the shell, not as its report: its row still reads running. The kernel holds nothing
//   on such a shell: it reads the child settled (succeeded). The one report follows when the shell ends.
// - plain: a short plain background shell holds the report: continuing (shell) until the shell ends, then one report,
//   and the row is closed.
// - failed: the turn fails (a provider error) with a plain shell running: settled (failed), the row is closed, no shell
//   notice reaches the child, and the report says the work ended with it.
// - stop: the parent stops a child whose plain shell runs: the row reads cancelled (or is gone), the shell is gone.
// - cut: a child interrupted while its plain shell runs reports cancelled; its row still reads running and is not
//   stale: the child reads continuing (shell) until the shell ends, and the row closes then.
import { Effect, FileSystem, Option, Schema } from "effect"
import { table } from "../../scripts/leaks.ts"
import { cell, context, kernelCall, onceSettled, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"
import { exec, PROVIDER_FAIL, type Server } from "../runner/server.ts"
import { reportsOf } from "./handback-once.ts"

const Rows = Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String, status: Schema.String, shellID: Schema.optionalKey(Schema.String) })) }))
type Row = (typeof Rows.Type)["data"][number]

/** The host's shell job rows of session `child`. */
const shellRows = (server: Server, child: string) =>
  server.get(`/api/experimental/job?sessionID=${child}`).pipe(
    Effect.map((text) => Option.getOrElse(Option.map(Schema.decodeUnknownOption(Rows)(text), ({ data }) => data.filter((row) => row.kind === "shell")), (): ReadonlyArray<Row> => [])),
  )
const statuses = (rows: ReadonlyArray<Row>) => rows.map((row) => row.status).join(",") || "none"
const runningRows = (rows: ReadonlyArray<Row>) => rows.filter((row) => row.status === "running")

/** The processes running `command`. */
const running = (command: string) => Effect.sync(() => table().filter((proc) => proc.args === command || proc.args.endsWith(`-c ${command}`)).length > 0)

/** The kernel's reading of `child`, read in a cell of `parent`: `<phase>:<outcome or what it continues on>`. */
let reads = 0
const phaseOf = (server: Server, parent: string, child: string) =>
  Effect.suspend(() => {
    reads += 1
    const mark = `PHASE${reads}`
    const read = `tools.subagent.handle(${quote(child)}).then((h) => h.refresh()).then((h) => { const p = h.observation?.phase; return p ? p._tag + ":" + (p.outcome ?? p.on ?? "") : "none" })`
    return Effect.map(cell(server, parent, printed(mark, read), mark), (found) => Option.getOrElse(found, () => "no answer"))
  })

/** The states of the subagent reports on `child` in `text`, in order. */
const states = (text: string, child: string) =>
  [...plain(text).matchAll(/<background-result kind="subagent" sessionID="([^"]+)" state="([a-z]+)"/g)].flatMap((found) => Option.toArray(Option.filter(Option.fromUndefinedOr(found[2]), () => found[1] === child)))
/** The notices in `text` that `child` ended its turn waiting on its own work, each with what it says up to its end. */
const waitsOf = (text: string, child: string) =>
  plain(text).split(`Subagent ${child} (`).slice(1).filter((told) => told.split("\n")[0]?.includes("still waiting on its own background work") === true)
const shellNotices = (text: string) => [...plain(text).matchAll(/<background-result kind="shell"/g)].length

/** A worker child of `parent` given `lines`, started from a kernel cell: its session. */
const child = (server: Server, parent: string, description: string, lines: ReadonlyArray<string>) =>
  Effect.map(
    cell(server, parent, printed("START", `tools.subagent({ agent: "worker", model: "sim/sim-model", description: ${quote(description)}, prompt: ${quote(lines.join("\n"))} }).then((h) => h.sessionID)`), "START"),
    (found) => Option.getOrElse(found, () => ""),
  )
/** A child's cell that starts `command` in the background, with `extra` fields (`detached`). */
const startShell = (command: string, description: string, extra = "") =>
  kernelCall(`const s = await tools.shell({ command: ${quote(command)}, description: ${quote(description)}, background: true${extra} }); console.log("SHELL=" + s.id)`)

const fifoIn = (name: string) =>
  Effect.gen(function* () {
    const scratch = yield* Scratch
    const fifo = `${scratch.dir}/${name}.fifo`
    yield* exec("fifo", "/usr/bin/mkfifo", [fifo], { cwd: scratch.dir, env: {} })
    const fs = yield* FileSystem.FileSystem
    return { fifo, release: fs.writeFileString(fifo, "go\n").pipe(Effect.mapError((cause) => new ScenarioFailed({ step: `release ${name}`, reason: String(cause) }))) }
  })

const COVERS = ["mods/kernel/", "cmd/kernel/", "mods/subagents/"]

export const shellJobsDetached: Scenario = {
  name: "subagent-shell-jobs-detached",
  covers: COVERS,
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const command = "sleep 611"
    const parent = yield* session(server)
    const id = yield* child(server, parent, "Detached child", [startShell(command, "Detached sleeper", ", detached: true"), "verify: say DETACHED_SAID"])
    const told = yield* until(context(server, parent), (text) => waitsOf(text, id).length > 0, 60_000)
    const phase = yield* phaseOf(server, parent, id)
    const rows = yield* shellRows(server, id)
    const live = yield* running(command)
    const during = yield* context(server, parent)
    const waits = waitsOf(during, id)
    // The detached shell is ended here, by its row: nothing else ends it before the scratch server stops.
    for (const row of runningRows(rows)) yield* server.post(`/api/experimental/job/${row.id}/cancel`, {})
    const report = yield* until(context(server, parent), (text) => reportsOf(text, id) > 0, 60_000)
    const after = yield* onceSettled(server, context(server, parent), (text) => reportsOf(text, id) === 1)
    return outcomeOf([
      [id.startsWith("ses_") && told.held && waits.length === 1 && waits.every((text) => text.includes(`: ${command}`) && text.includes("DETACHED_SAID")), `the parent hears once what the child said while its detached shell runs, and which shell (${waits.length})`],
      [reportsOf(during, id) === 0, `that is progress: no report while the shell runs (${reportsOf(during, id)})`],
      [phase === "Settled:succeeded", `the kernel reads it settled, succeeded (${phase})`],
      [runningRows(rows).length === 1 && live, `its shell row still reads running (${statuses(rows)}), the shell runs`],
      [report.held && reportsOf(after.value, id) === 1 && waitsOf(after.value, id).length === 1, `one report once the shell ends (${reportsOf(after.value, id)})`],
    ], [`note: the parent's session ends: ${plain(after.value).slice(-1500)}`])
  }),
}

export const shellJobsPlain: Scenario = {
  name: "subagent-shell-jobs-plain",
  covers: COVERS,
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const gate = yield* fifoIn("plain")
    const command = `cat ${gate.fifo}`
    const parent = yield* session(server)
    const id = yield* child(server, parent, "Plain child", [startShell(command, "Short shell"), "verify: say PLAIN_SAID"])
    const ended = yield* until(context(server, id), (text) => plain(text).split("PLAIN_SAID").length > 2, 60_000)
    const during = yield* phaseOf(server, parent, id)
    const quiet = reportsOf(yield* context(server, parent), id)
    yield* gate.release
    const report = yield* until(context(server, parent), (text) => reportsOf(text, id) > 0, 60_000)
    const after = yield* onceSettled(server, Effect.zip(context(server, parent), shellRows(server, id)), ([text]) => reportsOf(text, id) === 1)
    const [text, rows] = after.value
    return outcomeOf([
      [id.startsWith("ses_") && ended.held, "the child ends its turn with its shell running"],
      [during === "Continuing:Shell" && quiet === 0, `while the shell runs the kernel reads it continuing on its shell, no report (${during}, ${quiet} reports)`],
      [report.held && reportsOf(text, id) === 1, `one report once the shell ends (${reportsOf(text, id)})`],
      [runningRows(rows).length === 0, `its shell row is closed (${statuses(rows)})`],
    ])
  }),
}

export const shellJobsFailed: Scenario = {
  name: "subagent-shell-jobs-failed",
  covers: COVERS,
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const command = "sleep 613"
    const parent = yield* session(server)
    // The cell's output carries the failing word (written apart, so the prompt does not): the turn's next request fails.
    const fail = kernelCall(`console.log(${quote(PROVIDER_FAIL.slice(0, 8))} + ${quote(PROVIDER_FAIL.slice(8))})`)
    const id = yield* child(server, parent, "Failing child", [startShell(command, "Long sleeper"), fail, "verify: say FAILED_SAID"])
    const report = yield* until(context(server, parent), (text) => reportsOf(text, id) > 0, 90_000)
    const phase = yield* phaseOf(server, parent, id)
    const after = yield* onceSettled(server, Effect.all([context(server, parent), context(server, id), shellRows(server, id), running(command)]), ([, , rows, live]) => runningRows(rows).length === 0 && !live)
    const [text, childText, rows, live] = after.value
    return outcomeOf([
      [id.startsWith("ses_") && report.held && states(text, id).join(",") === "error", `the child's turn fails and it reports its error once (${states(text, id).join(",")})`],
      [phase === "Settled:failed", `the kernel reads it settled, failed (${phase})`],
      [runningRows(rows).length === 0 && !live, `its shell row is closed (${statuses(rows)}) and the shell ended`],
      [shellNotices(childText) === 0, `no shell notice reaches the child (${shellNotices(childText)})`],
      [plain(text).includes("Background work ended with this report"), "the report says the shell ended with it"],
    ], [`note: the parent's session ends: ${plain(text).slice(-1500)}`])
  }),
}

export const shellJobsStop: Scenario = {
  name: "subagent-shell-jobs-stop",
  covers: COVERS,
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const command = "sleep 614"
    const parent = yield* session(server)
    const id = yield* child(server, parent, "Stopped child", [startShell(command, "Long sleeper"), "verify: say STOPPED_SAID"])
    const ended = yield* until(Effect.zip(context(server, id), running(command)), ([text, live]) => live && plain(text).split("STOPPED_SAID").length > 2, 60_000)
    const stopped = yield* cell(server, parent, printed("STOP", `tools.subagent.handle(${quote(id)}).then((h) => h.stop()).then(() => "stopped")`), "STOP")
    const after = yield* onceSettled(server, Effect.zip(shellRows(server, id), running(command)), ([rows, live]) => runningRows(rows).length === 0 && !live)
    const [rows, live] = after.value
    return outcomeOf([
      [id.startsWith("ses_") && ended.held, "the child ends its turn with its shell running"],
      [Option.contains(stopped, "stopped"), `the parent stops it (${Option.getOrElse(stopped, () => "no answer")})`],
      [rows.every((row) => row.status === "cancelled") && !live, `its shell row reads cancelled or is gone (${statuses(rows)}), the shell ended`],
    ])
  }),
}

export const shellJobsCut: Scenario = {
  name: "subagent-shell-jobs-cut",
  covers: COVERS,
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const gate = yield* fifoIn("cut")
    const holder = yield* fifoIn("turn")
    const command = `cat ${gate.fifo}`
    const hold = kernelCall(`await tools.shell({ command: ${quote(`cat ${holder.fifo}`)}, description: "Turn holder" }); console.log("HELD")`)
    const parent = yield* session(server)
    const id = yield* child(server, parent, "Cut child", [startShell(command, "Cut sleeper"), hold, "verify: say CUT_SAID"])
    const held = yield* until(Effect.zip(running(command), running(`cat ${holder.fifo}`)), ([a, b]) => a && b, 60_000)
    yield* server.post(`/api/session/${id}/interrupt`, {})
    const cancelled = yield* until(context(server, parent), (text) => states(text, id).includes("cancelled"), 60_000)
    const rowsDuring = yield* shellRows(server, id)
    const during = yield* phaseOf(server, parent, id)
    yield* gate.release
    const after = yield* until(shellRows(server, id), (rows) => runningRows(rows).length === 0, 60_000)
    return outcomeOf([
      [id.startsWith("ses_") && held.held, "the child's shell and its turn holder run"],
      [cancelled.held, "the cut child reports cancelled"],
      [runningRows(rowsDuring).length === 1, `its shell row still reads running after the report (${statuses(rowsDuring)})`],
      [during === "Continuing:Shell", `the row is not stale: the kernel reads the child continuing on its shell (${during})`],
      [after.held, `the row closes when the shell ends (${statuses(after.value)})`],
    ])
  }),
}
