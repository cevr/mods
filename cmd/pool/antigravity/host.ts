// Antigravity's host side: its quota source for the pool's `antigravity`
// option, wired once with the agy workers' rows (the acp-agent plugin's), its
// peer report and the status method of its id, the `antigravity` tool, its
// rows in a push's status and the agy logins as the `status` answer's
// accounts, and the agy logins' sign-in of the owner's command (signin.ts).
//
// The option `antigravity`: Antigravity's quota (`@dotfiles/opencode-pool/antigravity/live`),
// `false` turns it off; default on, with the managed profile and the state
// file beside the pool's other state.
import { Effect, Layer, Option, Schema, Stream, type FileSystem, type Path, type Scope } from "effect"
import { FetchHttpClient } from "effect/http"
import { OPTION_FIELDS } from "@dotfiles/opencode-pool/provider/catalog"
import { ACP_AGENT, Accounts as AcpAgentAccounts, Lines as AcpAgentLines } from "@dotfiles/opencode-acp-agent/rpc"
import * as AgyLive from "@dotfiles/opencode-pool/antigravity/live"
import * as AgyProvider from "@dotfiles/opencode-pool/antigravity/provider"
import * as AgyReport from "@dotfiles/opencode-pool/antigravity/report"
import type * as AgySource from "@dotfiles/opencode-pool/antigravity/source"
import * as AgyWiring from "@dotfiles/opencode-pool/antigravity/wiring"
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

/** What the live Antigravity root needs of the host: its files and paths, as the fork's plugin host provides them. */
export type AntigravityHost = FileSystem.FileSystem | Path.Path

/** The live root: one authority per state file in the process (`AgyLive.poolSource`), Google over fetch. */
export const liveAntigravity: AntigravityRoot<AntigravityHost> = (option, fleet) =>
  AgyLive.poolSource(option, fleet).pipe(Effect.provide(FetchHttpClient.layer))

const decodeAgyRpc = Schema.decodeUnknownOption(AgyWiring.RpcInput)
const decodeAgyLines = Schema.decodeUnknownOption(AcpAgentLines)
const decodeAgyAccounts = Schema.decodeUnknownOption(AcpAgentAccounts)
const decodeOption = Schema.decodeUnknownSync(OPTION_FIELDS.antigravity)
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
    const agyFleet: AgySource.FleetContext = fleet
    const agy = AgyWiring.wire(yield* AgyWiring.availability(root(Option.getOrElse(Option.fromUndefinedOr(decodeOption(option)), (): AgyLive.PoolOption => ({})), agyFleet)), agyWorkers)
    // The provider's peer report over this host's read authority (antigravity/report.ts): the record it sends its peers, the reader for theirs, and the status method of its id, passed through unread.
    const report = AgyReport.peerReport({
      report: agy.report,
      status: (input) => Effect.map(agy.rpc(Option.getOrUndefined(decodeAgyRpc(input))), (answer) => Schema.decodeUnknownSync(Schema.Json)(answer)),
    })
    return {
      report,
      // A status names Antigravity's quota too, as last read.
      pushText: agy.pushText,
      tools: { [AgyWiring.TOOL_NAME]: agy.tool },
      // The agy logins, in the same rows as the pools' accounts.
      status: Effect.map(agyAccounts, (accounts) => Object.fromEntries(Option.toArray(Option.filter(accounts, (some) => some.length > 0)).map((some) => [AGY_POOL, { accounts: some }]))),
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
} satisfies Side<AntigravityRoot<AntigravityHost>, never, never, unknown>
