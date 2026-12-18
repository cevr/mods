// Our server plugins as the world loads them: each one's real composition
// root. Where a plugin reaches outside OpenCode (a process, an OS job), its
// externals are the world's: a monitor's checks run in the world's shell, on
// its clock; the status plugin's runs are the world's ledger rows; jobs are the plugin's own memory double and
// the OS backstop is off, as in the real scenarios. Everything that goes
// through OpenCode (storage, the session inbox, sessions, RPC) uses the
// plugin's own `opencode/` adapters on the world's plugin context. A TUI that
// reports to a server plugin is a client of the world (`draftClient`).
import * as SourcesLive from "@dotfiles/opencode-anthropic-auth/registry/credential-sources"
import { make as makeAuth, makeShared } from "@dotfiles/opencode-cmd-anthropic-auth/server"
import IdleCompact from "@dotfiles/opencode-cmd-idle-compact/server"
import ModelNext from "@dotfiles/opencode-cmd-model-next/server"
import { externalsOn as mailOn, make as makeMail } from "@dotfiles/opencode-cmd-mail/server"
import type * as MemoryNet from "@dotfiles/opencode-mail/memory/net"
import type * as MemoryPairs from "@dotfiles/opencode-mail/memory/pairs"
import * as MemoryTokens from "@dotfiles/opencode-mail/memory/tokens"
import Questions from "@dotfiles/opencode-cmd-questions/server"
import { LIVE_STORE_HOST, type StoreHost, liveWith, make as makePool } from "@dotfiles/opencode-cmd-pool/server"
import * as Lease from "@dotfiles/opencode-pool/lease"
import * as MemoryPeers from "@dotfiles/opencode-pool/memory/peers"
import type * as MemorySlots from "@dotfiles/opencode-pool/memory/slots"
import { type CredentialSource, storeProcess } from "@dotfiles/opencode-pool/anthropic/store/store"
import * as Provider from "./provider.ts"
import { backstopOf, make as makeWake } from "@dotfiles/opencode-cmd-wake/server"
import * as MemoryRunner from "@dotfiles/opencode-wake/memory/runner"
import * as OpenCodeCourier from "@dotfiles/opencode-wake/opencode/courier"
import * as OpenCodeOpener from "@dotfiles/opencode-wake/opencode/opener"
import * as OpenCodeStore from "@dotfiles/opencode-wake/opencode/store"
import { Checks } from "@dotfiles/opencode-wake/service"
import type { CallLine } from "@dotfiles/opencode-orchestrate/call-line"
import * as CodexAdmissionTest from "@dotfiles/opencode-orchestrate/memory/codex-admission"
import * as FleetTest from "@dotfiles/opencode-orchestrate/memory/fleet"
import * as MainLineTest from "@dotfiles/opencode-orchestrate/memory/main-line"
import * as RunDocsTest from "@dotfiles/opencode-orchestrate/memory/run-docs"
import * as WorkGitTest from "@dotfiles/opencode-orchestrate/memory/work-git"
import * as SkillTest from "@dotfiles/opencode-orchestrate/memory/skill"
import * as LedgerCallLog from "@dotfiles/opencode-orchestrate/ledger/call-log"
import * as LedgerStepLog from "@dotfiles/opencode-orchestrate/ledger/step-log"
import * as MemoryLedgerStore from "@dotfiles/opencode-orchestrate/memory/ledger-store"
import { HEARTBEAT_MS, IDLE, type Reported, reportsOf, type Seen } from "@dotfiles/opencode-orchestrate/idle"
import type { Pace } from "@dotfiles/opencode-orchestrate/pace"
import { CallLog, LedgerPlace } from "@dotfiles/opencode-orchestrate/service"
import { hosted, type LedgerLayer, make as makeOrchestrate, type RecordLayer } from "@dotfiles/opencode-cmd-orchestrate/server"
import { make as makeQueue } from "@dotfiles/opencode-cmd-queue/server"
import { make as makeDigest } from "@dotfiles/opencode-cmd-digest/server"
import * as MemoryDigest from "@dotfiles/opencode-digest/memory/log"
import * as MemoryQueue from "@dotfiles/opencode-queue/memory/store"
import { make as makeStatus } from "@dotfiles/opencode-cmd-status/server"
import * as StatusCallLog from "@dotfiles/opencode-status/memory/call-log"
import * as LedgerRunTables from "@dotfiles/opencode-status/ledger/run-tables"
import * as MemoryRunLedger from "@dotfiles/opencode-status/memory/ledger-calls"
import { DateTime, Effect, Layer, Option } from "effect"
import { hostSystems, make as makeWork } from "../cmd/work/server.ts"
import * as MemoryDebts from "../mods/work/memory/debts.ts"
import * as MemoryLanding from "../mods/work/memory/landing.ts"
import * as MemoryRifts from "../mods/work/memory/rifts.ts"
import * as MemoryWorkbox from "../mods/work/memory/workbox.ts"
import type { World } from "./world.ts"

