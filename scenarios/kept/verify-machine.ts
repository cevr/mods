// The unit machine on the built pair, through the root's orchestrate tool from kernel cells, as a real root calls it,
// with the dock read from what the server holds (the same family read, rows and units the dock draws:
// mods/subagents/opencode/view.ts `read`, subagent-row.ts `subagents`, mods/prime/units.ts `unitsOf` and `unitLine`).
// - verify-dock: u goes implement → verify (changes) → implement → verify (accepted) → land on its own row, its
//   marker on its stage at each point and no row named for its batch of one; a batch of two units is one row while its
//   verifier works, named for the batch with `2 units`, its units under it on ctrl+o, each on its own row once it ends.
// - verify-origin: against a real bare origin, a commit pushed to origin's main before a verify is in the candidate
//   and the land pushes exactly the batch's Head:; one pushed after the candidate was built makes the land refuse,
//   naming verify, and origin's main stays.
// - Both: a TUI opened later (and, at verify-dock's end, after a server restart) reads the same stages on the same
//   unit rows as the one open all along: the late one holds only the newest page of each session's messages, as the
//   host's client loads on open (`REOPENED_PAGE`), the open one every message since the root began.
// The lanes' work is committed by the scenario itself; each agent runs the scripted model, held working on a shell
// that waits for the scenario's release file, then says its hand-back line.
import { Array as Arr, Boolean as Bool, Clock, Effect, FileSystem, Match, Option, Random, Schema } from "effect"
import { batchUnitsOf, headMatches, laneNote } from "../../mods/orchestrate/tools.ts"
import { REPOSITORY_RUN } from "../../mods/orchestrate/record.ts"
import { numberAt } from "../../mods/orchestrate/ledger-store.ts"
import { decodeDockUnits, DOCK, type DockUnits, landsOf, recordOf, stepsOf, unavailableOf } from "../../decider/dock-record.ts"
import { LEDGER_BINARY, ledgerQuery, ledgerSessions, ledgerStoreIn, ledgerUnits } from "../../tests/ledger.ts"
import { batchFindingsName, requestName, SPEC } from "../../mods/orchestrate/run-docs.ts"
import { shownUnits, textOf, unitColumns, unitLine, unitsOf } from "../../mods/prime/units.ts"
import { read, type Reads, type SessionInfo } from "../../mods/subagents/opencode/view.ts"
import { dockSteps } from "../../mods/prime/tui/dock-steps.ts"
import { startLoaded, stepped, subagents } from "../../mods/subagents/subagent-row.ts"
import { cell, context, followed, keptOf, kernelCall, printed, prompt, quote, session, SIM, until } from "../runner/drive.ts"
import { age, DAY_MS, exists, linesOf, storeOf } from "./session-retention.ts"
import { gitEnv, projectOrigin, REPO } from "./project-origin.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"
import { exec, type Knobs, MISSING_LEDGER_BINARY, type Server, SIM_OPUS } from "../runner/server.ts"
import { firePass, gate, publishIndex, TRIGGERED } from "../runner/kit.ts"
import type { ChildProcessSpawner } from "effect/process"

const COVERS = ["mods/orchestrate/", "cmd/orchestrate/", "mods/prime/units.ts", "mods/prime/tui/live.tsx", "mods/prime/tui/dock-steps.ts", "decider/dock-record.ts", "mods/kernel/operations.ts", "mods/subagents/", "scenarios/kept/verify-machine.ts"]
const WIDTH = 140
/** The messages a TUI opened now holds of a session: the newest page the host's client reads on open (its messagePageLimit). */
const REOPENED_PAGE = 20

/** A session as the server lists it, narrowed to what the dock's family read takes (view.ts `SessionInfo`). */
const Listed = Schema.Struct({
  id: Schema.String,
  parentID: Schema.optionalKey(Schema.NullOr(Schema.String)),
  title: Schema.optionalKey(Schema.String),
  agent: Schema.optionalKey(Schema.String),
  outcome: Schema.optionalKey(Schema.String),
  time: Schema.optionalKey(Schema.Struct({ created: Schema.Number, busy: Schema.optionalKey(Schema.Number), idle: Schema.optionalKey(Schema.Number), updated: Schema.optionalKey(Schema.Number) })),
  metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
})
const decodeSessions = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Listed) })))
const decodeActive = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ data: Schema.Record(Schema.String, Schema.Json) })))
const decodeContext = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Schema.Json) })))
/** Which TUI reads the dock: the one open since the root began, holding every message, or one opened now. */
type Opened = "open" | "reopened"
/** A session's messages as the TUI `opened` holds them, oldest first. */
const messagesOf = (m: Machine, id: string, opened: Opened) =>
  Effect.map(
    Effect.flatMap(m.server.get(either(opened === "open", `/api/session/${id}/context`, `/api/session/${id}/message?limit=${REOPENED_PAGE}&order=desc`)), (text) => decodeContext(text).pipe(Effect.mapError(unread("messages")))),
    (read) => either(opened === "open", read.data, read.data.toReversed()),
  )
const unread = (step: string) => (cause: unknown) => new ScenarioFailed({ step, reason: String(cause) })
/** `yes` when `chosen`, else `no`. */
const either = <A>(chosen: boolean, yes: A, no: A): A => {
  if (chosen) return yes
  return no
}


/** One run of the machine: the server, its root session and the origin. */
interface Machine {
  readonly server: Server
  readonly root: string
  readonly origin: string
  readonly dir: string
  readonly evidence: string
  readonly git: (cwd: string, args: ReadonlyArray<string>) => Effect.Effect<string, ScenarioFailed, ChildProcessSpawner.ChildProcessSpawner>
  readonly marks: { n: number }
  /** How long each hand-back took to end its agent and to move its unit's log, for the evidence. */
  readonly timings: Array<string>
  /** The release gate the held agents wait on (kit.ts `gate`). */
  readonly gate: { readonly url: (tag: string) => string; readonly open: (tag: string) => Effect.Effect<void> }
}

/** The project's origin: a bare clone of it made once per server, its main the project's. */
const machineOf = () =>
  Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const env = gitEnv(server.home)
    const git = (cwd: string, args: ReadonlyArray<string>) => Effect.map(exec("git", "git", args, { cwd, env }), (out) => out.trim())
    // The ledger's project `project` is registered on the scratch store for this origin, as the owner registers one: the
    // binary resolves the checkout (and every work lane of it) to it from its origin; the plugin never names it.
    const origin = yield* projectOrigin(server)
    const root = yield* session(server)
    return { server, root, origin, dir: scratch.dir, evidence: scratch.evidence, git, marks: { n: 0 }, timings: [], gate: yield* gate } satisfies Machine
  })

/** A call of the root's tool from a kernel cell: its answer, or `ERR <message>`. */
const call = (m: Machine, tool: string, input: Schema.Json) =>
  Effect.gen(function* () {
    m.marks.n += 1
    const mark = `OUT${m.marks.n}`
    const said = yield* cell(m.server, m.root, printed(mark, `tools.${tool}(${quote(input)})`), mark, 120_000)
    return Option.getOrElse(said, () => "ERR no answer")
  })

const orch = (m: Machine, input: Schema.Json) => call(m, "orchestrate", input)

/** Sets the project's land checks (a workspace's focused gate and the merge check) to `command`. */
const holdChecks = (m: Machine, command: string) =>
  Effect.forEach(["rift.focus", "rift.mergeCheck"], (key) => m.git(m.server.project, ["config", key, command]), { discard: true })

/** Origin's main, as the bare origin holds it. */
const originMain = (m: Machine) => m.git(m.origin, ["rev-parse", "refs/heads/main"])

/** A unit's last move as the host's ledger holds it (`→ <phase> r<round>`, a stuck phase `blocked`); empty when it holds no move of it. */
const logOf = (m: Machine, unit: string) =>
  Effect.sync(() =>
    ledgerUnits(m.server.ledgerDir, REPO)
      .filter((row) => row.id === unit && row.phase !== "new")
      .map((row) => `→ ${either(row.phase === "stuck", "blocked", row.phase)} r${row.round}`)
      .join("\n"),
  )

/** The run the host's ledger holds `unit` in (the one its lane opened it in); none when the ledger holds no such unit, as with no binary. */
const runOf = (m: Machine, unit: string) =>
  Effect.sync(() => Arr.findFirst(ledgerUnits(m.server.ledgerDir, REPO), (row) => row.id === unit).pipe(Option.map((row) => row.run)))

/** A unit's document put in the run the ledger holds it in, as its role puts it; nothing when the ledger holds no run of it. */
const unitDocPut = (m: Machine, unit: string, name: string, body: string) =>
  Effect.flatMap(runOf(m, unit), (run) => Effect.forEach(Option.toArray(run), (each) => docPut(m, each, Option.some(unit), name, body), { discard: true }))

/** A run's document `name` (a unit's when `unit` is some) put on the scratch ledger, as a role puts it: the body from a file. */
const docPut = (m: Machine, run: string, unit: Option.Option<string>, name: string, body: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    m.marks.n += 1
    const file = `${m.dir}/doc-${m.marks.n}.md`
    yield* fs.writeFileString(file, body).pipe(Effect.orDie)
    const args = ["--store", ledgerStoreIn(m.server.ledgerDir), "doc-put", "-actor", "scenario", "-command-id", `scenario-doc-${m.marks.n}`, "-repo", REPO, "-run", run, "-name", name, "--file", file]
    yield* exec(`doc-put ${name}`, LEDGER_BINARY, [...args, ...Option.match(unit, { onNone: () => [], onSome: (each) => ["-unit", each] })], { cwd: m.dir, env: { HOME: m.server.home } })
  })

