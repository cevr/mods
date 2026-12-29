// The launch tests' three-host world (mac, workbox, third), shared by memory/launch.test.ts, memory/held-start.test.ts
// and ssh/peers.test.ts: configured from the catalog's PROVIDERS through provider/laws.ts `peerLaunchWorld`, so every
// paced provider in the catalog is covered without a hand-written list. `throughPoolPace` asks it as the orchestrator
// does: its PoolPace.reserveLaunch, with its own 25 s deadline, timed.
import { Clock, Context, Effect, Layer, Option } from "effect"
import { PROVIDERS } from "../provider/catalog.ts"
import { launchTargetsOf } from "../provider/domain.ts"
import { type PeerBehavior, peerLaunchWorld } from "../provider/laws.ts"
import { Peers } from "../service.ts"
import * as SshPeers from "../ssh/peers.ts"
import * as PoolPaceLive from "../../orchestrate/opencode/pool-pace.ts"
import { PoolPace } from "../../orchestrate/service.ts"

export const NOW = Date.parse("2026-11-25T19:00:00Z")
/** Every catalog provider whose starts go through the launch agreement, as its primary integration and a sample model. */
export const PACED_TARGETS = launchTargetsOf(PROVIDERS)
export type Third = PeerBehavior
/** The times the launching host asked "third" (a lease ask or a report), whatever came back. */
export const asked = { third: 0 }

export const silentPeerWorld = (third: Third, now = NOW, via = Option.none<Peers["Service"]>()) =>
  Effect.gen(function* () {
    asked.third = 0
    const world = yield* peerLaunchWorld(PROVIDERS, third, now, via, Effect.sync(() => { asked.third += 1 }))
    /** Each host's pool, by name: a case that asks one of them as a peer would. */
    return Object.assign(world.launch, { pools: world.pools })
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