/** A check in the world's shell: the command's answer at this instant, after the time it runs (at most `timeoutMs`). */
const checksOf = (world: World) =>
  Layer.succeed(
    Checks,
    Checks.of({
      run: (command, _cwd, timeoutMs) =>
        Effect.gen(function* () {
          const runResult = world.processes(command, world.now())
          yield* Effect.sleep(Math.min(runResult.ms, timeoutMs))
          world.record("check", { command, exitCode: runResult.exitCode, stdout: runResult.stdout })
          if (runResult.ms > timeoutMs) return { exitCode: 124, stdout: "", stderr: "", timedOut: true }
          return { exitCode: runResult.exitCode, stdout: runResult.stdout, stderr: "", timedOut: false }
        }),
    }),
  )

/**
 * The wakes plugin (`cmd/wake/server.ts`'s `make`) on the world: OpenCode's adapters on its context, its shell for
 * checks. Its jobs are `runner`'s, which the test drives as the job's command would (`MemoryRunner.running`, `ended`):
 * one runner across restarts, as a job outlives the server.
 */
export const wake = (world: World, runner: MemoryRunner.MemoryRunner = MemoryRunner.empty()) => {
  return makeWake((ctx, options) =>
    Layer.mergeAll(
      OpenCodeStore.fromContext(ctx),
      OpenCodeCourier.fromContext(ctx),
      checksOf(world),
      OpenCodeOpener.fromContext(ctx),
      // No OS jobs from a simulation, whatever the options say.
      backstopOf({ ...options, backstop: "off" }),
      MemoryRunner.layer(runner),
    ),
  )
}

/** What the orchestrate plugin keeps outside OpenCode, held in memory for a test to set and read. */
export interface OrchestrateDoubles {
  /** The call log's lines, as the plugin writes them. */
  readonly lines?: Array<CallLine>
  /** The host's ledger the plugin writes and reads (memory/ledger-store.ts); a fresh one by default. */
  readonly ledger?: MemoryLedgerStore.Memory
  /** The Codex admission's answer for a model and role; none fails open, as the script with no admission line does. */
  readonly codex?: (model: string, role: string) => Option.Option<Pace>
  /** The fleet records the plugin asked for, in order (memory/fleet.ts). */
  readonly fleet?: Array<FleetTest.Asked>
  /** Each checkout's default branch (memory/main-line.ts), and the other refs it reads; none by default. */
  readonly mainLine?: MainLineTest.World
  readonly refs?: MainLineTest.Refs
  readonly mergeCandidate?: MainLineTest.CandidateMerger
  readonly advance?: MainLineTest.Advancer
  /** The runs' documents and verify batches on the ledger (memory/run-docs.ts); none by default. */
  readonly docs?: RunDocsTest.Store
  /** The lanes' heads against the default branch, their activity and the processes in them (memory/work-git.ts); all on main by default. */
  readonly workGit?: WorkGitTest.World
}