/** A document as `doc-get` answers it: its newest revision's body. */
const DocGot = Schema.fromJsonString(Schema.Struct({ body: Schema.String }))

/** A run's document as the scratch ledger holds it, its newest revision; empty when there is none. */
const docGet = (m: Machine, run: string, name: string) =>
  exec(`doc-get ${name}`, LEDGER_BINARY, ["--store", ledgerStoreIn(m.server.ledgerDir), "doc-get", "-repo", REPO, "-run", run, "-name", name], { cwd: m.dir, env: { HOME: m.server.home } }).pipe(
    Effect.map((out) => Option.getOrElse(Option.map(Schema.decodeUnknownOption(DocGot)(out), (got) => got.body), () => "")),
    Effect.orElseSucceed(() => ""),
  )

const lastLine = (text: string) => text.trim().split("\n").at(-1) ?? ""

/** The path a lane's answer ends with, in its last line `(lane: <path>)`. */
const lanePathOf = (answer: string): Option.Option<string> =>
  Option.map(Option.filter(Arr.last(answer.trimEnd().split("\n")), (line) => line.startsWith("(lane: ")), (line) => line.slice("(lane: ".length, -1))

/** Lanes `unit` and puts its spec in the run the lane opened it in: its lane's path. */
const lane = (m: Machine, unit: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const said = yield* orch(m, { action: "lane", unit })
    const path = lanePathOf(said)
    if (Option.isSome(path)) {
      yield* unitDocPut(m, unit, SPEC, `# ${unit}\n`)
      return path.value
    }
    yield* Effect.orDie(fs.writeFileString(`${m.evidence}/lane-${unit}.txt`, `${said}\n\n${yield* context(m.server, m.root)}`))
    return yield* new ScenarioFailed({ step: `lane ${unit}`, reason: `no lane in its answer: ${m.evidence}/lane-${unit}.txt` })
  })

/** An agent held working until the scenario writes `release`, then saying `line`: its session. */
const startHeld = (m: Machine, agent: string, model: string, step: { readonly run: string; readonly unit: string; readonly round: number }, description: string, release: string, line: string) =>
  Effect.gen(function* () {
    // A kernel cell that waits, no tool called, until the scenario opens its gate: the agent works till then.
    const hold = `verify: call kernel ${quote({ code: `await fetch(${quote(release)}); console.log("released")` })}`
    const spec = { agent, model, step, description, prompt: `${hold}\nverify: say ${line}`, background: true }
    m.marks.n += 1
    const mark = `START${m.marks.n}`
    const said = yield* cell(m.server, m.root, printed(mark, `tools.subagent(${quote(spec)}).then((h) => h.sessionID)`), mark, 120_000)
    return Option.getOrElse(said, () => "")
  })

/** The release gate's URL for `tag` (kit.ts `gate`): a holder fetches it and is answered once the scenario opens the tag. */
const releaseFile = (m: Machine, tag: string) => m.gate.url(tag)
/** Releases every holder of `tag`: its gate opened. */
const release = (m: Machine, tag: string) => m.gate.open(tag)

/** Commits round `round` in `path` and writes its request: the lane head. */
const commitRound = (m: Machine, unit: string, path: string, round: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFileString(`${path}/${unit}-r${round}.txt`, `${unit} r${round}\n`).pipe(Effect.orDie)
    yield* m.git(path, ["add", "-A"])
    yield* m.git(path, ["commit", "-qm", `feat: ${unit} r${round}`])
    const head = yield* m.git(path, ["rev-parse", "HEAD"])
    yield* unitDocPut(m, unit, requestName(round), `Head: ${head}\n`)
    return head
  })

/** The implementor of round `round`, started held; the scenario takes its frame, then releases it. */
const implementHeld = (m: Machine, unit: string, path: string, round: number) =>
  Effect.gen(function* () {
    const head = yield* commitRound(m, unit, path, round)
    const tag = `${unit}-i${round}`
    const child = yield* startHeld(m, "implementor", "sim/sim-model", { run: REPOSITORY_RUN, unit, round }, `round ${round} ${laneNote(path)}`, releaseFile(m, tag), `implementor ${unit} r${round}: ready ${requestName(round)}`)
    return { head, tag, child }
  })

/** The batch a verify answer opened on the ledger: its run, its name, and its brief's Base: and Head: lines. */
const batchOf = (m: Machine, said: string) =>
  Effect.gen(function* () {
    const found = Option.fromNullishOr(/Batch opened on the ledger: run (\S+), batch (\S+)\./.exec(said))
    if (Option.isNone(found)) return yield* new ScenarioFailed({ step: "verify", reason: `no batch opened in the verify answer: ${said.slice(0, 1500)}` })
    const run = found.value[1] ?? ""
    const name = found.value[2] ?? ""
    const text = yield* docGet(m, run, name)
    return {
      run,
      name,
      base: /^Base: ([0-9a-f]{40})$/m.exec(text)?.[1] ?? "",
      head: /^Head: ([0-9a-f]{40})$/m.exec(text)?.[1] ?? "",
      /** Each unit it lists, with the lane head it verifies. */
      units: batchUnitsOf(text),
    }
  })

/** The verifier of `batch`, started held with its findings put on the ledger: the scenario takes its frame, then releases it. */
const verifyHeld = (m: Machine, batch: { readonly run: string; readonly name: string; readonly head: string }, units: ReadonlyArray<{ readonly unit: string; readonly round: number }>, verdict: string) =>
  Effect.gen(function* () {
    const findings = batchFindingsName(batch.name)
    const line = `verifier ${batch.name} r1: ${verdict} ${findings}`
    const table = units.map((each) => `| ${each.unit} | r${each.round} | ${verdict} |`).join("\n")
    yield* docPut(m, batch.run, Option.none(), findings, `${line}\n\n| Unit | Round | Verdict |\n| --- | --- | --- |\n${table}\n`)
    const tag = `${batch.name}-v`
    const child = yield* startHeld(m, "verifier", `anthropic/${SIM_OPUS}`, { run: batch.run, unit: batch.name, round: 1 }, `verify ${batch.name}`, releaseFile(m, tag), `${line}\nverify: say Head: ${batch.head}`)
    return { tag, child }
  })

/** The dock as the TUI draws it from what the server holds for the root's family: every unit's row, the live ones and all. */
const dockOf = (m: Machine, opened: Opened = "open") =>
  Effect.gen(function* () {
    const listed = (yield* decodeSessions(yield* m.server.get("/api/session?limit=200")).pipe(Effect.mapError(unread("sessions")))).data
    const active = Object.keys((yield* decodeActive(yield* m.server.get("/api/session/active")).pipe(Effect.mapError(unread("active")))).data)
    const byId = new Map(listed.map((info): readonly [string, SessionInfo] => [info.id, info]))
    const parentOf = (id: string) => Option.flatMap(Option.fromUndefinedOr(byId.get(id)), (info) => Option.fromNullishOr(info.parentID))
    const inFamily = (id: string, seen: number): boolean =>
      seen < 8 && Option.exists(parentOf(id), (parent) => parent === m.root || inFamily(parent, seen + 1))
    const family = [m.root, ...[...byId.keys()].filter((id) => inFamily(id, 0))]
    const messages = new Map<string, ReadonlyArray<unknown>>()
    for (const id of family) messages.set(id, yield* messagesOf(m, id, opened))
    const reads: Reads = {
      session: {
        get: (id) => byId.get(id),
        root: () => m.root,
        family: () => family,
        status: (id) => either<"running" | "idle">(active.includes(id), "running", "idle"),
        message: { list: (id) => Option.getOrElse(Option.fromUndefinedOr(messages.get(id)), () => []) },
        permission: { list: () => [] },
        form: { list: () => [] },
      },
      shell: { list: () => [] },
    }
    const read_ = read(reads, m.root)
    // The root's dock record, as the TUI reads it from the root session, and the units the host's ledger holds, as the
    // TUI reads them over the plugin's dock RPC (mods/prime/tui/live.tsx).
    const record = recordOf(Option.fromUndefinedOr(byId.get(m.root)))
    const children = subagents(read_, m.root)
    // Every row is shown (ctrl+o), so the ones whose start is not loaded are named, as the dock names them.
    const ledger = yield* dockUnitsOf(m, dockSteps().ask(children.map((row) => row.id), startLoaded(read_)))
    const rows = stepped(read_, children, Option.match(ledger, { onNone: () => new Map<never, never>(), onSome: stepsOf }))
    const units = unitsOf(rows, Option.match(ledger, { onNone: () => [], onSome: landsOf }), yield* Clock.currentTimeMillis, record.batches)
    const all = shownUnits(units, true)
    const cols = unitColumns(all, WIDTH)
    const line = (unit: (typeof all)[number]) => textOf(unitLine(unit, WIDTH, cols, Option.none())).trim()
    return { live: shownUnits(units, false).map(line), all: all.map(line), ledger: Option.flatMap(ledger, unavailableOf) }
  })

const DockAnswer = Schema.fromJsonString(Schema.Struct({ output: Schema.Unknown }))
/** The plugin's dock RPC answer for the root, as the TUI reads it (mods/prime/opencode/dock.ts); none when it does not answer. */
const dockUnitsOf = (m: Machine, children: ReadonlyArray<string>): Effect.Effect<Option.Option<DockUnits>> =>
  m.server.post(`/api/rpc/${DOCK.id}/units`, { input: { sessionID: m.root, children: [...children] } }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(DockAnswer)),
    Effect.map((answer) => decodeDockUnits(answer.output)),
    Effect.orElseSucceed(() => Option.none<DockUnits>()),
  )

/** The project the ledger's rows carry: the one registered for the project's origin (machineOf). */

