// The `orchestrate` tool's runs on the simulated host (sim/world.ts): the real orchestrate plugin (sim/plugins.ts
// `orchestrate`), the real work plugin (cmd/work/server.ts `make`) on the work mod's memory layers and the real status
// plugin (sim/plugins.ts `status`, in the units' location), one copy of the others per location, over one memory world of warm sources, Rifts and
// units on the host's ledger. The units' moves are the world's memory ledger: the orchestrate plugin writes a unit's moves
// there, and the status script prints them as its table (`logs`, the ledger's units read as status.ts read the old logs).
// The runs' documents (requests, findings, batches) are the world's memory RunDocs store. Each root turn is one `probe:` call; a
// subagent's task that ends `handback: <line>` answers that line. orch-tools.sim.test.ts and orch-tools-model.sim.test.ts drive it.
import { Array as Arr, Effect, Layer, Match, Option, Order, Schema } from "effect"
import type { Asked } from "@dotfiles/opencode-orchestrate/memory/fleet"
import type * as MemoryMainLine from "@dotfiles/opencode-orchestrate/memory/main-line"
import * as MemoryLedgerStore from "@dotfiles/opencode-orchestrate/memory/ledger-store"
import { encodeHandBack } from "@dotfiles/opencode-orchestrate/hand-back"
import * as RunDocsTest from "@dotfiles/opencode-orchestrate/memory/run-docs"
import { batchFindingsName, requestName, roundOf } from "@dotfiles/opencode-orchestrate/run-docs"
import { type UnitRow, unitOpen } from "@dotfiles/opencode-orchestrate/ledger-store"
import { LedgerStore, RunDocs } from "@dotfiles/opencode-orchestrate/service"
import * as UnitMoves from "@dotfiles/opencode-orchestrate/unit-moves"
import { REPOSITORY_RUN } from "@dotfiles/opencode-orchestrate/record"
import * as WorkGitTest from "@dotfiles/opencode-orchestrate/memory/work-git"
import * as MemoryDebts from "@dotfiles/opencode-work/memory/debts"
import * as MemoryLanding from "@dotfiles/opencode-work/memory/landing"
import * as MemoryNotices from "@dotfiles/opencode-work/memory/notices"
import * as MemoryRifts from "@dotfiles/opencode-work/memory/rifts"
import * as MemoryWorkbox from "@dotfiles/opencode-work/memory/workbox"
import { SessionDirectories, SessionUnreadable } from "@dotfiles/opencode-work/service"
import type { Workspace } from "@dotfiles/opencode-work/workspace"
import * as Plugins from "../../sim/plugins.ts"
import * as World from "../../sim/world.ts"
import * as MemoryRunLedger from "@dotfiles/opencode-status/memory/ledger-calls"
import { SIM_OPUS } from "./models.fixture.ts"
import { make as makeWork } from "../work/server.ts"
import type { RecordLayer } from "./server.ts"
import { orchestrateOn } from "./held-ledger.ts"

/** The warm source the run's roots work in. */
export const WORK = "/scratch/work"
/** A second warm source, of sessions that run no units. */
export const PLAIN = "/scratch/plain"
/** The plugin's fixed clock: a Wednesday afternoon. */
export const PIN = "2026-11-04T15:00:00Z"
/** A task whose last line is `handback: <line>` answers with that line first. */
export const HAND_BACK = "handback:"
/** A root turn that makes one given call: `probe:` and `{ name, input }` as JSON. */
export const PROBE = "probe:"
/** The commit origin's default branch names as the push left it: the memory landing's head of its last push. */
export const ORIGIN = "origin/HEAD"
/** The run a lane opens its unit in when the call names none: the repository's (unit-moves.ts `laneRun`). */
export const RUN = REPOSITORY_RUN

const ProbeCall = Schema.fromJsonString(Schema.Struct({ name: Schema.String, input: Schema.Record(Schema.String, Schema.Json) }))
const decodeProbe = Schema.decodeUnknownOption(ProbeCall)
export const encodeProbe = Schema.encodeSync(ProbeCall)

/** A call's input, as a probe sends it. */
export type Input = { readonly [key: string]: Schema.Json }

/** A unit's log as the world keeps it: the state its last move went to, and that move's round. */
export interface UnitLog {
  readonly state: string
  readonly round: number
}