/**
 * The call log as the plugin's ledger adapter writes it (ledger/call-log.ts), each line also kept in `lines` for a test
 * to read: one host ledger in memory, written by the plugin's CallLog and read back by its StepLog, as on the host.
 */
export const teedCallLog = (lines: Array<CallLine>) =>
  Layer.effect(
    CallLog,
    Effect.map(CallLog, (ledgerLog) => CallLog.of({ append: (line) => Effect.andThen(Effect.sync(() => void lines.push(line)), ledgerLog.append(line)) })),
  ).pipe(Layer.provide(LedgerCallLog.layer))

/**
 * The orchestrate plugin (`cmd/orchestrate/server.ts`'s `make`) on the world: everything that goes through OpenCode
 * (sessions, models, steering, the pool's, the wakes', the status's, the questions' and the queue's RPC) on its own
 * adapters over the world's context (`hosted`), as the plugin OpenCode loads; what it keeps in files or asks of
 * processes (the call log and the step log it reads back, the Codex admission script, git, the skill's
 * files) its memory doubles, as `cmd/orchestrate/server.test.ts` holds them. The call log is one
 * for the plugin's life, its restarts too, as its file is.
 */
export const orchestrate = (doubles: OrchestrateDoubles = {}, record?: RecordLayer) => {
  const lines = doubles.lines ?? []
  // The host's ledger, one for the plugin's life, its restarts too, as the host's one file is.
  const memory = doubles.ledger ?? MemoryLedgerStore.empty()
  const docs = doubles.docs ?? RunDocsTest.empty()
  const ledger: LedgerLayer = () => Layer.mergeAll(MemoryLedgerStore.layerOn(memory), Layer.succeed(LedgerPlace, LedgerPlace.of({ repo: "world", host: "sim" })), RunDocsTest.layer(docs))
  return makeOrchestrate((ctx, options, start) =>
    Layer.mergeAll(
      hosted(ctx, start),
      teedCallLog(lines),
      CodexAdmissionTest.layer((model, role) => Option.getOrUndefined((doubles.codex ?? (() => Option.none()))(model, role))),
      LedgerStepLog.layer,
      SkillTest.skill({ history: [] }),
      FleetTest.layer(doubles.fleet ?? []),
      MainLineTest.layer(doubles.mainLine ?? (() => Option.none()), doubles.refs, doubles.mergeCandidate, doubles.advance),
      WorkGitTest.layer(doubles.workGit ?? WorkGitTest.world()),
    ),
    void 0,
    record,
    ledger,
  )
}

/**
 * The runs of a repository as the host's ledger holds them: the ledger adapter (`@dotfiles/opencode-status/ledger/run-tables`)
 * over the world's ledger of run rows (`ledger`, the memory one: projects by checkout, units in the ledger's phases;
 * an unreadable store fails every read, never lists as no runs). Both keep the RunTables laws (mods/status/laws.ts).
 */
export const runTables = (ledger: MemoryRunLedger.MemoryRunLedger) => LedgerRunTables.layer.pipe(Layer.provide(MemoryRunLedger.layer(ledger)))

/**
 * The world's ledger of runs for the project at `directory` (project `world`): each run's units as `[unit, phase, round]`,
 * opened and planned at `at` (an ISO stamp), as `unit-open` then `unit-plan` leave them.
 */
export const runLedger = (directory: string, runs: Readonly<Record<string, ReadonlyArray<readonly [string, string, number]>>>, at: string): MemoryRunLedger.MemoryRunLedger => {
  const ledger = MemoryRunLedger.empty()
  ledger.projects.set(directory, "world")
  for (const [run, units] of Object.entries(runs)) for (const [id, phase, round] of units) ledger.units.push(MemoryRunLedger.planned({ repo: "world", run, id }, phase, round, DateTime.makeUnsafe(at)))
  return ledger
}

/**
 * The status plugin (`cmd/status/server.ts`'s `make`) on the world: its runs read from the world's ledger of run rows
 * (`runTables`; none by default); its call log, which only the /pool pane reads, an empty memory log.
 */