/**
 * The ledger after u landed (law (i)): the scratch store, read through the binary's own `query` as any reader does,
 * holds u landed at the head its accepted batch verified, its two verify receipts (changes, then accepted), and the
 * root's four sessions on it with their roles, rounds and verdicts.
 */
const ledgerLanded = (m: Machine, unitHead: string, pushed: string) =>
  Effect.gen(function* () {
    const dir = m.server.ledgerDir
    const read = Effect.sync(() => ledgerUnits(dir, REPO).filter((unit) => unit.id === "u"))
    const seen = yield* until(read, (units) => units.some((unit) => unit.status === "landed"), 30_000)
    const landedRight = seen.value.some((unit) => unit.status === "landed" && Option.exists(unit.landed, (commit) => headMatches(commit, pushed)) && Option.exists(unit.head, (head) => headMatches(head, unitHead)))
    const receipts = ledgerQuery(dir, "SELECT exit_code FROM receipts WHERE unit_id = 'u' ORDER BY seq_order").rows.flatMap((row) => Option.toArray(numberAt(row, 0)))
    // A verifier's session names its batch as its unit: read as `batch`, the batch's name changing every run.
    const sessions = ledgerSessions(dir)
      .filter((row) => Option.contains(row.parent, m.root) && Option.isSome(row.role))
      .map((row) => [row.role, row.unit, row.round, row.verdict].map((field) => Option.getOrElse(Option.map(field, String), () => "-")).join(" ").replace(/ batch-\S+/, " batch"))
    const units = seen.value.map((each) => `${each.run}/${each.id} ${each.status} phase ${each.phase} r${each.round} head ${Option.getOrElse(each.head, () => "-")} landed ${Option.getOrElse(each.landed, () => "-")}`)
    const sessionsRight = sessions.join(" / ") === ["implementor u 1 ready", "verifier batch 1 changes", "implementor u 2 ready", "verifier batch 1 accepted"].join(" / ")
    return [
      seen.held && landedRight && receipts.join(",") === "1,0" && sessionsRight,
      `the ledger holds u landed at its verified head (${unitHead.slice(0, 10)}, pushed ${pushed.slice(0, 10)}): units [${units.join(" / ")}]; verify receipts' exits [${receipts.join(",")}]; the root's sessions [${sessions.join(" / ")}]`,
    ] as const
  })

/** The row of `unit` among `lines`. */
const rowOf = (lines: ReadonlyArray<string>, unit: string) => lines.find((line) => line.startsWith(`${unit} `)) ?? "(no row)"
const TRACKS = { implement: "●──◆──○", verify: "●──●──◆", landed: "●──●──●" } as const
type Stage = keyof typeof TRACKS
const reads = (row: string, stage: Stage) => row.includes(`${TRACKS[stage]}  ${stage}`)
const batchRows = (lines: ReadonlyArray<string>) => lines.filter((line) => line.startsWith("batch-"))
/** The row of `unit` under its batch's row (ctrl+o): its tree line, its name, then its track and stage, nothing after. */
const underRow = (unit: string) => new RegExp(`^[├└]─ ${unit} +${TRACKS.verify}  verify$`)
/**
 * Whether `dock` draws the live verifier of `batch` once: its row, the only live one, reads verify and counts `units`,
 * and each unit is under it among all of them, on no row of its own.
 */
const oneRowOf = (dock: { readonly live: ReadonlyArray<string>; readonly all: ReadonlyArray<string> }, batch: string, units: ReadonlyArray<string>) => {
  const row = rowOf(dock.live, batch)
  const listed = units.every((unit) => rowOf(dock.all, unit) === "(no row)" && dock.all.filter((line) => underRow(unit).test(line)).length === 1)
  return dock.live.length === 1 && batchRows(dock.all).length === 1 && reads(row, "verify") && row.includes(` ${units.length} units `) && listed
}
/** Each row's name, track and stage: what a TUI opened later must read as the open one does (its times move on). */
const stagesOf = (lines: ReadonlyArray<string>) => lines.map((line) => line.split(/\s+/).slice(0, 3).join(" "))

/**
 * A TUI opened now against the one open all along: the check that both read the same stages on the same rows, every
 * unit's (ctrl+o) and `batches` named for a batch: one while a batch of several is verified, else none. `open` is the
 * open one's rows when they were read before (a restart).
 */
const reopenedCheck = (m: Machine, label: string, { open, batches = 0 }: { readonly open?: ReadonlyArray<string>; readonly batches?: number } = {}) =>
  Effect.gen(function* () {
    const was = open ?? (yield* dockOf(m)).all
    const now = (yield* dockOf(m, "reopened")).all
    const same = stagesOf(was).join("\n") === stagesOf(now).join("\n")
    return [same && batchRows(now).length === batches, `a TUI opened ${label} reads what the open one does: open [${stagesOf(was).join(" / ")}], opened later [${stagesOf(now).join(" / ")}]`] as const
  })

/** The dock once `unit` reads `stage` on a live row (at most 30 s): the frame, and whether it came. */
const frameAt = (m: Machine, units: ReadonlyArray<string>, stage: Stage, all = false) =>
  until(dockOf(m), (dock) => units.every((unit) => reads(rowOf(either(all, dock.all, dock.live), unit), stage)), 30_000)

/**
 * `unit`'s log once its last line matches `pattern` (at most 60 s), read after the agent whose hand-back moves it
 * (`child`) has ended (at most 120 s): its own pace under load is not what the check judges.
 */
const waitLog = (m: Machine, unit: string, pattern: RegExp, child: string) =>
  Effect.gen(function* () {
    const began = yield* Clock.currentTimeMillis
    const ended = yield* until(m.server.get("/api/session/active"), (text) => !text.includes(child), 120_000)
    const endedAt = yield* Clock.currentTimeMillis
    const logged = yield* until(logOf(m, unit), (text) => pattern.test(lastLine(text)), 60_000)
    const loggedAt = yield* Clock.currentTimeMillis
    m.timings.push(`${unit} ${pattern.source}: agent ${child} ended after ${endedAt - began} ms (${either(ended.held, "seen", "not seen")}), log ${either(logged.held, "moved", "not moved")} ${loggedAt - endedAt} ms later; last line "${lastLine(logged.value)}"`)
    return logged
  })

