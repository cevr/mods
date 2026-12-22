// The box endpoint's composition: the endpoint (mods/pool/box-endpoint.ts) over the pool's own request path, with a
// loopback listener per grant, and the box side (mods/box/endpoint.ts) over the ssh seams. Built once per plugin
// copy; when the plugin's scope closes (the server stops) every grant ends: forwards, keys and tokens.
import { Context, Effect, FileSystem, Layer, Option, Path, Scope } from "effect"
import { SecureRandom } from "effect/crypto"
import { ChildProcessSpawner } from "effect/process"
import { BoxModels, layer as boxModelsLayer, type BoxModelsService, type Keys, type Tunnel } from "@dotfiles/opencode-box/endpoint"
import { type Instabox, InstaboxFailure } from "@dotfiles/opencode-box/instabox"
import {
  BoxEndpoint,
  layer as endpointLayer,
  type BoxEndpointService,
  type Listener,
  type PoolPath,
  type StartedSessions,
  type UpstreamFailed,
} from "@dotfiles/opencode-pool/box-endpoint"
import { bunListener, sendUpstream } from "./listen.ts"
import type { BoxSigner } from "../host.ts"
import { BOX_DEFAULT_PROVIDERS, BOX_UPSTREAMS, boxModels, boxNpm, boxSignerOf } from "./upstreams.ts"
import { sshSeams } from "./ssh.ts"

export interface BoxServices {
  readonly endpoint: BoxEndpointService
  readonly models: BoxModelsService
}

/** What the box endpoint reaches outside the pool: the live ones in OpenCode (`LIVE_BOX`), memory and fakes in a test. */
export interface BoxComposition {
  /** The home loopback listener a grant's port opens on. */
  readonly listener: Listener
  /** The box side's seams: instabox, the box's ssh key and its forward. */
  readonly seams: (endpoint: BoxEndpointService) => Effect.Effect<{ readonly instabox: Instabox; readonly keys: Keys; readonly tunnel: Tunnel }, Error, Scope.Scope>
  /** A box's request as the pool signed it, sent upstream; the box's abort (`signal`) cancels it. */
  readonly send: (request: Request, body: Uint8Array, signal: AbortSignal) => Effect.Effect<Response, UpstreamFailed>
  /** The signer of a provider its own auth plugin signs (its side's `boxSigner`); none for one the pool signs itself. */
  readonly signer: (providerID: string) => Option.Option<BoxSigner>
}

/**
 * `use` on the files and processes OpenCode gives a server plugin (`Plugin.Environment`); the plugin ships none of its
 * own. Read as options, so a host without them (the simulated world) still loads the pool, and its boxes are refused.
 */
const onHost = <A, R>(use: Effect.Effect<A, Error, R>) =>
  Effect.gen(function* () {
    const fs = yield* Effect.serviceOption(FileSystem.FileSystem)
    const path = yield* Effect.serviceOption(Path.Path)
    const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner)
    const host = Option.map(Option.all({ fs, path, spawner }), (given) =>
      Context.make(FileSystem.FileSystem, given.fs).pipe(Context.add(Path.Path, given.path), Context.add(ChildProcessSpawner.ChildProcessSpawner, given.spawner)))
    if (Option.isNone(host)) return yield* new InstaboxFailure({ kind: "exec-failed", message: "this host gives plugins no files or processes" })
    return yield* Effect.provideContext(use, host.value)
  })

/** The live composition: a Bun listener, ssh and the instabox CLI, the platform's HTTP client, the host sides' signers. */
export const LIVE_BOX: BoxComposition = {
  listener: bunListener,
  seams: () => onHost(sshSeams),
  send: sendUpstream,
  signer: boxSignerOf,
}

/** The endpoint and the box side, in `scope`: closing it ends every grant. */
export const boxServices = (pool: PoolPath, started: StartedSessions, scope: Scope.Scope, box: BoxComposition = LIVE_BOX) =>
  Effect.gen(function* () {
    const endpointLive = endpointLayer(pool, started, {
      listener: box.listener,
      randomBytes: Effect.sync(() => SecureRandom.randomBytesUnsafe(24)),
      providers: [...BOX_UPSTREAMS.keys()],
      defaults: BOX_DEFAULT_PROVIDERS,
    })
    const endpointContext = yield* Layer.build(endpointLive).pipe(Scope.provide(scope))
    const endpoint = Context.get(endpointContext, BoxEndpoint)
    const seams = yield* box.seams(endpoint).pipe(Scope.provide(scope))
    const modelsContext = yield* Layer.build(Layer.provide(boxModelsLayer(seams.instabox, { ...seams, models: boxModels, npm: boxNpm }), Layer.succeedContext(endpointContext))).pipe(Scope.provide(scope))
    const services: BoxServices = { endpoint, models: Context.get(modelsContext, BoxModels) }
    yield* Scope.addFinalizer(scope, services.models.restartHome().pipe(Effect.ignore))
    return services
  })
