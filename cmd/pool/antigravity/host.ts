// Antigravity's host side: its quota source for the pool's `antigravity`
// option, wired once with the agy workers' rows (the acp-agent plugin's), its
// peer report and the status method of its id, the `antigravity` tool, its
// rows in a push's status and the agy logins as the `status` answer's
// accounts, and the agy logins' sign-in of the owner's command (signin.ts).
//
// The option `antigravity`: Antigravity's quota (`@dotfiles/opencode-pool/antigravity/live`),
// `false` turns it off; default on, with the managed profile and the state
// file beside the pool's other state.
import { Clock, Context, Effect, Layer, Match, Option, Schema, Stream, type FileSystem, type Path, type Scope } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { FetchHttpClient } from "effect/http"
import { OPTION_FIELDS } from "@dotfiles/opencode-pool/provider/catalog"
import { USAGE_RETAIN_MS } from "@dotfiles/opencode-pool/provider/domain"
import { ACP_AGENT, Accounts as AcpAgentAccounts, AdmissionAnswer as AcpAgentAdmission, Lines as AcpAgentLines, Turns as AcpAgentTurns } from "@dotfiles/opencode-acp-agent/rpc"
import * as FilesystemLogins from "@dotfiles/opencode-acp-agent/filesystem/logins"
import * as ProcessCli from "@dotfiles/opencode-acp-agent/process/cli"
import { AgyCli, LoginHomes, type UsageRead } from "@dotfiles/opencode-acp-agent/service"
import * as AgyLive from "@dotfiles/opencode-pool/antigravity/live"
import type { NoPoolLogin } from "@dotfiles/opencode-pool/pace"
import * as AgyLogins from "@dotfiles/opencode-pool/antigravity/logins"
import * as AgyProvider from "@dotfiles/opencode-pool/antigravity/provider"
import * as AgyReport from "@dotfiles/opencode-pool/antigravity/report"
import * as AgySpends from "@dotfiles/opencode-pool/antigravity/spends"
import { PROVIDER as AGY } from "@dotfiles/opencode-pool/antigravity/data"
import type { Spend } from "@dotfiles/opencode-pool/provider/domain"
import { SpendStore } from "@dotfiles/opencode-pool/provider/service"
import type * as AgySource from "@dotfiles/opencode-pool/antigravity/source"
import * as AgyWiring from "@dotfiles/opencode-pool/antigravity/wiring"
import { byStatus, presentRefusal } from "@dotfiles/opencode-pool/provider/refusal"
import type { Ctx, Side, Start, Started } from "../host.ts"
import { flags, signIn } from "./signin.ts"

/**
 * Antigravity's quota source for the `antigravity` option (`@dotfiles/opencode-pool/antigravity/live`):
 * in OpenCode, one authority per state file in the process, built with no I/O, which reads only when asked
 * (the keychain only with a consent, once); none in a
 * test's pool, so no test reads a real profile or keychain. Its files and paths are the host's: the fork's plugin
 * host gives a server plugin FileSystem and Path (`@opencode/plugin/effect` `Plugin.Environment`), so the pool
 * imports no platform implementation.
 */
export type AntigravityRoot<R = never> = (option: AgyLive.PoolOption, fleet?: AgySource.FleetContext) => Effect.Effect<Option.Option<AgySource.Source>, never, Scope.Scope | R>
export const NO_ANTIGRAVITY: AntigravityRoot = () => Effect.succeed(Option.none())

/**
 * What the live Antigravity root needs of the host: its files and paths, as the fork's plugin host provides them.
 * Its processes (agy usage --json) are read when the host gives them (the fork's plugin host does): where it gives
 * none, no agy login is read here, and a Gemini start is held saying so.
 */
export type AntigravityHost = FileSystem.FileSystem | Path.Path

/** One `agy usage --json` answer as the pool's login read. */
export const loginReadOf = (read: UsageRead): AgyLogins.LoginRead =>
  Match.valueTags(read, {
    Read: ({ windows }) => AgyLogins.LoginRead.cases.Read.make({ windows: AgyLogins.windowsOf(windows) }),
    SignedOut: () => AgyLogins.LoginRead.cases.SignedOut.make({}),
    NotRead: ({ failure }) => AgyLogins.LoginRead.cases.NotRead.make({ failure }),
    Unavailable: ({ failure }) => AgyLogins.LoginRead.cases.NotRead.make({ failure }),
  })

/**
 * The agy logins of this host (the agent's homes under `parent`) as the pool reads them: `agy usage --json` run
 * by `command` in each login's home (the agent's own reader, mods/acp-agent/process/cli.ts). Nothing reads a token.
 */