export const verifyDock: Scenario = {
  name: "verify-dock",
  covers: COVERS,
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const m = yield* machineOf()
    const checks: Array<readonly [boolean, string]> = []
    const notes: Array<string> = []
    const fs = yield* FileSystem.FileSystem
    const progress = `${m.evidence}/verify-dock.progress.txt`
    /** Keeps a frame with the evidence, and checks that every row of it, live and all, draws exactly three marks. */
    const keep = (label: string, dock: { readonly live: ReadonlyArray<string>; readonly all: ReadonlyArray<string> }, lines: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const shown = `frame ${label}:\n  ${lines.join("\n  ") || "(no rows)"}\n  all: ${dock.all.join(" / ")}`
        notes.push(shown)
        yield* fs.writeFileString(progress, `${shown}\n`, { flag: "a" }).pipe(Effect.orDie)
        // No fourth mark: landing is no stage.
        const marksOf = (row: string) => (row.match(/[●◆○]/gu) ?? []).length
        const wrong = [...dock.live, ...dock.all].filter((row) => marksOf(row) !== 3)
        checks.push([wrong.length === 0, `${label}: every row has three marks (${wrong.join(" / ") || "all three"})`])
      })
    const frame = (label: string, units: ReadonlyArray<string>, stage: Stage, all = false) =>
      Effect.gen(function* () {
        const seen = yield* frameAt(m, units, stage, all)
        const lines = either(all, seen.value.all, seen.value.live)
        yield* keep(label, seen.value, lines)
        checks.push([seen.held && batchRows(lines).length === 0, `${label}: ${units.map((unit) => rowOf(lines, unit)).join(" | ")}; rows named for a batch: ${batchRows(lines).length}`])
      })
    /** The frame once the verifier of `batch`, which covers several `units`, is one row that counts them (`oneRowOf`). */
    const batchFrame = (label: string, batch: string, units: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const seen = yield* until(dockOf(m), (dock) => oneRowOf(dock, batch, units), 30_000)
        yield* keep(label, seen.value, seen.value.live)
        checks.push([seen.held, `${label}: one live row, named for the batch, counts its ${units.length} units, each listed under it: live [${seen.value.live.join(" / ")}], all [${seen.value.all.join(" / ")}]`])
      })
    const u = yield* lane(m, "u")
    // Round 1: implement, then verify with a changes verdict.
    const i1 = yield* implementHeld(m, "u", u, 1)
    yield* frame("implementor r1 working", ["u"], "implement")
    yield* release(m, i1.tag)
    checks.push([(yield* waitLog(m, "u", /→ verify r1\b/, i1.child)).held, "the implementor's hand-back moves u to verify r1"])
    const b1 = yield* batchOf(m, yield* orch(m, { action: "verify", units: ["u"] }))
    const v1 = yield* verifyHeld(m, b1, [{ unit: "u", round: 1 }], "changes")
    yield* frame(`verifier of ${b1.name} (changes) working`, ["u"], "verify")
    yield* release(m, v1.tag)
    checks.push([(yield* waitLog(m, "u", /→ implement r2\b/, v1.child)).held, "changes moves u back to implement r2"])
    // Round 2: implement, verify, accepted, land.
    const i2 = yield* implementHeld(m, "u", u, 2)
    yield* frame("implementor r2 working", ["u"], "implement")
    yield* release(m, i2.tag)
    checks.push([(yield* waitLog(m, "u", /→ verify r2\b/, i2.child)).held, "the implementor's r2 hand-back moves u to verify r2"])
    const b2 = yield* batchOf(m, yield* orch(m, { action: "verify", units: ["u"] }))
    const v2 = yield* verifyHeld(m, b2, [{ unit: "u", round: 2 }], "accepted")
    yield* frame(`verifier of ${b2.name} (accepted) working`, ["u"], "verify")
    checks.push(yield* reopenedCheck(m, "after a verify"))
    yield* release(m, v2.tag)
    yield* until(m.server.get(`/api/session/active`), (text) => !text.includes(v2.child), 30_000)
    // The land outlasts its cell's hold: its checks wait on a release file the scenario writes only once the cell runs
    // on, so the land ends later, every run, and the cell's end wakes the root with the land's answer.
    const landHold = releaseFile(m, "land-u")
    yield* holdChecks(m, `curl -s ${landHold} > /dev/null`)
    m.marks.n += 1
    const mark = `OUT${m.marks.n}`
    yield* prompt(m.server, m.root, `${kernelCall(printed(mark, `tools.orchestrate(${quote({ action: "land", units: ["u"] })})`))}\nverify: say ${mark}_SAID`)
    const ranOn = yield* until(context(m.server, m.root), (text) => Option.isSome(keptOf(text, mark)), 60_000)
    const handle = keptOf(ranOn.value, mark)
    checks.push([Option.isSome(handle), `the land outlasts its cell's hold: the turn ends and the cell runs on as ${Option.getOrElse(handle, () => "(no handle)")}`])
    yield* frame("land runs on past its cell's turn (all units)", ["u"], "verify", true)
    yield* release(m, "land-u")
    const landed = Option.getOrElse(
      yield* Option.match(handle, { onNone: () => Effect.succeedNone, onSome: (kept) => followed(m.server, m.root, kept, mark, 120_000) }),
      () => "ERR no answer",
    )
    yield* holdChecks(m, "true")
    const pushed = yield* originMain(m)
    checks.push([!landed.startsWith("ERR"), `the cell's end wakes the root with the land's answer: ${landed.slice(0, 160)}`])
    checks.push([pushed === b2.head, `land pushes exactly the batch's Head: (origin main ${pushed.slice(0, 10)}, Head: ${b2.head.slice(0, 10)}; ${landed.slice(0, 160)})`])
    yield* frame("after the land ends (all units)", ["u"], "landed", true)
    // A landed unit hides from the live dock (only ctrl+o's all-units view shows it).
    const liveAfter = (yield* dockOf(m)).live
    checks.push([rowOf(liveAfter, "u") === "(no row)", `after landing u has no live row (live: ${liveAfter.join(" / ") || "(no rows)"})`])
    checks.push(yield* reopenedCheck(m, "after a cut land"))
    checks.push(yield* ledgerLanded(m, Option.getOrElse(Option.map(Option.fromUndefinedOr(b2.units.find((each) => each.unit === "u")), (each) => each.head), () => b2.head), pushed))
    // A batch of two units: one row, the batch's, while its verifier works; once it ended, each unit's own row at verify.
    const v = yield* lane(m, "v")
    const w = yield* lane(m, "w")
    for (const [unit, path] of [["v", v], ["w", w]] as const) {
      const held = yield* implementHeld(m, unit, path, 1)
      yield* release(m, held.tag)
      yield* waitLog(m, unit, /→ verify r1\b/, held.child)
    }
    const pair = yield* batchOf(m, yield* orch(m, { action: "verify", units: ["v", "w"] }))
    const vp = yield* verifyHeld(m, pair, [{ unit: "v", round: 1 }, { unit: "w", round: 1 }], "accepted")
    yield* batchFrame(`verifier of ${pair.name} (two units) working`, pair.name, ["v", "w"])
    checks.push(yield* reopenedCheck(m, "while a batch of two is verified", { batches: 1 }))
    yield* release(m, vp.tag)
    yield* until(m.server.get("/api/session/active"), (text) => !text.includes(vp.child), 30_000)
    yield* frame(`verifier of ${pair.name} ended (all units)`, ["v", "w"], "verify", true)
    checks.push(yield* reopenedCheck(m, "at the end"))
    // The server restarts, as after an install: a TUI opened then reads what the open one read before it.
    const before = (yield* dockOf(m)).all
    yield* m.server.restart(yield* m.server.knobs)
    checks.push(yield* reopenedCheck(m, "after a server restart", { open: before }))
    return outcomeOf(checks, [...notes, ...m.timings.map((line) => `timing ${line}`)])
  }),
}

export const verifyOrigin: Scenario = {
  name: "verify-origin",
  covers: COVERS,
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const m = yield* machineOf()
    const checks: Array<readonly [boolean, string]> = []
    const notes: Array<string> = []
    const fs = yield* FileSystem.FileSystem
    const progress = `${m.evidence}/verify-origin.progress.txt`
    /** A check, written to the progress file as it comes, so a run cut short still shows how far it got. */
    const check = (held: boolean, line: string) =>
      Effect.andThen(fs.writeFileString(progress, `${either(held, "PASS", "FAIL")} ${line}\n`, { flag: "a" }).pipe(Effect.orDie), Effect.sync(() => checks.push([held, line])))
    const step = (line: string) => fs.writeFileString(progress, `step ${line}\n`, { flag: "a" }).pipe(Effect.orDie)
    /** Pushes one commit to origin's main from a clone of its own: the commit. */
    const pushElsewhere = (tag: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const other = `${m.dir}/other-${tag}`
        yield* m.git(m.dir, ["clone", "-q", m.origin, other])
        yield* fs.writeFileString(`${other}/${tag}.txt`, `${tag}\n`).pipe(Effect.orDie)
        yield* m.git(other, ["add", "-A"])
        yield* m.git(other, ["commit", "-qm", `chore: ${tag}`])
        yield* m.git(other, ["push", "-q", "origin", "HEAD:main"])
        return yield* m.git(other, ["rev-parse", "HEAD"])
      })
    const accept = (unit: string) =>
      Effect.gen(function* () {
        const path = yield* lane(m, unit)
        const held = yield* implementHeld(m, unit, path, 1)
        yield* release(m, held.tag)
        yield* waitLog(m, unit, /→ verify r1\b/, held.child)
        return path
      })
    // 3b: a commit on origin's main before the verify is in the candidate, and the land pushes exactly Head:.
    yield* accept("x")
    const moved = yield* pushElsewhere("before-verify")
    yield* step(`origin main moved to ${moved.slice(0, 10)}; verify x`)
    const bx = yield* batchOf(m, yield* orch(m, { action: "verify", units: ["x"] }))
    yield* check(bx.base === moved, `verify builds on origin's main as origin holds it (Base: ${bx.base.slice(0, 10)}, origin main ${moved.slice(0, 10)})`)
    const vx = yield* verifyHeld(m, bx, [{ unit: "x", round: 1 }], "accepted")
    yield* release(m, vx.tag)
    yield* until(m.server.get("/api/session/active"), (text) => !text.includes(vx.child), 30_000)
    yield* step(`batch x: Base ${bx.base.slice(0, 10)} Head ${bx.head.slice(0, 10)}; land x`)
    const landX = yield* orch(m, { action: "land", units: ["x"] })
    const afterX = yield* originMain(m)
    const opened = yield* reopenedCheck(m, "after an uncut land")
    yield* check(opened[0], opened[1])
    yield* check(afterX === bx.head, `the land fast-forwards origin's main to exactly Head: (origin main ${afterX.slice(0, 10)}, Head: ${bx.head.slice(0, 10)}; ${landX.slice(0, 160)})`)
    // 3c: origin's main moves after the candidate is built: the land refuses, naming verify, and origin stays.
    yield* accept("y")
    const by = yield* batchOf(m, yield* orch(m, { action: "verify", units: ["y"] }))
    const vy = yield* verifyHeld(m, by, [{ unit: "y", round: 1 }], "accepted")
    yield* release(m, vy.tag)
    yield* until(m.server.get("/api/session/active"), (text) => !text.includes(vy.child), 30_000)
    const later = yield* pushElsewhere("after-verify")
    yield* step(`batch y: Base ${by.base.slice(0, 10)}; origin main moved to ${later.slice(0, 10)}; land y`)
    const landY = yield* orch(m, { action: "land", units: ["y"] })
    const afterY = yield* originMain(m)
    yield* check(landY.startsWith("ERR") && /verify/.test(landY) && afterY === later, `a land after origin's main moved past the candidate's base refuses naming verify, origin main stays ${later.slice(0, 10)} (now ${afterY.slice(0, 10)}; ${landY.slice(0, 200)})`)
    notes.push(`batch x: Base ${bx.base} Head ${bx.head}; batch y: Base ${by.base} Head ${by.head}`)
    return outcomeOf(checks, [...notes, ...m.timings.map((line) => `timing ${line}`)])
  }),
}

/**
 * ledger-missing (law (ii)): with the `orchestrate` binary set to a path with none, a unit's lane, its implementor's
 * start and hand-back and its move still run as with one; the root's status says `ledger unavailable: <why>` once,
 * its next status not again; the dock still shows the unit's row, with the one line saying why. The server then
 * starts again with the host's binary.
 */
