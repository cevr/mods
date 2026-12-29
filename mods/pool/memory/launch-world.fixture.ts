// The launch tests' three-host world (mac, workbox, third), shared by memory/launch.test.ts and ssh/peers.test.ts:
// the mac launches; its view of "third" is altered as a case asks (silent, refusing, skewed, legacy) or goes through
// a given Peers (the SSH peers layer, the real path). `throughPoolPace` asks it as the orchestrator does: its
// PoolPace.reserveLaunch, with its own 25 s deadline, timed.
import { Clock, Context, Effect, Layer, Match, Option } from "effect"
import { PoolId } from "../account-pool.ts"
import * as Model from "../model.ts"
import * as Lease from "../lease.ts"
import { Peers, PeerUnreachable } from "../service.ts"
import * as SshPeers from "../ssh/peers.ts"
import * as PoolPaceLive from "../../orchestrate/opencode/pool-pace.ts"
import { PoolPace } from "../../orchestrate/service.ts"
import * as Fleet from "./fleet.ts"
import * as Ledger from "./ledger.ts"
import * as Logins from "./logins.ts"
import * as Owner from "./owner.ts"
import * as Quota from "./quota.ts"
import * as Resets from "./resets.ts"

export const NOW = Date.parse("2026-11-25T19:00:00Z")
const HOUR = 3_600_000
const WEEK = 7 * 24 * 3_600_000
const ANTHROPIC = PoolId.make("anthropic")
export const OPENAI = PoolId.make("openai")
export const GO = PoolId.make("opencode-go")
export type Third = "agrees" | "silent" | "hangs" | "refuses" | "skewed" | "legacy"
/** The times the launching host asked "third" (a lease ask or a report), whatever came back. */
export const asked = { third: 0 }
export const silentPeerWorld = (third: Third, now = NOW, via = Option.none<Peers["Service"]>()) => Effect.gen(function* () {
  asked.third = 0
  const pools = new Map<string, Model.Pool["Service"]>()
  const boot = (host: string, names: ReadonlyArray<string>) => Effect.gen(function* () {
    const unreachable = (name: string, message: string) => new PeerUnreachable({ peer: name, message })
    const other = (name: string) => Option.match(Option.fromNullishOr(pools.get(name)), { onNone: () => Effect.fail(unreachable(name, "not a peer")), onSome: Effect.succeed })
    // Only the launching host's view of "third" is altered; the other peer always answers as itself.
    const altered = (name: string) => host === "mac" && name === "third"
    const network = Layer.succeed(Peers, Peers.of({
      names,
      report: (name) => Effect.gen(function* () {
        if (altered(name)) asked.third += 1
        // A peer whose ssh connects and never answers: the ssh layer's own timeout (TIMEOUT_MS, 15 s) is its only end.
        if (altered(name) && third === "hangs") return yield* Effect.flatMap(Effect.sleep("15 seconds"), () => unreachable(name, "no answer in 15s"))
        if (altered(name) && Option.isSome(via)) return yield* via.value.report(name)
        if (altered(name) && third === "silent") return yield* unreachable(name, "no answer in 15s")
        const report = yield* Effect.flatMap(other(name), (pool) => pool.report)
        if (!altered(name)) return report
        if (third === "skewed") return { ...report, at: report.at - 10 * 60_000 }
        if (third === "legacy") { const { launchProtocol: _version, ...old } = report; return old }
        return report
      }),
      lease: (name, message) => Effect.gen(function* () {
        if (altered(name) && message._tag === "Ask") asked.third += 1
        if (altered(name) && third === "hangs") return yield* Effect.never
        if (altered(name) && Option.isSome(via)) return yield* via.value.lease(name, message)
        if (altered(name) && third === "silent") return yield* unreachable(name, "no answer in 15s")
        if (altered(name) && third === "refuses" && message._tag === "Ask") return { granted: false, reason: "it lent the lease to another host" }
        return yield* Effect.flatMap(other(name), (pool) => pool.lease(message))
      }),
      push: (name) => Effect.fail(unreachable(name, "takes no pushes")),
    }))
    const reading = { at: now, windows: [{ name: "5h", utilization: 0.1, resetAt: now + HOUR }, { name: "7d", utilization: 0.044, resetAt: now + WEEK }] }
    const externals = Layer.mergeAll(
      network, Layer.succeed(Lease.Leases, Lease.make({ quietMs: 0 })),
      Logins.layer({ connections: new Map([
        [ANTHROPIC, [{ type: "credential", method: "oauth", id: "a", label: "Claude" }]],
        [OPENAI, [{ type: "credential", method: "oauth", id: "o", label: "Codex" }]],
        [GO, [{ type: "credential", method: "key", id: "g", label: "Go" }]],
      ]), marks: [] }, () => [], (pool) => Match.value(pool).pipe(Match.when(GO, () => "key" as const), Match.orElse(() => "oauth" as const))),
      Quota.layer(new Map([
        [ANTHROPIC, new Map([["a", reading]])],
        [OPENAI, new Map([["o", reading]])],
        [GO, new Map([["g", reading]])],
      ]), new Map()),
      Ledger.layer(), Fleet.layer(new Map()), Resets.layer(), Owner.layer(Owner.empty()),
    )
    const services = yield* Layer.build(Model.layer({ cacheLifeMs: HOUR, providers: { anthropic: ANTHROPIC, "opencode-go": GO }, paced: { openai: OPENAI }, fleet: { ...Model.DEFAULT_FLEET, host } }).pipe(Layer.provide(externals)))
    const pool = Context.get(services, Model.Pool)
    pools.set(host, pool)
    return pool
  })
  yield* boot("workbox", ["mac", "third"])
  yield* boot("third", ["mac", "workbox"])
  const mac = yield* boot("mac", ["workbox", "third"])
  const launch = (providerID: string, model: string, launchID = "one", retry = false) =>
    mac.reserveLaunch({ providerID, model, sessionID: "parent", launchID: `${providerID}-${launchID}`, retry })
  /** Each host's pool, by name: a case that asks one of them as a peer would. */
  return Object.assign(launch, { pools })
})


// The third peer through the SSH peers layer, running `command` as `ssh <peer> bun run -` would.
export const sshThird = (command: ReadonlyArray<string>) => Layer.build(SshPeers.layer([{ name: "third", ssh: "unused", command }])).pipe(Effect.map((services) => Context.get(services, Peers)))
export const throughPoolPace = (third: Peers["Service"], providerID: string, model: string) => Effect.gen(function* () {
  const launch = yield* silentPeerWorld("agrees", yield* Clock.currentTimeMillis, Option.some(third))
  const reserve: PoolPaceLive.Reserve = (input) => launch(input.providerID, input.model)
  const services = yield* Layer.build(PoolPaceLive.layer(() => Effect.void, () => Effect.void, Option.some(reserve)))
  const started = yield* Clock.currentTimeMillis
  const reply = yield* Context.get(services, PoolPace).reserveLaunch(providerID, `${providerID}/${model}`, "parent", "one")
  return { reply, ms: (yield* Clock.currentTimeMillis) - started }
})