/** A message's text as the model reads it. */
export const said = (message: World.Message): string => {
  switch (message.type) {
    case "user":
    case "synthetic":
    case "assistant":
      return message.text
    case "tool":
      return message.output
    case "compaction":
      return message.summary
    case "error":
      return message.message
    case "model-switched":
      return ""
  }
}

/** The fleet's checkouts the plugin is loaded with, and the fork's checked-out commit. */
export const FLEET = { dotfiles: "/scratch/dotfiles", fork: "/scratch/fork" }
/** FNV-1a of `text` from `seed`, as 8 hex. */
const fnv = (text: string, seed: number): string =>
  Arr.reduce(Array.from(text), seed >>> 0, (hash, char) => Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0)
    .toString(16)
    .padStart(8, "0")

/** A commit name for `what`: 40 hex, five FNV-1a hashes of it from different seeds, distinct in its first 7 for the world's names. */
export const shaFor = (what: string): string => [0x811c9dc5, 0x050c5d1f, 0x2166136a, 0x6b43a9b5, 0x1b873593].map((seed) => fnv(what, seed)).join("")

export const FORK_HEAD = shaFor("fork")

/** The head a unit's round-N request names, as its implementor's Rift had it. */
export const requestHeadFor = (unit: string, round: number): string => shaFor(`request ${unit} r${round}`)

/**
 * The default branch of the run's warm source, as its lands made it (memory/main-line.ts): a root commit, then one
 * merge per branch each pushed land merged, oldest first. A merge takes in the head of its unit's newest request, as
 * the run's documents hold it when the land ran; the landing's push answers the push's last merge. A unit in `fastForward`
 * lands as a land fast-forwards: its branch's commits go onto the line, its request head last, and no merge. A merge
 * takes in the lane's head (`laneHeadOf`), as git's does the branch it merges.
 */
/** The head a test leaves a Rift at (MemoryRifts.clean's), which this world reads as the lane's own (`laneHeadOf`). */
const CLEAN_HEAD = MemoryRifts.clean("/lane", void 0).head

/** The newest request head of `unit` in the run's documents, when it has one. */
const requestHeadOf = (docs: RunDocsTest.Store, unit: string): Option.Option<string> => {
  const rounds = [...docs.docs.keys()].flatMap((key) => {
    const [, docUnit = "", name = ""] = key.split("\u0000")
    if (docUnit !== unit) return []
    return Option.toArray(roundOf(name, "request"))
  })
  return Option.map(Arr.last(rounds.toSorted((a, b) => a - b)), (round) => requestHeadFor(unit, round))
}

/**
 * A lane's head as git would hold it: its newest request's head once one is written, else its own first commit, made
 * as the lane was (so a lane is never at the default branch's tip, and only a land puts its head on main).
 */
export const laneHeadOf = (docs: RunDocsTest.Store, unit: string): string => Option.getOrElse(requestHeadOf(docs, unit), () => shaFor(`lane ${unit}`))