export const ledgerMissing: Scenario = {
  name: "ledger-missing",
  covers: ["mods/orchestrate/process/ledger-store.ts", "mods/orchestrate/ledger/", "cmd/orchestrate/server.ts", "mods/prime/tui/live.tsx", "decider/dock-record.ts", "scenarios/kept/verify-machine.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const m = yield* machineOf()
    const knobs = yield* m.server.knobs
    const checks: Array<readonly [boolean, string]> = []
    const missing = Effect.gen(function* () {
      yield* m.server.restart({ ...knobs, ledger: "missing" })
      const path = yield* lane(m, "z")
      const held = yield* implementHeld(m, "z", path, 1)
      yield* frameAt(m, ["z"], "implement")
      yield* release(m, held.tag)
      // With no binary there is no ledger to move z on: its hand-back ends its agent, and nothing holds a move of it.
      const ended = yield* until(m.server.get("/api/session/active"), (text) => !text.includes(held.child), 120_000)
      checks.push([ended.held && (yield* logOf(m, "z")) === "", "with no binary the implementor's hand-back still ends its agent, and no move of z is kept"])
      const first = yield* orch(m, { action: "status" })
      const second = yield* orch(m, { action: "status" })
      const said = (text: string) => text.split("\n").filter((line) => line.startsWith("ledger unavailable: ")).length
      checks.push([
        said(first) === 1 && first.includes(MISSING_LEDGER_BINARY) && said(second) === 0,
        `the root's status says the ledger is unavailable once (first status: ${said(first)} line(s), naming the path: ${first.includes(MISSING_LEDGER_BINARY)}; the next: ${said(second)})`,
      ])
      const dock = yield* dockOf(m)
      checks.push([
        Option.exists(dock.ledger, (line) => line.startsWith("ledger unavailable: ")) && dock.all.some((row) => row.startsWith("z ")),
        `the dock shows z's row and the ledger's line: [${dock.all.join(" / ")}] ${Option.getOrElse(dock.ledger, () => "(no line)")}`,
      ])
    })
    yield* missing.pipe(Effect.ensuring(Effect.ignore(m.server.restart(knobs))))
    return outcomeOf(checks, m.timings.map((line) => `timing ${line}`))
  }),
}

/**
 * A kept session start as the plugin's journal holds it (process/ledger-journal.ts `Kept`, JSON): seeds a journal the
 * next start reads. Written out, not encoded here: the runner's own copy of effect does not encode a number through
 * `toCodecJson` (it asks for "Infinity" | "-Infinity" | "NaN"), where the plugin's does.
 */
const keptLine = (id: string, session: string, cwd: string) =>
  `{"k":"kept","id":"${id}","cwd":"${cwd}","write":{"_tag":"SessionReport","commandId":"${id}","session":"${session}","rev":1,"fields":{"started":"2026-12-03T10:00:00.000Z"}}}`

/** `n` workers started at once from one cell, each held until `release` is written: their starts' writes come together. */
const startManyHeld = (m: Machine, n: number, release: string) =>
  Effect.gen(function* () {
    const hold = `verify: call kernel ${quote({ code: `await fetch(${quote(release)}); console.log("released")` })}`
    const specs = Array.from({ length: n }, (_, k) => ({ agent: "implementor", model: "sim/sim-model", step: { run: REPOSITORY_RUN, unit: `many${k}`, round: 1 }, description: `many${k}`, prompt: `${hold}\nverify: say implementor many${k} r1: ready`, background: true }))
    m.marks.n += 1
    const mark = `MANY${m.marks.n}`
    yield* cell(m.server, m.root, printed(mark, `Promise.all(${quote(specs)}.map((spec) => tools.subagent(spec))).then((handles) => handles.length)`), mark, 180_000)
  })

/** Waits (up to 60 s) until session `id` is idle: its turn ended, so no next start resumes it as running. */
const idleOf = (m: Machine, id: string) =>
  until(m.server.get(`/api/session/${id}`), (text) => Number(/"idle":(\d+)/.exec(text)?.slice(1).join("")) >= Number(/"busy":(\d+)/.exec(text)?.slice(1).join("")), 60_000)

/** The store's files made read only (`0o444`) or writable again, as a fault of the store comes and goes. */
const storeMode = (m: Machine, to: number) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => {
    const store = ledgerStoreIn(m.server.ledgerDir)
    return Effect.forEach([store, `${store}-shm`, `${store}-wal`], (file) => Effect.ignore(fs.chmod(file, to)), { discard: true })
  })
/** How many of the root's status lines are the ledger's and name `part`. */
const saidLedger = (text: string, part: string) => text.split("\n").filter((line) => line.startsWith("ledger unavailable: ") && line.includes(part)).length
const ledgerLines = (text: string) => text.split("\n").filter((line) => line.startsWith("ledger unavailable: ")).join(" / ") || "(no ledger line)"

/**
 * A journal that cannot be written, as the status a session reads tells it, over the real binary on the scratch store,
 * the store refusing writes (read only): in both shapes (a directory at its path; its file absent in a read-only
 * folder) a child's start keeps its write in memory only, and the root's status names the journal and why, once,
 * whatever the store's own cause.
 */
export const ledgerJournalUnwritable: Scenario = {
  name: "ledger-journal-unwritable",
  covers: ["mods/orchestrate/process/ledger-store.ts", "mods/orchestrate/process/ledger-journal.ts", "mods/orchestrate/ledger-notice.ts", "cmd/orchestrate/server.ts", "scenarios/kept/verify-machine.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const m = yield* machineOf()
    const knobs = yield* m.server.knobs
    const checks: Array<readonly [boolean, string]> = []
    const unwritable = [
      { kind: "a directory at its path", journal: `${m.server.ledgerDir}/journal-dir`, make: fs.makeDirectory(`${m.server.ledgerDir}/journal-dir`, { recursive: true }) },
      { kind: "a read-only folder, the file absent", journal: `${m.server.ledgerDir}/journal-ro/ledger-journal.jsonl`, make: fs.makeDirectory(`${m.server.ledgerDir}/journal-ro`, { recursive: true }).pipe(Effect.andThen(fs.chmod(`${m.server.ledgerDir}/journal-ro`, 0o555))) },
    ]
    const cases = Effect.gen(function* () {
      for (const [n, each] of unwritable.entries()) {
        yield* Effect.orDie(each.make)
        yield* m.server.restart({ ...knobs, ledgerJournal: each.journal })
        yield* storeMode(m, 0o444)
        const tag = `journal-${n}`
        const child = yield* startHeld(m, "implementor", "sim/sim-model", { run: REPOSITORY_RUN, unit: `journal${n}`, round: 1 }, `journal${n}`, releaseFile(m, tag), `implementor journal${n} r1: ready`)
        const first = yield* orch(m, { action: "status" })
        const second = yield* orch(m, { action: "status" })
        const clause = `; its journal ${each.journal} cannot be written: `
        checks.push([
          saidLedger(first, clause) === 1 && saidLedger(second, clause) === 0,
          `journal unwritable (${each.kind}): the root's status names it once (first status: ${saidLedger(first, clause)} line(s), the next: ${saidLedger(second, clause)}): ${ledgerLines(first)}`,
        ])
        yield* release(m, tag)
        yield* idleOf(m, child)
        yield* storeMode(m, 0o644)
      }
    })
    yield* cases.pipe(Effect.ensuring(Effect.ignore(storeMode(m, 0o644).pipe(Effect.andThen(m.server.restart(knobs))))))
    return outcomeOf(checks, m.timings.map((line) => `timing ${line}`))
  }),
}

/**
 * A start that reads back a journal past the cap (`seeds` kept writes), as the root's status and the server's log tell
 * it, the store refusing writes until the status is read: one line at the first drop, the status's cap clause once
 * while drops happen, and once the store takes writes again one count line naming exactly the writes dropped.
 */