export const agyLogins = (parent: string, command: ReadonlyArray<string>, spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
  Effect.gen(function* () {
    const services = yield* Layer.build(
      Layer.merge(FilesystemLogins.layer(parent), ProcessCli.layer(command).pipe(Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)))),
    )
    const homes = Context.get(services, LoginHomes)
    const cli = Context.get(services, AgyCli)
    return {
      labels: homes.labels.pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])),
      read: (label: string) => Effect.map(cli.usage(homes.home(label)), loginReadOf),
    } satisfies AgyLogins.AgyLogins
  })

/** The agy workers' counted turns (the acp-agent plugin's `turns`), as the host side reaches them; none where that plugin is off. */
export class AgentTurns extends Context.Service<AgentTurns, { readonly turns: Effect.Effect<ReadonlyArray<AgySpends.AgyTurn>> }>()("dotfiles-opencode/pool/antigravity/AgentTurns") {}

/** Where the agy spends come from: the agent's turns, and the host's SpendStore that keeps them (none in a test's pool). */
export interface SpendSource {
  readonly turns: Option.Option<AgentTurns["Service"]>
  readonly store: Option.Option<SpendStore["Service"]>
}

/** The longest a width waits on the host's SpendStore (not built yet as the plugin starts): then it counts the agent's turns alone. */
const STORE_WAIT = "1 second"
/** Tighter read-only wait for a quote (`pool_available`): never blocks the tool's 1 s budget. */
const QUOTE_STORE_WAIT = "350 millis"

/** Merge stored spends with in-memory turns (by id), keeping spends at or after `since`. */
const mergeSpends = (stored: ReadonlyArray<Spend>, own: ReadonlyArray<Spend>, since: number): ReadonlyArray<Spend> => {
  const byId = new Map<string, Spend>()
  for (const spend of stored) if (spend.at >= since) byId.set(spend.id, spend)
  for (const spend of own) if (spend.at >= since) byId.set(spend.id, spend)
  return [...byId.values()]
}

/**
 * The agy spends since a time: the agent's turns, each kept in the host's SpendStore as its login's spend (one per
 * stored row, `agy-turn:<sessionID>:<at>`, so a turn pulled again is kept once), then every agy spend the store holds
 * (peers' and backfilled ones too). Without a store, or while it does not answer, the turns alone. Never fails.
 */
export const agySpends = (source: SpendSource) => (since: number): Effect.Effect<ReadonlyArray<Spend>> =>
  Effect.gen(function* () {
    const turns = yield* Option.match(source.turns, { onNone: () => Effect.succeed<ReadonlyArray<AgySpends.AgyTurn>>([]), onSome: (agent) => agent.turns })
    const own = AgySpends.turnSpends(turns)
    const kept = yield* Option.match(source.store, {
      onNone: () => Effect.succeed(Option.none<ReadonlyArray<Spend>>()),
      onSome: (store) =>
        Effect.andThen(store.record(own), store.since(AGY.id, since)).pipe(
          Effect.timeoutOption(STORE_WAIT),
          Effect.catchCause(() => Effect.succeed(Option.none<ReadonlyArray<Spend>>())),
        ),
    })
    return Option.getOrElse(kept, () => own.filter((spend) => spend.at >= since))
  })

/** Read-only agy spends for a quote: reads the SpendStore without writing to it, bounded to `QUOTE_STORE_WAIT`, and merges in-memory turns. */
export const agyHeldSpends = (source: SpendSource) => (since: number): Effect.Effect<ReadonlyArray<Spend>> =>
  Effect.gen(function* () {
    const [turns, kept] = yield* Effect.all([
      Option.match(source.turns, { onNone: () => Effect.succeed<ReadonlyArray<AgySpends.AgyTurn>>([]), onSome: (agent) => agent.turns }),
      Option.match(source.store, {
        onNone: () => Effect.succeed(Option.none<ReadonlyArray<Spend>>()),
        onSome: (store) =>
          store.since(AGY.id, since).pipe(
            Effect.timeoutOption(QUOTE_STORE_WAIT),
            Effect.catchCause(() => Effect.succeed(Option.none<ReadonlyArray<Spend>>())),
          ),
      }),
    ], { concurrency: 2 })
    const own = AgySpends.turnSpends(turns)
    return mergeSpends(Option.getOrElse(kept, () => []), own, since)
  })

/**
 * The logins' readings as the gate's width is of: what is known now (asking, a quote's too, starts a read of each login due one), the
 * agy spends kept (`agySpends`), and what one start spends by family (the sessions' turns: `startTokens`; none known
 * before a session's first turn is kept, when each login admits one start at a time under its pace line).
 */