const mainLineOf = (landing: MemoryLanding.World, docs: RunDocsTest.Store, earlier: number, fastForward: ReadonlyArray<string>) => {
  const line: Array<MemoryMainLine.Entry> = [{ sha: shaFor("root"), subject: "root", merged: [] }]
  // The merges main held before the run: no unit of the run is in them.
  for (let n = 1; n <= earlier; n += 1) line.push({ sha: shaFor(`earlier ${n}`), subject: `Merge branch 'feat/earlier-${n}'`, merged: [shaFor(`earlier tip ${n}`)] })
  const pushes: Array<string> = []
  const unitOf = (branch: string) => branch.split("/").at(-1) ?? branch
  /** What a land of `branch` puts on the line: its own commits (fast-forward), else a merge. */
  const entriesOf = (branch: string, at: number): ReadonlyArray<MemoryMainLine.Entry> => {
    const heads = headOf(branch)
    if (fastForward.includes(unitOf(branch)) && heads.length > 0)
      return [{ sha: shaFor(`commit ${at} ${branch}`), subject: `feat: ${branch}`, merged: [] }, ...heads.map((sha) => ({ sha, subject: `test: ${branch}`, merged: [] }))]
    // A merge takes in the lane's head, as git's does the branch it merges.
    return [{ sha: shaFor(`merge ${at} ${branch}`), subject: `Merge branch '${branch}'`, merged: [laneHeadOf(docs, unitOf(branch))] }]
  }
  const read = { steps: 0, pending: Arr.empty<string>() }
  /** The newest request head of the unit a branch is named for (its last segment). */
  const headOf = (branch: string): ReadonlyArray<string> => Option.toArray(requestHeadOf(docs, branch.split("/").at(-1) ?? branch))
  /** The merges of the last `start`, put after the line: what a push of them makes main. */
  const ahead = (): ReadonlyArray<MemoryMainLine.Entry> => {
    const entries: Array<MemoryMainLine.Entry> = []
    for (const branch of read.pending) entries.push(...entriesOf(branch, line.length + entries.length))
    return entries
  }
  const sync = () => {
    for (const step of landing.steps.slice(read.steps)) {
      if (step.startsWith("start ")) read.pending = []
      if (step.startsWith("merge ")) read.pending.push(step.slice("merge ".length))
      if (step.startsWith("push ") && read.pending.length > 0) {
        line.push(...ahead())
        pushes.push(line.at(-1)?.sha ?? "")
        read.pending = []
      }
    }
    read.steps = landing.steps.length
    return line
  }
  /** The head of the integration workspace: the commit its merges end at, which the push then puts on main. */
  const candidate = (): Option.Option<string> => {
    sync()
    return Option.map(Arr.last(ahead()), (entry) => entry.sha)
  }
  return { line: sync, candidate, pushed: (push: number) => Option.getOrElse(Arr.get(pushes, push - 1), () => shaFor(`push ${push}`)) }
}

/**
 * The Rifts as the work plugin reads them, each lane at its head as git would hold it (`laneHeadOf`, by the lane's
 * name, its unit), unless a test placed it elsewhere: the map the memory world keeps, its reads re-headed.
 */
const headed = (lanes: Map<string, Workspace>, docs: RunDocsTest.Store): Map<string, Workspace> => {
  // A lane's head is its implementor's work (`laneHeadOf`): what a land merges of it and names as the head it landed.
  const read = (path: string, workspace: Workspace): Workspace =>
    Match.value(workspace.head === CLEAN_HEAD && !workspace.source).pipe(
      Match.when(true, () => ({ ...workspace, head: laneHeadOf(docs, path.split("/").at(-1) ?? path) })),
      Match.orElse(() => workspace),
    )
  const own = lanes.get.bind(lanes)
  return Object.assign(lanes, { get: (path: string) => Option.getOrUndefined(Option.map(Option.fromUndefinedOr(own(path)), (workspace) => read(path, workspace))) })
}

/** The memory world under every work plugin copy: the two warm sources, their Rifts, the landing, the debts. */
const riftWorldOf = (docs: RunDocsTest.Store, earlier: number, fastForward: ReadonlyArray<string>) => {
  const landing = MemoryLanding.world({
    [WORK]: MemoryLanding.config("main", "bun run gate", "bun run accept"),
    [PLAIN]: MemoryLanding.config("main", "bun run gate", "bun run accept"),
  })
  const main = mainLineOf(landing, docs, earlier, fastForward)
  // A push answers its last merge's commit, as the line holds it.
  landing.headOf = (push) => {
    main.line()
    return main.pushed(push)
  }
  const headAt = landing.heads.get.bind(landing.heads)
  Object.assign(landing.heads, { get: (path: string) => headAt(path) ?? Option.getOrUndefined(main.candidate()) })
  const base = MemoryRifts.world([WORK, PLAIN])
  // `origin/HEAD` reads as the default branch's head, as `git rev-parse` reads it after a land; any other commit is itself.
  const rifts: MemoryRifts.World = {
    ...base,
    rifts: headed(base.rifts, docs),
    commitOf: (at) =>
      Option.some(
        Option.getOrElse(
          Option.flatMap(Option.liftPredicate(at, (commit) => commit === ORIGIN), () => Option.map(Arr.last(main.line()), (entry) => entry.sha)),
          () => at,
        ),
      ),
  }
  return { rifts, landing, debts: MemoryDebts.world(), main }
}

/** A tool's answer: its text, and whether it failed (a refusal, or the tool's own failure). */
export interface Answer {
  readonly text: string
  readonly error: boolean
}