export const status = (ledger: MemoryRunLedger.MemoryRunLedger = MemoryRunLedger.empty()) => makeStatus(() => Layer.merge(StatusCallLog.layer({ events: [] }), runTables(ledger)))

/** The queue plugin (`cmd/queue/server.ts`'s `make`) on the world: its store the memory one (`memory`), which keeps the store's laws. */
export const queue = (memory: MemoryQueue.MemoryQueues = MemoryQueue.empty()) => makeQueue(() => MemoryQueue.layer(memory))

/**
 * The digest plugin (`cmd/digest/server.ts`'s `make`) on the world: its log the memory one (`memory`), never the host's
 * file log, so a simulation's facts land in `memory` and nowhere on disk.
 */
export const digest = (memory: MemoryDigest.MemoryLines = MemoryDigest.empty()) => makeDigest(() => MemoryDigest.layer(memory))

/** What the work plugin keeps outside OpenCode, in memory: its workspaces, a landing and the owed post-land steps. */
export interface WorkDoubles {
  readonly rifts: MemoryRifts.World
  readonly landing: MemoryLanding.World
  readonly debts: MemoryDebts.World
}

/**
 * The work plugin (`cmd/work/server.ts`'s `make`) on the world: OpenCode's adapters on its context (its `hostSystems`,
 * whose process systems the memory doubles in `doubles` replace) and no workbox.
 */
export const work = (doubles: WorkDoubles) =>
  makeWork((ctx, options) =>
    Layer.merge(
      hostSystems(ctx, options),
      Layer.mergeAll(MemoryRifts.layer(doubles.rifts), MemoryLanding.layer(doubles.landing), MemoryDebts.layer(doubles.debts), MemoryWorkbox.layer(false)),
    ),
  )

/**
 * The orchestrate TUI's draft reports (`cmd/orchestrate/tui.ts` `report`) as one client of the world: what it sees (the
 * root on screen, and whether its composer holds text) is set by `show`, as a key the composer took, and reported at
 * once as `reportsOf` says; a heartbeat on the world's clock looks again every `HEARTBEAT_MS`. Each report is the
 * client's call of `IDLE.draft`, a failure dropped, as the TUI drops it.
 */
export const draftClient = (world: World, client = "tui-1") => {
  const state = { last: Option.none<Reported>(), seen: Option.none<Seen>() }
  /** The reports due now, each one marked sent; none before the TUI shows a session. */
  const due = () => {
    const at = world.now()
    const drafts = Option.match(state.seen, { onNone: () => [], onSome: (seen) => reportsOf(Option.getOrUndefined(state.last), seen, at) })
    for (const draft of drafts) state.last = Option.filter(Option.some({ sessionID: draft.sessionID, at }), () => draft.drafting)
    return drafts.map((draft) => ({ ...draft, client }))
  }
  world.runtime.fork(
    Effect.forever(
      Effect.sleep(HEARTBEAT_MS).pipe(
        Effect.andThen(Effect.suspend(() => Effect.forEach(due(), (draft) => world.clientRpc(IDLE.id, "draft", draft).pipe(Effect.ignore), { discard: true }))),
      ),
    ),
  )
  return {
    /** The TUI shows the root `sessionID` with `composer` in its composer, as after a key. */
    show: (sessionID: string, composer: string) =>
      Effect.suspend(() => {
        state.seen = Option.some({ sessionID, drafting: composer.trim() !== "" })
        return Effect.forEach(due(), (draft) => world.rpc(IDLE.id, "draft", draft).pipe(Effect.ignore), { discard: true })
      }),
  }
}

/** The idle compaction plugin as OpenCode loads it: `cmd/idle-compact/server.ts`'s default export, wholly on the plugin context. */
export const idleCompact = IdleCompact

/** The queued model switch as OpenCode loads it: `cmd/model-next/server.ts`'s default export, wholly on the plugin context. */
export const modelNext = ModelNext