export const loginsView = (kept: AgyLogins.Readings, source: SpendSource = { turns: Option.none(), store: Option.none() }): AgyLogins.LoginsView => {
  const spends = agySpends(source)
  const heldSpends = agyHeldSpends(source)
  return {
    labels: kept.labels,
    seen: Effect.andThen(kept.kick, kept.seen),
    spends,
    heldSpends,
    start: Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.map(spends(now - USAGE_RETAIN_MS), AgySpends.startTokens)),
    startFrom: AgySpends.startTokens,
  }
}

const LOGINS = Symbol.for("dotfiles.opencode-pool.antigravity.logins.v1")
const readingsByParent: { [key: symbol]: Map<string, AgyLogins.Readings> } = globalThis
readingsByParent[LOGINS] ??= new Map()

/** The agy logins' readings for `option`: one per logins folder in the process; none when the option is off or the host gives no processes. */
const viewOf = (option: AgyLive.PoolOption) =>
  Effect.gen(function* () {
    if (option === false) return Option.none<AgyLogins.LoginsView>()
    const parent = yield* FilesystemLogins.defaultParent
    const known = Option.getOrElse(Option.fromUndefinedOr(readingsByParent[LOGINS]), () => new Map<string, AgyLogins.Readings>())
    const kept = yield* Option.match(Option.fromUndefinedOr(known.get(parent)), {
      onSome: (found) => Effect.succeed(Option.some(found)),
      onNone: () =>
        Effect.flatMap(Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner), (spawner) =>
          Option.match(spawner, {
            onNone: () => Effect.succeed(Option.none<AgyLogins.Readings>()),
            onSome: (given) =>
              agyLogins(parent, ["agy"], given).pipe(
                Effect.flatMap(AgyLogins.readings),
                Effect.tap((made) => Effect.sync(() => void known.set(parent, made))),
                Effect.map(Option.some),
              ),
          }),
        ),
    })
    readingsByParent[LOGINS] = known
    const source: SpendSource = { turns: yield* Effect.serviceOption(AgentTurns), store: yield* Effect.serviceOption(SpendStore) }
    return Option.map(kept, (readings) => loginsView(readings, source))
  })

/** The live root: one authority per state file in the process (`AgyLive.poolSource`), Google over fetch, and the agy logins' readings, one per logins folder in the process. */
export const liveAntigravity: AntigravityRoot<AntigravityHost> = (option, fleet) =>
  Effect.flatMap(viewOf(option), (view) => AgyLive.poolSource(option, fleet, Option.getOrUndefined(view))).pipe(Effect.provide(FetchHttpClient.layer))

const decodeAgyRpc = Schema.decodeUnknownOption(AgyWiring.RpcInput)
const decodeAgyLines = Schema.decodeUnknownOption(AcpAgentLines)
const decodeAgyAccounts = Schema.decodeUnknownOption(AcpAgentAccounts)
const decodeAgyTurns = Schema.decodeUnknownOption(AcpAgentTurns)
const decodeAgyAdmission = Schema.decodeUnknownOption(AcpAgentAdmission)
const decodeOption = Schema.decodeUnknownSync(OPTION_FIELDS.antigravity)
/** A route no login on this host tracks, as the status's `untrackedRoutes` says it. */
const NOT_TRACKED: typeof NoPoolLogin.Type = "not-tracked-no-pool-login"
/** The status answer's key for the agy logins (the panel names the pool by it). */
const AGY_POOL = "agy"

/**
 * Antigravity's quota: built with no I/O, read only when asked; its rows come from the merged fleet record, and no
 * failure of its code reaches the pool (AgyWiring is the one boundary). What the root needs of the host (the live
 * one: its files and paths) is this plugin's requirement, so a host that does not give it is a compile error.
 */