/** A session's last tool answer after its message at `from`. */
export const answerAfter = (messages: ReadonlyArray<World.Message>, from: number): Answer =>
  Option.getOrElse(
    Arr.findFirst(messages.slice(from).toReversed(), (message) =>
      Option.liftPredicate(message, (found) => found.type === "tool").pipe(Option.map((found): Answer => ({ text: said(found), error: found.type === "tool" && found.error }))),
    ),
    (): Answer => ({ text: "", error: true }),
  )

/** A unit's row as its log: landed is `merged`, any other its phase (a blocked hand-back's `stuck`); a unit only opened (a lane, no move yet) has none. */
const logOf = (row: UnitRow): Option.Option<UnitLog> => {
  if (row.status === "landed") return Option.some({ state: "merged", round: row.round })
  if (row.phase === "new") return Option.none()
  return Option.some({ state: row.phase, round: row.round })
}

/**
 * The units of the world's ledger as their logs, with the run each is in, read at each call (oldest move first); a unit
 * in `closed` reads `dropped`, as one `orchestrate unit-close` closed (a command the memory ledger keeps no row for).
 */
const unitLogsOf = (ledger: MemoryLedgerStore.Memory, closed: ReadonlySet<string>): ReadonlyArray<{ readonly run: string; readonly unit: string; readonly log: UnitLog }> =>
  Effect.runSync(LedgerStore.use((store) => store.units("world")).pipe(Effect.provide(MemoryLedgerStore.layerOn(ledger)), Effect.orElseSucceed(() => [])))
    .toSorted((a, b) => Order.String(a.updatedAt, b.updatedAt))
    .flatMap((row) =>
      Option.toArray(
        Option.map(logOf(row), (log) => {
          if (closed.has(row.id)) return { run: row.run, unit: row.id, log: { state: "dropped", round: log.round } }
          return { run: row.run, unit: row.id, log }
        }),
      ),
    )

/** The logs of the units in `run` (every run when none), by unit, read at each call (the newest row of a unit wins). */
export const logsOf = (ledger: MemoryLedgerStore.Memory, closed: ReadonlySet<string>, run: Option.Option<string> = Option.none()): ReadonlyMap<string, UnitLog> => {
  const now = (): ReadonlyMap<string, UnitLog> =>
    new Map(
      unitLogsOf(ledger, closed)
        .filter((each) => Option.getOrElse(Option.map(run, (name) => name === each.run), () => true))
        .map((each) => [each.unit, each.log] as const),
    )
  return {
    get: (unit) => now().get(unit),
    has: (unit) => now().has(unit),
    get size() {
      return now().size
    },
    forEach: (each) => now().forEach(each),
    entries: () => now().entries(),
    keys: () => now().keys(),
    values: () => now().values(),
    [Symbol.iterator]: () => now()[Symbol.iterator](),
  }
}

/** Whether a log's state closes its unit: status.ts leaves a merged or dropped unit out of its default table. */
export const isClosed = (log: UnitLog): boolean => /^(merged|dropped)\b/.test(log.state)

/** A unit row as the status plugin reads it: a unit in `closed` closed, as `orchestrate unit-close` leaves it. */
const closedRow = (row: UnitRow, closed: ReadonlySet<string>): MemoryRunLedger.Unit => {
  const unit = { repo: row.repo, run: row.run, id: row.id, status: row.status, phase: row.phase, round: row.round, head: row.head, landed: row.landed, updatedAt: row.updatedAt }
  if (closed.has(row.id)) return { ...unit, status: "closed" }
  return unit
}

/**
 * The world's ledger as the status plugin reads its runs: the orchestrate plugin's unit rows, read at each call (the
 * project at `WORK` is `world`), each unit in `closed` closed as dropped.
 */
const runLedgerOf = (ledger: MemoryLedgerStore.Memory, closed: ReadonlySet<string>): MemoryRunLedger.MemoryRunLedger => {
  const rows = () => Effect.runSync(LedgerStore.use((store) => store.units("world")).pipe(Effect.provide(MemoryLedgerStore.layerOn(ledger)), Effect.orElseSucceed(() => [])))
  return {
    ...MemoryRunLedger.empty(),
    projects: new Map([[WORK, "world"]]),
    get units() {
      return rows().map((row) => closedRow(row, closed))
    },
  }
}