/** The questions plugin as OpenCode loads it: `cmd/questions/server.ts`'s default export, wholly on the plugin context. */
export const questions = Questions

/**
 * The pool (`cmd/pool/server.ts`'s `make`) on the world: OpenCode's adapters on its context, as the plugin
 * OpenCode loads; the fleet's peers are the world's (`peers`, each a report or a refusal), not SSH. Its
 * leases are its own simulated process's, as `Lease.HOST` is a real process's: on the world's clock, never
 * the test runner's table.
 */
export const pool = (peers: ReadonlyMap<string, MemoryPeers.Answer> = new Map(), stores: StoreHost = LIVE_STORE_HOST) => {
  const leases = Layer.succeed(Lease.Leases, Lease.make())
  const externals = liveWith(() => MemoryPeers.layer(peers))
  const plugin = makePool((...args: Parameters<typeof externals>) => Layer.merge(externals(...args), leases), stores)
  return {
    id: plugin.id,
    effect: (ctx: Parameters<typeof plugin.effect>[0]) => {
      if (ctx.options.limitsFile !== void 0) return plugin.effect(ctx)
      const options = { ...ctx.options, limitsFile: "" }
      return plugin.effect(Object.create(ctx, { options: { value: options, enumerable: true } }))
    },
  }
}

/**
 * The login stores of one simulated process: their files (shared by every process on the host), this process's
 * state of them, the world's network, and the registry this process's auth plugin reads.
 */
export interface Stores extends StoreHost {
  /** The registry this process's auth plugin reads. */
  readonly registry: SourcesLive.RegistryRead
}

/**
 * Session mail (`cmd/mail/server.ts`'s `make`) on the world: OpenCode's sessions through its context, the host's
 * pairing in memory (`pairs`, shared with its pair command), the hosts' memory network as `hostname` reaches it, and
 * tokens from the world's seeded random.
 */
export const mail = (network: MemoryNet.Network, pairs: MemoryPairs.MemoryPairs, hostname: string) =>
  makeMail((ctx) => mailOn(ctx, Layer.mergeAll(pairs.layer, network.layer(hostname), MemoryTokens.layer)))

/** A process with no login store whose network is the world's `provider` (the ChatGPT usage endpoint's too). */
export const network = (provider: Provider.Provider): StoreHost => ({
  source: { fetch: (url, init) => provider.fetch(url, init) },
  register: LIVE_STORE_HOST.register,
})

/** One process's stores over `slots`, fetching from the world's `provider`. */
export const stores = (slots: MemorySlots.MemorySlots, provider: Provider.Provider): Stores => {
  // storeProcess() serializes callers through an internal Promise chain (mods/pool/anthropic/store/store.ts)
  // that does not pass through provider.fetch, so keep per-settle event-loop yields for worlds that attach stores.
  provider.pinEventLoop()
  const registry = new Map<string, Set<CredentialSource>>()
  return {
    source: { files: slots.files, process: storeProcess(), fetch: (url, init) => provider.fetch(url, init) },
    register: (integrationID, source) => {
      const sources = registry.get(integrationID) ?? new Set()
      registry.set(integrationID, sources.add(source))
      return () => void sources.delete(source)
    },
    registry: () => registry,
  }
}

/**
 * The Anthropic auth plugin (`cmd/anthropic-auth/server.ts`'s `make`) on the world: its fetch is the world's
 * provider, `ANTHROPIC_BASE_URL` the provider's origin, and its process-wide state its own; it reads the credential
 * sources at `registry` (a world's `stores(...).registry`, or the process's).
 */
export const anthropicAuth = (provider: Provider.Provider, registry: SourcesLive.RegistryRead = SourcesLive.processRegistry) =>
  makeAuth({
    fetch: provider.fetch,
    env: () => ({ baseUrl: Provider.ORIGIN, insecure: void 0, versionOverride: void 0 }),
    shared: makeShared(),
    registry,
  })