const start = <R,>({ plugin: ctx, option, fleet, root }: Start<AntigravityRoot<R>>) =>
  Effect.gen(function* () {
    // The agy workers' own row (the acp-agent plugin's counted usage), read at most for 500 ms; none when that plugin is off.
    const agyWorkers = Effect.suspend(() => ctx.rpc(ACP_AGENT).lines({})).pipe(
      Effect.timeoutOption("500 millis"),
      Effect.map((answer) => Option.match(Option.flatMap(answer, decodeAgyLines), { onNone: (): ReadonlyArray<string> => [], onSome: (said) => said.lines })),
      Effect.catchCause(() => Effect.succeed<ReadonlyArray<string>>([])),
    )
    // The agy logins as the panel's accounts (the acp-agent plugin's), read at most for 500 ms; none when that plugin is off.
    const agyAccounts = Effect.suspend(() => ctx.rpc(ACP_AGENT).accounts({})).pipe(
      Effect.timeoutOption("500 millis"),
      Effect.map((answer) => Option.map(Option.flatMap(answer, decodeAgyAccounts), (said) => said.accounts)),
      Effect.catchCause(() => Effect.succeed(Option.none())),
    )
    // The agy workers' counted turns (the acp-agent plugin's), read at most for 500 ms; none when that plugin is off or older.
    const agyTurns = Effect.suspend(() => ctx.rpc(ACP_AGENT).turns({})).pipe(
      Effect.timeoutOption("500 millis"),
      Effect.map((answer) => Option.match(Option.flatMap(answer, decodeAgyTurns), { onNone: (): ReadonlyArray<AgySpends.AgyTurn> => [], onSome: (said) => said.turns })),
      Effect.catchCause(() => Effect.succeed<ReadonlyArray<AgySpends.AgyTurn>>([])),
    )
    // What a new agy start would get now, as the acp-agent plugin's own start decides it (asked and not taken), read at
    // most for 500 ms; none when that plugin is off or older (pool_available then says agy is unknown).
    const agyAdmission = Effect.suspend(() => ctx.rpc(ACP_AGENT).admission({})).pipe(
      Effect.timeoutOption("500 millis"),
      Effect.map((answer) => Option.flatMap(answer, decodeAgyAdmission)),
      Effect.catchCause(() => Effect.succeed(Option.none())),
    )
    const agyFleet: AgySource.FleetContext = fleet
    const available = yield* AgyWiring.availability(
      root(Option.getOrElse(Option.fromUndefinedOr(decodeOption(option)), (): AgyLive.PoolOption => ({})), agyFleet).pipe(Effect.provideService(AgentTurns, AgentTurns.of({ turns: agyTurns }))),
    )
    const agy = AgyWiring.wire(available, agyWorkers, agyAdmission)
    // No agy login on this host while logins are read here: Antigravity is not tracked, told as every paced pool with no login is.
    const untracked = Match.valueTags(available, {
      Present: ({ source }) => Option.getOrElse(Option.fromUndefinedOr(source.untracked), () => Effect.succeed(false)).pipe(Effect.catchCause(() => Effect.succeed(false))),
      Off: () => Effect.succeed(false),
      Failed: () => Effect.succeed(false),
    })
    // The provider's peer report over this host's read authority (antigravity/report.ts): the record it sends its peers, the reader for theirs, and the status method of its id, passed through unread.
    const report = AgyReport.peerReport({
      report: agy.report,
      status: (input) => Effect.map(agy.rpc(Option.getOrUndefined(decodeAgyRpc(input))), (answer) => Schema.decodeUnknownSync(Schema.Json)(answer)),
    })
    return {
      report,
      // A status names Antigravity's quota too, as last read.
      pushText: agy.pushText,
      available: agy.available,
      availableName: AGY_POOL,
      tools: { [AgyWiring.TOOL_NAME]: agy.tool },
      // The agy logins, in the same rows as the pools' accounts; with none on this host, the status's `untrackedRoutes` fact.
      status: Effect.map(Effect.all([agyAccounts, untracked]), ([accounts, none]) =>
        Match.value(none).pipe(
          Match.when(true, () => ({ [AGY_POOL]: { accounts: [], untrackedRoutes: { [AgyProvider.provider.id]: NOT_TRACKED } } })),
          Match.orElse(() => Object.fromEntries(Option.toArray(Option.filter(accounts, (some) => some.length > 0)).map((some) => [AGY_POOL, { accounts: some }]))),
        )),
    } satisfies Started
  })

/** The provider's Layer over this host: its peer report, and no account read through it yet. */
const layerOf = (_integration: string, ctx: Ctx) =>
  AgyProvider.layer.pipe(
    Layer.provide(
      Layer.succeed(
        AgyProvider.Sources,
        AgyProvider.Sources.of({ signedIn: Effect.succeed([]), carried: Stream.empty, ...Option.match(Option.fromUndefinedOr(ctx.own.report), { onNone: () => ({}), onSome: (report) => ({ report }) }) }),
      ),
    ),
  )

export const host = {
  provider: AgyProvider.provider,
  layerOf,
  tools: (ctx: Ctx) => ctx.own.tools ?? {},
  signIn: { ...signIn, flags },
  start,
  // A 429 holds the request's model alone, any other refusal the login, as before the seam.
  refusal: presentRefusal(byStatus),
} satisfies Side<AntigravityRoot<AntigravityHost>, never, never, unknown>