/** How the world boots: its clock and the models its host offers, and a root's model. */
export interface BootOptions {
  readonly now?: string
  readonly models?: ReadonlyArray<World.CatalogModel>
  /** The merges the default branch holds before the run (none by default). */
  readonly merges?: number
  /** The units whose land fast-forwards main (no merge commit); every other land merges. */
  readonly fastForward?: ReadonlyArray<string>
  /**
   * The copies load in the units' location last, so its copy answers each RPC: the simulated host keeps one handler per
   * id, the last registered, where the fork keeps one per location (core rpc.ts). Off by default: the plain copy last.
   */
  readonly unitsAnswer?: boolean
  /** The commitment record's file (`options.record`): a scratch file a restart keeps; memory, one per start, by default. */
  readonly record?: string
  /** The plugin's merge queue (`options.queue`): the units and the time that close a batch; the plugin's defaults by default. */
  readonly queue?: false | { readonly count: number; readonly windowMs: number }
  /** The orchestrate plugin's ledger over the world's (held-ledger.ts `held`); the world's memory ledger by default. */
  readonly ledger?: (memory: MemoryLedgerStore.Memory) => Layer.Layer<LedgerStore>
}

/** The work plugin's copies and the orchestrate plugin's, loaded in each of the world's locations (`orchestrate` off: the work plugin alone). */
export const boot = Effect.fn("OrchTools.boot")(function* (seed: number, orchestrate: boolean, options: BootOptions = {}, recordLayer?: RecordLayer) {
  const woken: Array<MemoryNotices.Woken> = []
  // The host's ledger, outside every plugin copy: the orchestrate plugin writes the units' moves there; the status
  // script reads them as their logs.
  const ledger = MemoryLedgerStore.empty()
  const closed = new Set<string>()
  const logs = logsOf(ledger, closed)
  const fleet: Array<Asked> = []
  // No checkout is merged outside a batch's run: a law reads that this stays empty.
  const candidateMerges: ReadonlyArray<{ readonly checkout: string; readonly base: string; readonly units: ReadonlyArray<{ readonly unit: string; readonly head: string }>; readonly head: string }> = []
  // The runs' documents (requests, findings, batches), outside every plugin copy: a restart keeps them, as the ledger does.
  const docs = RunDocsTest.empty()
  const memory = riftWorldOf(docs, options.merges ?? 0, options.fastForward ?? [])
  // The lanes' heads against main, their activity and the processes in them: every head on main until a test places it.
  const workGit = WorkGitTest.world()
  const calls = { count: 0 }
  /** The tool names the last request offered, as the registry listed them. */
  const offered: Array<string> = []
  const script: World.Script = (request) => {
    if (request.kind === "title") return World.say("Orchestrate run")
    offered.splice(0, offered.length, ...request.tools)
    if (request.kind === "compaction") return World.say("## Objective\n- sim summary")
    const messages = world.context(request.sessionID)
    const probed = messages.findLastIndex((message) => message.type === "user" && message.text.startsWith(PROBE))
    const asked = Option.flatMap(Option.liftPredicate(probed, (index) => index >= 0), (index) =>
      Option.flatMap(Arr.get(messages, index), (message) => decodeProbe(said(message).slice(PROBE.length))),
    )
    if (Option.isSome(asked)) {
      if (messages.slice(probed + 1).some((message) => message.type === "tool")) return World.say("probe done")
      calls.count += 1
      return World.call(`call_${calls.count}`, asked.value.name, asked.value.input)
    }
    // A subagent: the hand-back line of its task, and every line after it.
    const task = Option.getOrElse(Option.map(Arr.findFirst(world.messages(request.sessionID), (message) => message.type === "user"), said), () => "")
    const handBack = Option.map(Option.liftPredicate(task.indexOf(HAND_BACK), (at) => at >= 0), (at) => task.slice(at))
    return Option.match(handBack, {
      onNone: () => World.say("sim: nothing to do"),
      onSome: (said) => World.say(`${said.slice(HAND_BACK.length).trim()}\nThe gate is green.`),
    })
  }
  const models = Option.getOrElse(Option.fromUndefinedOr(options.models), () => [World.SIM_MODEL, SIM_OPUS])
  const world = World.make({ seed, start: Date.parse(options.now ?? PIN), script, models })
  // A session's location, as OpenCode's `session.get` reports it.
  const directories = Layer.succeed(
    SessionDirectories,
    SessionDirectories.of({
      directoryOf: Effect.fn("OrchTools.directoryOf")(function* (sessionID: string) {
        const session = Option.fromUndefinedOr(world.sessions.get(sessionID))
        if (Option.isNone(session)) return yield* new SessionUnreadable({ sessionID, message: `no session ${sessionID}` })
        return session.value.directory
      }),
    }),
  )
  const work = makeWork(() =>
    Layer.mergeAll(
      MemoryRifts.layer(memory.rifts),
      directories,
      MemoryLanding.layer(memory.landing),
      MemoryNotices.layer(woken),
      MemoryWorkbox.layer(false),
      MemoryDebts.layer(memory.debts),
    ),
  )
  const plugin = Option.match(Option.fromUndefinedOr(options.ledger), {
    onNone: () => Plugins.orchestrate,
    onSome: (ledgerOf) => (doubles: Plugins.OrchestrateDoubles, record?: RecordLayer) => orchestrateOn(doubles, ledgerOf(ledger), record),
  })({
    fleet,
    ledger,
    docs,
    workGit,
    mainLine: (checkout) => Option.liftPredicate({ branch: "main", line: memory.main.line() }, () => checkout === WORK),
    refs: (checkout, rev) =>
      Option.orElse(Option.liftPredicate(FORK_HEAD, () => checkout === FLEET.fork && rev === "HEAD"), () =>
        Option.liftPredicate(rev, (sha) => checkout === FLEET.dotfiles && /^[0-9a-f]{40}$/.test(sha)),
      ),
  }, recordLayer)
  for (const directory of Match.value(options.unitsAnswer === true).pipe(Match.when(true, () => [PLAIN, WORK]), Match.orElse(() => [WORK, PLAIN]))) {
    if (orchestrate) yield* world.load(plugin, { directory, options: { now: options.now ?? PIN, fleet: FLEET, ...Option.match(Option.fromUndefinedOr(options.record), { onNone: () => ({}), onSome: (record) => ({ record }) }), ...Option.match(Option.fromUndefinedOr(options.queue), { onNone: () => ({}), onSome: (queue) => ({ queue }) }) } })
    yield* world.load(work, { directory, options: { workrift: false } })
  }
  // The status plugin in the units' location only: the simulated host keeps one RPC per id, the last copy registered,
  // and the status RPC answers the runs of its own copy's location.
  yield* world.load(Plugins.status(runLedgerOf(ledger, closed)), { directory: WORK })
  const idle = (sessionID: string) => Option.exists(Option.fromUndefinedOr(world.sessions.get(sessionID)), (session) => !session.running && session.inbox.length === 0)
  /** Every session of the world is idle: no turn runs and none waits. */
  const settled = () => [...world.sessions.keys()].every(idle)
  /** One probe turn: the session makes that one call; its answer's text. */
  const probe = Effect.fn("OrchTools.probe")(function* (sessionID: string, name: string, input: Input) {
    const from = world.messages(sessionID).length
    yield* world.prompt(sessionID, `${PROBE}${encodeProbe({ name, input })}`)
    yield* world.until(() => idle(sessionID), 120_000)
    return answerAfter(world.messages(sessionID), from)
  })
  /** The children of a session, in the order made. */
  const children = (parent: string) => [...world.sessions.values()].filter((session) => Option.contains(session.parentID, parent))
  return { world, offered, logs, closed, ledger, fleet, docs, memory, workGit, woken, candidateMerges, probe, idle, settled, children }
})