const ledgerJournalCap = (seeds: number): Scenario => ({
  name: `ledger-journal-cap-${seeds}`,
  covers: ["mods/orchestrate/process/ledger-store.ts", "mods/orchestrate/process/ledger-journal.ts", "mods/orchestrate/ledger-notice.ts", "cmd/orchestrate/server.ts", "scenarios/kept/verify-machine.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const m = yield* machineOf()
    const knobs = yield* m.server.knobs
    const checks: Array<readonly [boolean, string]> = []
    const logLines = (pattern: RegExp) => Effect.map(m.server.logs, (text) => text.split("\n").filter((line) => pattern.test(line)))
    const cap = Effect.gen(function* () {
      const journal = `${m.server.ledgerDir}/journal-${seeds}.jsonl`
      const lines = Array.from({ length: seeds }, (_, n) => keptLine(`session:ses_seed${seeds}_${n}:1:seed`, `ses_seed${seeds}_${n}`, m.server.project))
      yield* Effect.orDie(fs.writeFileString(journal, `${lines.join("\n")}\n`))
      const firstBefore = (yield* logLines(/past the journal's cap of 10000: the oldest are dropped/)).length
      const countBefore = (yield* logLines(/kept ledger writes were dropped, the oldest past/)).length
      yield* storeMode(m, 0o444)
      // A ledger that failed is tried again at the next call (`ledgerRetryMs`), not after the shipped 30 s: the count line
      // comes once the store takes writes again, at the next write, not a retry period later.
      yield* m.server.restart({ ...knobs, ledgerJournal: journal, ledgerRetryMs: 1 })
      // Many writes at once past the cap: each write dropped (and counted) once, however they interleave.
      yield* startManyHeld(m, 12, releaseFile(m, `many-${seeds}`))
      const first = yield* orch(m, { action: "status" })
      const second = yield* orch(m, { action: "status" })
      const clause = "; the oldest kept writes are dropped past the journal's cap of 10000"
      // The writes this start kept past the seeds: each one more over the cap.
      const text = yield* fs.readFileString(journal).pipe(Effect.orElseSucceed(() => ""))
      const extra = new Set([...text.matchAll(/"k":"kept","id":"([^"]+)"/g)].flatMap((match) => match.slice(1)).filter((id) => !id.includes(`ses_seed${seeds}_`))).size
      yield* storeMode(m, 0o644)
      // Wait for the fault episode's count line and inspect its drop count before releasing the 12 held workers: once
      // the first write lands (pending drops from 10 000 to 9 999), releasing 12 workers at once bursts >1 completion
      // write onto the 9 999-deep backlog and legitimately starts a second cap-drop episode while episode 1 is checked.
      const counted = yield* until(logLines(/kept ledger writes were dropped, the oldest past/), (found) => found.length > countBefore, 120_000)
      const firsts = (yield* logLines(/past the journal's cap of 10000: the oldest are dropped/)).length - firstBefore
      const total = counted.value.slice(countBefore).map((line) => Number(/(\d+) kept ledger writes were dropped/.exec(line)?.slice(1).join("")))
      // The writes dropped: the distinct ids the journal marks dropped (it is not written again whole below 20 000 lines).
      const marked = yield* fs.readFileString(journal).pipe(Effect.orElseSucceed(() => ""))
      const expected = new Set([...marked.matchAll(/"k":"landed","id":"([^"]+)","dropped":true/g)].flatMap((match) => match.slice(1))).size
      yield* release(m, `many-${seeds}`)
      checks.push([
        firsts === 1 && total.length === 1 && total[0] === expected && expected >= seeds + extra - 10_000,
        `a start reading ${seeds} kept writes (${extra} kept after): one first-drop line (${firsts}) and one count of exactly the ${expected} writes the journal marks dropped (at least ${seeds + extra - 10_000}): [${total.join(", ")}]`,
      ])
      checks.push([
        saidLedger(first, clause) === 1 && saidLedger(second, clause) === 0,
        `past the cap (${seeds}): the root's status gives the cap clause once (first: ${saidLedger(first, clause)}, next: ${saidLedger(second, clause)}): ${ledgerLines(first)}`,
      ])
    })
    yield* cap.pipe(Effect.ensuring(Effect.ignore(storeMode(m, 0o644).pipe(Effect.andThen(m.server.restart(knobs))))))
    return outcomeOf(checks, m.timings.map((line) => `timing ${line}`))
  }),
})

/** A start reading 11 005 kept writes (1 005 and more over), and one reading 12 000 (2 000 and more). */
export const ledgerJournalCap11005 = ledgerJournalCap(11_005)
export const ledgerJournalCap12000 = ledgerJournalCap(12_000)

/**
 * Retention while the ledger cannot be read, over the real binary on the scratch store with retention on (a pass every
 * 2 s): a tree whose root started an orchestrate step and a plain tree, both quiet for 40 days. With the binary
 * missing, too old (`ORCHESTRATE_OLD_BIN`) or the store unreadable, which sessions started a step is not known, so
 * nothing is removed and each pass counts both trees as `ledger-unread` (the dry run too). Once the store reads
 * again, the next index entry vouches as a healthy ledger's does: the plain tree goes, the step tree stays.
 */
export const ledgerRetention: Scenario = {
  name: "ledger-retention",
  covers: ["mods/orchestrate/ledger/step-log.ts", "mods/orchestrate/retention-index.ts", "cmd/orchestrate/server.ts", "mods/memory/", "scenarios/kept/verify-machine.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const m = yield* machineOf()
    const knobs = yield* m.server.knobs
    const checks: Array<readonly [boolean, string]> = []
    const phases = Effect.gen(function* () {
      // The step tree: a root that started an implementor's step, the child gone idle; the plain tree: a root alone.
      const stepRoot = yield* session(m.server)
      const child = yield* startHeld({ ...m, root: stepRoot }, "implementor", "sim/sim-model", { run: REPOSITORY_RUN, unit: "kept", round: 1 }, "kept", releaseFile(m, "kept"), "implementor kept r1: ready")
      yield* release(m, "kept")
      yield* idleOf(m, child)
      yield* idleOf(m, stepRoot)
      const plain = yield* session(m.server)
      yield* prompt(m.server, plain, "verify: say PLAIN_SAID")
      // The prompt holds the word once; the reply makes it twice.
      yield* until(context(m.server, plain), (text) => text.split("PLAIN_SAID").length > 2, 60_000)
      const store = yield* storeOf(m.server.home)
      const old = (yield* Clock.currentTimeMillis) - 40 * DAY_MS
      // Retention on with timers held off: after each start the scenario writes the
      // start's own index entry (`publishIndex`), then fires the pass (`firePass`), so the pass reads the entry this start
      // wrote, never the one the last run left, with no quiet spell to wait out.
      // A ledger that failed is tried again at the next call (`ledgerRetryMs`), not after the shipped 30 s: the store's
      // return is then proven by the next index write, fired.
      const on = { ...knobs, retention: true, ...TRIGGERED, ledgerRetryMs: 1 }
      const present = () => Effect.all([exists(m.server, stepRoot), exists(m.server, child), exists(m.server, plain)])
      const fs = yield* FileSystem.FileSystem
      const ledgerStore = ledgerStoreIn(m.server.ledgerDir)
      const unreadable = Effect.forEach([ledgerStore, `${ledgerStore}-shm`, `${ledgerStore}-wal`], (file) => Effect.ignore(fs.chmod(file, 0o000)), { discard: true })
      // The trees are made 40 days quiet while the first fault's server is stopped.
      const faults = [
        { kind: "the binary missing", knobs: { ...on, ledger: "missing" as const }, before: Effect.asVoid(age(store, [stepRoot, child, plain], old)) },
        { kind: "the binary too old", knobs: { ...on, ledger: "old" as const }, before: Effect.void },
        { kind: "the store unreadable", knobs: on, before: unreadable },
      ]
      for (const fault of faults) {
        yield* m.server.restart(fault.knobs, fault.before)
        yield* publishIndex(m.server)
        const line = yield* firePass(m.server)
        const rows = linesOf(line)
        const counted = { held: rows.some((row) => (row[5] ?? 0) >= 2) }
        const kept = yield* present()
        checks.push([
          counted.held && kept.every(Boolean) && rows.every((row) => (row[0] ?? 0) === 0),
          `${fault.kind}: nothing removed and a pass counts both trees ledger-unread (step root, child, plain present: ${kept.join(", ")}; passes [removed, ledger-unread]: ${rows.map((row) => `${row[0]}/${row[5]}`).join(" ")})`,
        ])
      }
      // The dry run says it too, while the store does not read.
      const asker = yield* session(m.server)
      const dry = Option.getOrElse(yield* cell(m.server, asker, printed("DRY", "tools.sessions_retention({}).then((r) => JSON.stringify(r))"), "DRY"), () => "none")
      checks.push([/ledger-unread [2-9]/.test(dry), `the dry run counts the trees ledger-unread: ${(/ledger-unread [^.]*/.exec(dry) ?? ["(none)"])[0].slice(0, 160)}`])
      // The store reads again, no restart: the plain tree goes and the step tree stays.
      yield* storeMode(m, 0o644)
      // The entry written again now that the store reads (orchestrate's trigger, in place of REREAD_EVERY), then a pass.
      const reread = yield* publishIndex(m.server)
      const pass = yield* firePass(m.server)
      const gone = { held: reread && !(yield* exists(m.server, plain)) }
      const stayed = yield* Effect.all([exists(m.server, stepRoot), exists(m.server, child)])
      checks.push([
        gone.held && stayed.every(Boolean),
        `the store reads again: the plain tree goes (${gone.held}; the index read the ledger: ${reread}; the pass: ${pass}) and the step tree stays (root, child: ${stayed.join(", ")})`,
      ])
    })
    yield* phases.pipe(Effect.ensuring(Effect.ignore(storeMode(m, 0o644).pipe(Effect.andThen(m.server.restart(knobs))))))
    return outcomeOf(checks, m.timings.map((line) => `timing ${line}`))
  }),
}

/** A root that started an implementor's step of unit `tag`, the child told to say it is ready and end: root and child, both idle. */
const stepTree = (m: Machine, tag: string) =>
  Effect.gen(function* () {
    const root = yield* session(m.server)
    const spec = { agent: "implementor", model: "sim/sim-model", step: { run: "repository", unit: tag, round: 1 }, description: tag, prompt: `verify: say implementor ${tag} r1: ready`, background: true }
    m.marks.n += 1
    const mark = `STEP${m.marks.n}`
    const child = Option.getOrElse(yield* cell(m.server, root, printed(mark, `tools.subagent(${quote(spec)}).then((h) => h.sessionID)`), mark, 120_000), () => "")
    const started = yield* Clock.currentTimeMillis
    yield* idleOf(m, child)
    yield* idleOf(m, root)
    return { root, child, started }
  })

/** How many pass lines the server has logged. */
const passCount = (m: Machine) => Effect.map(m.server.logs, (logs) => linesOf(logs).length)
/** Waits (up to 60 s) until `n` more pass lines than `before` are logged: the passes after a start. */
const passesAfter = (m: Machine, before: number, n: number) => until(passCount(m), (count) => count >= before + n, 60_000)
/**
 * A start with retention on: a pass every 50 ms, no quiet after the start, so readiness alone guards. The passes run on
 * the shipped timer from the start, as at 300 ms, six times as often: the rounds wait on their pass lines, not a period.
 */
const retentionOn = (knobs: Knobs): Knobs => ({ ...knobs, retention: true, retentionEveryMs: 50, retentionStartQuietMs: 0 })

/**
 * F6: a step started, the server killed (SIGKILL) right after the start returned, so no index entry was written after
 * it; the tree aged 40 days; a cold start that never opens the project (its entry the one before the step) runs ten
 * passes. Twenty times: the step tree stays every time, as the ledger names its root when the pass asks.
 */
export const retentionStepKill: Scenario = {
  name: "retention-step-kill",
  covers: ["mods/orchestrate/retention-index.ts", "mods/orchestrate/process/ledger-store.ts", "cmd/orchestrate/server.ts", "mods/memory/", "scenarios/kept/verify-machine.ts"],
  always: false,
  server: true,
  limitMinutes: 16,
  run: Effect.gen(function* () {
    const m = yield* machineOf()
    const knobs = yield* m.server.knobs
    const store = yield* storeOf(m.server.home)
    const kept: Array<boolean> = []
    const timings: Array<number> = []
    const rounds = Effect.gen(function* () {
      for (const n of Arr.range(1, 20)) {
        const tree = yield* stepTree(m, `kill${n}`)
        yield* m.server.kill("KILL")
        timings.push((yield* Clock.currentTimeMillis) - tree.started)
        const before = yield* passCount(m)
        const old = (yield* Clock.currentTimeMillis) - 40 * DAY_MS
        yield* m.server.restart({ ...retentionOn(knobs), cold: true }, Effect.asVoid(age(store, [tree.root, tree.child], old)))
        yield* passesAfter(m, before, 10)
        const there = yield* Effect.all([exists(m.server, tree.root), exists(m.server, tree.child)])
        kept.push(there.every(Boolean))
        // The project open again, retention off, for the next step.
        yield* m.server.restart({ ...knobs, retention: false })
      }
    })
    yield* rounds.pipe(Effect.ensuring(Effect.ignore(m.server.restart(knobs))))
    return outcomeOf([
      [
        kept.length === 20 && kept.every(Boolean),
        `a step tree killed right after its start, aged and passed over ten times by a cold start, stayed in ${kept.filter(Boolean).length} of ${kept.length} rounds (from the step's start to the kill: ${Math.min(...timings)}–${Math.max(...timings)} ms)`,
      ],
    ])
  }),
}

/**
 * F7: a cold start with the ledger broken (`fault`) after a healthy run's entry: an old step tree and an old plain tree stay
 * through its passes, ten times, for no entry of an earlier run vouches for them while this run's ledger does not read.
 */
const retentionFault = (kind: "missing" | "old" | "unreadable"): Scenario => ({
  name: `retention-fault-${kind}`,
  covers: ["mods/orchestrate/retention-index.ts", "mods/orchestrate/process/ledger-store.ts", "cmd/orchestrate/server.ts", "mods/memory/", "scenarios/kept/verify-machine.ts"],
  always: false,
  server: true,
  limitMinutes: 12,
  run: Effect.gen(function* () {
    const m = yield* machineOf()
    const knobs = yield* m.server.knobs
    const fs = yield* FileSystem.FileSystem
    const store = yield* storeOf(m.server.home)
    const ledgerStore = ledgerStoreIn(m.server.ledgerDir)
    const storeTo = (mode: number) => Effect.forEach([ledgerStore, `${ledgerStore}-shm`, `${ledgerStore}-wal`], (file) => Effect.ignore(fs.chmod(file, mode)), { discard: true })
    // A cold start: the project never opened, so no copy of this run rewrites its entry; the healthy run's is all a
    // pass finds of it, and only this run's own ledger read can say whether the ledger reads.
    const cold = { ...retentionOn(knobs), cold: true }
    const faulty: Knobs = Match.value(kind).pipe(
      Match.when("missing", () => ({ ...cold, ledger: "missing" as const })),
      Match.when("old", () => ({ ...cold, ledger: "old" as const })),
      Match.orElse(() => cold),
    )
    const broken = Bool.match(kind === "unreadable", { onTrue: () => storeTo(0o000), onFalse: () => Effect.void })
    const rounds: Array<string> = []
    const run = Effect.gen(function* () {
      const tree = yield* stepTree(m, `fault${kind}`)
      const plain = yield* session(m.server)
      yield* prompt(m.server, plain, "verify: say PLAIN_SAID")
      yield* until(context(m.server, plain), (text) => text.includes("PLAIN_SAID"), 60_000)
      const old = (yield* Clock.currentTimeMillis) - 40 * DAY_MS
      yield* m.server.restart({ ...knobs, retention: false }, Effect.asVoid(age(store, [tree.root, tree.child, plain], old)))
      for (const n of Arr.range(1, 10)) {
        // A healthy run first, retention off: its entry vouches for the plain tree (the dry run would remove it).
        const asker = yield* session(m.server)
        // Each ask its own mark: a mark asked again would read its first answer back.
        const dry = Effect.suspend(() => {
          m.marks.n += 1
          const mark = `DRY${m.marks.n}`
          return cell(m.server, asker, printed(mark, "tools.sessions_retention({}).then((r) => JSON.stringify(r))"), mark)
        })
        const healthy = yield* until(
          Effect.map(dry, (said) => Option.getOrElse(said, () => "")),
          (said) => said.includes("Would remove now: 1 trees"),
          60_000,
        )
        const before = yield* passCount(m)
        yield* m.server.restart(faulty, broken)
        yield* passesAfter(m, before, 5)
        const there = yield* Effect.all([exists(m.server, tree.root), exists(m.server, tree.child), exists(m.server, plain)])
        const rows = linesOf(yield* m.server.logs).slice(before)
        rounds.push(`${n}: healthy entry ${healthy.held}, present ${there.join("/")}, removed ${rows.map((row) => row[0]).join(",")}`)
        yield* storeTo(0o644)
        yield* m.server.restart({ ...knobs, retention: false })
        // A tree gone ends the rounds: no later healthy entry can vouch for a tree that is not there.
        if (!there.every(Boolean)) return
      }
    })
    yield* run.pipe(Effect.ensuring(Effect.ignore(storeTo(0o644).pipe(Effect.andThen(m.server.restart(knobs))))))
    return outcomeOf([
      [
        rounds.length === 10 && rounds.every((round) => round.includes("present true/true/true") && round.includes("healthy entry true")),
        `ten starts with the ledger ${kind} after a healthy run's entry: nothing removed before the ledger reads (${rounds.join("; ")})`,
      ],
    ])
  }),
})
export const retentionFaultMissing = retentionFault("missing")
export const retentionFaultOld = retentionFault("old")
export const retentionFaultUnreadable = retentionFault("unreadable")

/**
 * A checkout with no origin remote is in no ledger project: a step started there is not recorded, so retention keeps
 * every tree of it, counted no-project: the step tree and a plain one, both 40 days old, stay through ten passes.
 */
export const retentionNoOrigin: Scenario = {
  name: "retention-no-origin",
  covers: ["mods/orchestrate/retention-index.ts", "cmd/orchestrate/server.ts", "mods/memory/", "scenarios/kept/verify-machine.ts"],
  always: false,
  server: true,
  limitMinutes: 6,
  run: Effect.gen(function* () {
    const m = yield* machineOf()
    const knobs = yield* m.server.knobs
    const store = yield* storeOf(m.server.home)
    const loose = `${m.server.project}-loose`
    // Its own checkout, the project's model config beside it, with no remote: in no ledger project.
    yield* Effect.orDie(Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.andThen(fs.makeDirectory(loose, { recursive: true }), fs.copyFile(`${m.server.project}/opencode.json`, `${loose}/opencode.json`))))
    yield* m.git(loose, ["init", "-q"])
    const rootIn = Effect.map(m.server.post("/api/session", { agent: "orchestrator", model: SIM, location: { directory: loose } }), (text) => Option.getOrElse(Option.map(Option.fromNullishOr(/"id":"(ses_[^"]+)"/.exec(text)), (match) => match[1] ?? ""), () => ""))
    const root = yield* rootIn
    const spec = { agent: "implementor", model: "sim/sim-model", step: { run: "repository", unit: "loose", round: 1 }, description: "loose", prompt: "verify: say implementor loose r1: ready", background: true }
    const child = Option.getOrElse(yield* cell(m.server, root, printed("LOOSE", `tools.subagent(${quote(spec)}).then((h) => h.sessionID)`), "LOOSE", 120_000), () => "")
    yield* idleOf(m, child)
    yield* idleOf(m, root)
    const plain = yield* rootIn
    const old = (yield* Clock.currentTimeMillis) - 40 * DAY_MS
    const before = yield* passCount(m)
    const checks = Effect.gen(function* () {
      yield* m.server.restart(retentionOn(knobs), Effect.asVoid(age(store, [root, child, plain], old)))
      yield* passesAfter(m, before, 10)
      const there = yield* Effect.all([exists(m.server, root), exists(m.server, child), exists(m.server, plain)])
      const rows = linesOf(yield* m.server.logs).slice(before)
      return [
        [child.startsWith("ses_") && there.every(Boolean), `in a checkout with no origin, the step tree and a plain tree stayed through ten passes (root ${root}, child ${child}, plain ${plain}: ${there.join(", ")})`] as const,
        [rows.some((row) => (row[6] ?? 0) >= 2), `the pass lines count them no-project (${rows.map((row) => row[6]).join(",")})`] as const,
      ]
    })
    const found = yield* checks.pipe(Effect.ensuring(Effect.ignore(m.server.restart(knobs))))
    return outcomeOf(found)
  }),
}

/** F8: with the ledger missing, five status calls of one root say lost work could not be read once. */
export const ledgerLostOnce: Scenario = {
  name: "ledger-lost-once",
  covers: ["mods/orchestrate/ledger-notice.ts", "cmd/orchestrate/server.ts", "scenarios/kept/verify-machine.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const m = yield* machineOf()
    const knobs = yield* m.server.knobs
    const said = Effect.gen(function* () {
      yield* m.server.restart({ ...knobs, ledger: "missing" })
      const lines: Array<number> = []
      for (const _ of Arr.range(1, 5)) lines.push((yield* orch(m, { action: "status" })).split("\n").filter((line) => line.startsWith("Lost work: not read")).length)
      return lines
    })
    const lines = yield* said.pipe(Effect.ensuring(Effect.ignore(m.server.restart(knobs))))
    return outcomeOf([[lines.join(",") === "1,0,0,0,0", `five status calls of one root with the ledger missing say "Lost work: not read" once ([${lines.join(",")}])`]])
  }),
}


// ── verify-1203p attacks on retention-ledger-protection (8d2b53ef) ──

/**
 * (a) Twenty times: a step starts (its start's call returns), the server is SIGKILLed 50–300 ms after the cell printed
 * the step's id (before the child or root went idle), the tree is aged 40 days while it is down, and a cold start with
 * the ledger binary MISSING and retention on runs ten passes: the step's root and child are never removed.
 */
export const retentionKillMissing: Scenario = {
  name: "retention-kill-missing",
  covers: ["mods/orchestrate/retention-index.ts", "mods/orchestrate/process/ledger-store.ts", "cmd/orchestrate/server.ts", "mods/memory/"],
  always: false,
  server: true,
  limitMinutes: 20,
  run: Effect.gen(function* () {
    const m = yield* machineOf()
    const knobs = yield* m.server.knobs
    const store = yield* storeOf(m.server.home)
    const kept: Array<string> = []
    const delays: Array<number> = []
    const rounds = Effect.gen(function* () {
      for (const n of Arr.range(1, 20)) {
        const root = yield* session(m.server)
        const spec = { agent: "implementor", model: "sim/sim-model", step: { run: REPOSITORY_RUN, unit: `km${n}`, round: 1 }, description: `km${n}`, prompt: `verify: say implementor km${n} r1: ready`, background: true }
        m.marks.n += 1
        const mark = `KM${m.marks.n}`
        const child = Option.getOrElse(yield* cell(m.server, root, printed(mark, `tools.subagent(${quote(spec)}).then((h) => h.sessionID)`), mark, 120_000), () => "")
        const seen = yield* Clock.currentTimeMillis
        const wait = yield* Random.nextIntBetween(50, 300)
        yield* until(Clock.currentTimeMillis, (now) => now >= seen + wait, wait + 1_000)
        yield* m.server.kill("KILL")
        delays.push((yield* Clock.currentTimeMillis) - seen)
        const before = yield* passCount(m)
        const old = (yield* Clock.currentTimeMillis) - 40 * DAY_MS
        yield* m.server.restart({ ...retentionOn(knobs), cold: true, ledger: "missing" }, Effect.asVoid(age(store, [root, child], old)))
        const passed = yield* passesAfter(m, before, 10)
        const there = yield* Effect.all([exists(m.server, root), exists(m.server, child)])
        const whole = Match.value(child.startsWith("ses_") && there.every(Boolean)).pipe(Match.when(true, () => "kept"), Match.orElse(() => "LOST"))
        const passes = Match.value(passed.held).pipe(Match.when(true, () => "10 passes"), Match.orElse(() => `passes ${passed.value - before}`))
        kept.push(`${whole}(${passes})`)
        yield* m.server.restart({ ...knobs, retention: false })
      }
    })
    yield* rounds.pipe(Effect.ensuring(Effect.ignore(m.server.restart(knobs))))
    return outcomeOf([
      [kept.length === 20 && kept.every((k) => k.startsWith("kept(10")), `a step tree killed 50–300 ms after its start and passed over ten times with the ledger binary missing stayed every round: ${kept.join(" ")} (cell seen to kill: ${Math.min(...delays)}–${Math.max(...delays)} ms)`],
    ])
  }),
}

/**
 * (b) The journal at its cap (10 000 kept writes seeded) with the store refusing writes, then 12 step starts arriving
 * at once: no step start is dropped (none of their journal ids is marked dropped; each lands once the store takes
 * writes), the drops are only seeds, and the root's status says the oldest kept writes are dropped past the cap.
 */
export const journalCapSteps: Scenario = {
  name: "journal-cap-steps",
  covers: ["mods/orchestrate/process/ledger-store.ts", "mods/orchestrate/process/ledger-journal.ts", "mods/orchestrate/ledger-notice.ts", "cmd/orchestrate/server.ts"],
  always: false,
  server: true,
  limitMinutes: 8,
  run: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const m = yield* machineOf()
    const knobs = yield* m.server.knobs
    const checks: Array<readonly [boolean, string]> = []
    const logLines = (pattern: RegExp) => Effect.map(m.server.logs, (text) => text.split("\n").filter((line) => pattern.test(line)))
    const notesOut: Array<string> = []
    const body = Effect.gen(function* () {
      const seeds = 10_000
      const journal = `${m.server.ledgerDir}/journal-steps.jsonl`
      yield* Effect.orDie(fs.writeFileString(journal, `${Array.from({ length: seeds }, (_, n) => keptLine(`session:ses_cap_${n}:1:seed`, `ses_cap_${n}`, m.server.project)).join("\n")}\n`))
      const countBefore = (yield* logLines(/kept ledger writes were dropped, the oldest past/)).length
      yield* storeMode(m, 0o444)
      yield* m.server.restart({ ...knobs, ledgerJournal: journal })
      yield* startManyHeld(m, 12, releaseFile(m, "capsteps"))
      const first = yield* orch(m, { action: "status" })
      const text = yield* fs.readFileString(journal).pipe(Effect.orElseSucceed(() => ""))
      const keptRows = text.split("\n").filter((line) => line.includes('"k":"kept"'))
      const stepIds = new Set(keptRows.filter((line) => line.includes('"parent"') && line.includes('"unit"')).flatMap((line) => (/"id":"([^"]+)"/.exec(line) ?? []).slice(1)))
      yield* storeMode(m, 0o644)
      yield* release(m, "capsteps")
      const counted = yield* until(logLines(/kept ledger writes were dropped, the oldest past/), (found) => found.length > countBefore, 120_000)
      // The journal drains in order (seeds first): wait until each step start's id is landed or gone, at most 240 s.
      const stepList = [...stepIds]
      const drained = yield* until(fs.readFileString(journal).pipe(Effect.orElseSucceed(() => "")), (text) => stepList.every((id) => !text.includes(id) || text.includes(`"k":"landed","id":"${id}"}`)), 240_000)
      const after = drained.value
      const dropped = new Set([...after.matchAll(/"k":"landed","id":"([^"]+)","dropped":true/g)].flatMap((found) => found.slice(1)))
      const stepDropped = [...stepIds].filter((id) => dropped.has(id))
      const nonSeed = [...dropped].filter((id) => !id.includes("ses_cap_"))
      const landed = new Set([...after.matchAll(/"k":"landed","id":"([^"]+)"(?!,"dropped")/g)].flatMap((found) => found.slice(1)))
      const stepLanded = [...stepIds].filter((id) => landed.has(id) || !after.includes(id)).length
      const total = counted.value.slice(countBefore).map((line) => /(\d+) kept ledger writes were dropped/.exec(line)?.[1] ?? "?")
      checks.push([stepIds.size >= 12, `the 12 step starts were journaled while the store refused writes (${stepIds.size} step-start ids)`])
      checks.push([stepDropped.length === 0 && nonSeed.length === 0, `no step start is dropped past the cap (step ids dropped: ${stepDropped.length}; dropped ids that are not seeds: ${nonSeed.length}; seeds dropped: ${dropped.size})`])
      // Landing is not judged: the journal replays in order (seeds first, about 28 writes a second in verify-1203p's run), so 10 000 seeds take minutes.
      const notes = [`note: step starts landed within 240 s of the store taking writes: ${stepLanded}/${stepIds.size}; journal lines landed: ${(after.match(/"k":"landed"/g) ?? []).length}`]
      notesOut.push(...notes)
      checks.push([counted.held && total.length === 1 && Number(total[0]) === dropped.size, `the log counts the drops once, exactly (${total.join(",")} vs ${dropped.size} marked)`])
      checks.push([saidLedger(first, "dropped past the journal's cap") === 1, `the root's status says what was dropped: ${ledgerLines(first).slice(0, 300)}`])
    })
    yield* body.pipe(Effect.ensuring(Effect.ignore(storeMode(m, 0o644).pipe(Effect.andThen(m.server.restart(knobs))))))
    return outcomeOf(checks, notesOut)
  }),
}

/**
 * Retention OFF, through the `retention: false` option: an old (40 days) plain tree and an old step tree stay through
 * 60 s of a server started with `retention: false`, and no retention pass line is logged.
 */
export const retentionOffNothing: Scenario = {
  name: "retention-off-nothing",
  covers: ["mods/memory/", "cmd/memory/"],
  always: false,
  server: true,
  limitMinutes: 6,
  run: Effect.gen(function* () {
    const m = yield* machineOf()
    const knobs = yield* m.server.knobs
    const store = yield* storeOf(m.server.home)
    const tree = yield* stepTree(m, "retoff")
    const plainTree = yield* session(m.server)
    yield* prompt(m.server, plainTree, "verify: say PLAIN_OFF_SAID")
    yield* until(context(m.server, plainTree), (text) => text.includes("PLAIN_OFF_SAID"), 60_000)
    const before = yield* passCount(m)
    const old = (yield* Clock.currentTimeMillis) - 40 * DAY_MS
    yield* m.server.restart({ ...knobs, retention: false, cold: true }, Effect.asVoid(age(store, [tree.root, tree.child, plainTree], old)))
    const restarted = yield* Clock.currentTimeMillis
    yield* until(Clock.currentTimeMillis, (now) => now >= restarted + 60_000, 61_000)
    const there = yield* Effect.all([exists(m.server, tree.root), exists(m.server, tree.child), exists(m.server, plainTree)])
    const passes = (yield* passCount(m)) - before
    yield* m.server.restart(knobs)
    return outcomeOf([[there.every(Boolean) && passes === 0, `retention off: after 60 s the old trees stay (step root, child, plain: ${there.join(", ")}) and no pass ran (${passes} pass lines)`]])
  }),
}