export type Run = Effect.Success<ReturnType<typeof boot>>

// ── What the suites that drive it share ──

export const ORCHESTRATE = "orchestrate"
export const FINDINGS = "/nonexistent/loop-probe-x/batch-findings.md"

/** The workspace a lane's answer ends with: its `(lane: <path>)` line. */
export const suffixOf = (answer: string): string => {
  const last = answer.trimEnd().split("\n").at(-1) ?? ""
  return Option.getOrElse(Option.map(Option.liftPredicate(last, (line) => line.startsWith("(lane: ")), (line) => line.slice("(lane: ".length, -1)), () => "")
}

/** The run the world's ledger holds `unit` in (its lane opened it there), else the run the status script lists. */
export const runHoldingIn = (run: Run, unit: string): string =>
  Option.getOrElse(
    UnitMoves.runHolding(Effect.runSync(LedgerStore.use((store) => store.units("world")).pipe(Effect.provide(MemoryLedgerStore.layerOn(run.ledger)), Effect.orElseSucceed(() => []))), unit),
    () => RUN,
  )

/** A unit's document `name` put in its run at `at` (default: the world's clock), as a role puts it. */
export const putDoc = (run: Run, unit: string, name: string, body: string, at: number = run.world.now()): void =>
  RunDocsTest.seed(run.docs, { run: runHoldingIn(run, unit), unit: Option.some(unit), name }, body, at)

/** A unit's `hand_back` record of `round`, as the tool writes it, with the command `law`. */
export const recordLaw = (run: Run, unit: string, round: number, law: string, at?: number): void =>
  putDoc(run, unit, `hand-back-${round}`, encodeHandBack({ round, head: requestHeadFor(unit, round), law }), at)

/** A document put as the run's `findings-<batch>`, as a verifier that reproduced a bug puts its findings. */
export const putFindings = (run: Run, batch: { readonly run: string; readonly id: string }, body: string): void =>
  RunDocsTest.seed(run.docs, { run: batch.run, unit: Option.none(), name: batchFindingsName(batch.id) }, body, stampOf(run))

/** A unit opened on the world's ledger in its run, as its lane opens it; one the ledger holds already is left as it is. */
export const opened = (run: Run, unit: string) =>
  Effect.gen(function* () {
    const store = yield* LedgerStore
    const held = yield* store.units("world")
    if (held.some((row) => row.id === unit)) return
    yield* store.write([unitOpen({ repo: "world", run: RUN, unit }, Option.none(), Option.none())])
  }).pipe(Effect.provide(MemoryLedgerStore.layerOn(run.ledger)), Effect.orDie)

/** The batch a land's answer names (`batch-<k>`), in the run its first unit is in; its id is empty when the answer names none. */
export const batchIn = (text: string) => ({ run: REPOSITORY_RUN, id: /\bbatch-\d+\b/.exec(text)?.[0] ?? "" })

/** A batch's brief as the ledger holds it, its newest revision; empty when there is none. */
export const briefOf = (run: Run, batch: { readonly run: string; readonly id: string }): string =>
  Option.getOrElse(Option.map(Arr.last(run.docs.docs.get(RunDocsTest.keyOf({ run: batch.run, unit: Option.none(), name: batch.id })) ?? []), (revision) => revision.body), () => "")

/** A verifier's findings on a batch decided on the ledger, with `verdict` for the batch: its findings document put and the batch decided, as a verifier's doc-put and hand-back do. */
export const decide = (run: Run, batch: { readonly run: string; readonly id: string }, verdict: "accepted" | "changes", findings: string) =>
  Effect.gen(function* () {
    const docs = yield* RunDocs
    yield* docs.put({ run: batch.run, unit: Option.none(), name: batchFindingsName(batch.id) }, findings)
    yield* docs.decide({ run: batch.run, id: batch.id, verdict, findings })
  }).pipe(Effect.provide(RunDocsTest.layer(run.docs, Effect.sync(() => run.world.now()))), Effect.orDie)

/** The branches the land steps since `from` merged, in order. */
export const mergedSince = (run: Run, from: number) =>
  run.memory.landing.steps.slice(from).flatMap((step) => Option.toArray(Option.map(Option.liftPredicate(step, (found) => found.startsWith("merge ")), (found) => found.slice("merge ".length))))
export const startsOf = (run: Run) => run.memory.landing.steps.filter((step) => step.startsWith("start ")).length

/** The ledger phase a unit is in after its implementor hands back `verdict` (`none`: still implementing; `blocked`: stuck). */
export const stateOf = (verdict: "ready" | "blocked" | "none"): string =>
  Match.value(verdict).pipe(
    Match.when("none", () => "implement"),
    Match.when("ready", () => "verify"),
    Match.when("blocked", () => "stuck"),
    Match.exhaustive,
  )

/** A prompt: `none` asks plainly, any other verdict ends with that hand-back line. */
export const promptOf = (verdict: string, plain: string, line: string): string => Match.value(verdict).pipe(Match.when("none", () => plain), Match.orElse(() => `${HAND_BACK} ${line}`))


/** The law a unit is handed back with. */
export const lawFor = (unit: string): string => `bun test ./${unit}.test.ts`

/**
 * An implementor's start in `root`, with its hand-back line (none for `none`), waited out until the unit's log reads
 * `expected` (default: the state its hand-back moves it to, in `round`).
 */
export const implement = Effect.fn("OrchTools.implement")(function* (
  run: Run,
  root: string,
  unit: string,
  round: number,
  description: string,
  verdict: "ready" | "blocked" | "none",
  expected: UnitLog = { state: stateOf(verdict), round },
  law = "",
) {
  // The unit is on the ledger (its lane opened it), and a ready implementor has put its round's request, naming its
  // Rift's head, before it hands back; one with a `law` has its `hand_back` record too.
  yield* opened(run, unit)
  if (verdict === "ready") putDoc(run, unit, requestName(round), `Head: ${requestHeadFor(unit, round)}\n`)
  if (verdict === "ready" && law !== "") recordLaw(run, unit, round, law)
  const prompt = promptOf(verdict, "Work on it.", `implementor ${unit} r${round}: ${verdict} ${requestName(round)}`)
  const answer = yield* run.probe(root, "subagent", { agent: "implementor", step: { run: RUN, unit, round }, description, prompt, background: true })
  yield* run.world.until(run.settled, 60_000)
  if (!answer.error) yield* run.world.until(() => Option.exists(Option.fromUndefinedOr(run.logs.get(unit)), (log) => log.state === expected.state && log.round === expected.round), 30_000)
  return answer
})

/** When the next document is put: after every one before it, on the world's clock, to the next whole second (the ledger's grain). */
export const stampOf = (run: Run): number => Math.max(run.world.now(), ...[...run.docs.docs.values()].flatMap((revisions) => revisions.map((each) => each.at + 1000)))

/** `unit` implemented and handed back in `round`: what a land queues. */
export const handBack = (run: Run, root: string, unit: string, round = 1, description = unit) =>
  implement(run, root, unit, round, description, "ready", { state: "verify", round }, lawFor(unit))

/** A batch's record on the ledger once its run ended; empty before. */
export const recordOf = (run: Run, batch: { readonly id: string }): string =>
  Option.getOrElse(Option.flatMap(Option.fromUndefinedOr(run.docs.batches.get(batch.id)), (held) => held.findings), () => "")

/** Runs on until `batch`'s run ended and its record is on the ledger. */
export const recorded = (run: Run, batch: { readonly id: string }) =>
  run.world.until(() => recordOf(run, batch) !== "", 15 * 60_000, 1_000).pipe(Effect.andThen(run.world.until(run.settled, 60_000)))

/** `units` queued by a land (none named: every handed-back one), and waited out until their batch's run is recorded: the answer, and the branches the run merged. */
export const landed = Effect.fn("OrchTools.landed")(function* (run: Run, root: string, units: ReadonlyArray<Schema.Json> = []) {
  const from = run.memory.landing.steps.length
  const answer = yield* run.probe(root, ORCHESTRATE, { action: "land", ...Arr.match(units, { onEmpty: () => ({}), onNonEmpty: (named) => ({ units: [...named] }) }) })
  const batch = batchIn(answer.text)
  if (!answer.error && batch.id !== "") yield* recorded(run, batch)
  return { ...answer, merged: mergedSince(run, from) }
})

/** Every check of a candidate that holds `unit` is red on `line`, a file of the unit's lane at `path` its only one, until the answer is called. */
export const redHolding = (run: Run, unit: string, path: string, line: string): (() => void) => {
  const checks = run.memory.landing.checks
  const own = checks.get
  Object.assign(checks, {
    get: (key: string) => {
      const from = Math.max(0, run.memory.landing.steps.findLastIndex((step) => step.startsWith("start ")))
      return Match.value(/ (?:gate|merge)$/.test(key) && mergedSince(run, from).some((branch) => branch.split("/").at(-1) === unit)).pipe(
        Match.when(true, () => ({ code: 1, output: `red ${line}: ${path}/changed.ts\n` })),
        Match.orElse(() => own.call(checks, key)),
      )
    },
  })
  return () => void Object.assign(checks, { get: own })
}

/** Every line of a run is red with `output` until the effect it answers runs. */
export const redLines = (run: Run, output: string): (() => void) => {
  const checks = run.memory.landing.checks
  const own = checks.get
  Object.assign(checks, { get: () => ({ code: 1, output }) })
  return () => void Object.assign(checks, { get: own })
}
