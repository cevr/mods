// The box endpoint's composition: the endpoint (mods/pool/box-endpoint.ts) over the pool's own request path, with a
// Bun loopback listener per grant, and the box side (mods/box/endpoint.ts) over the ssh seams. Built once per plugin
// copy; when the plugin's scope closes (the server stops) every grant ends: forwards, keys and tokens.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Context, Effect, Layer, Scope } from "effect"
import { SecureRandom } from "effect/crypto"
import { BoxModels, layer as boxModelsLayer, type BoxModelsService } from "@dotfiles/opencode-box/endpoint"
import { BoxEndpoint, layer as endpointLayer, type BoxEndpointService, type PoolPath, type StartedSessions } from "@dotfiles/opencode-pool/box-endpoint"
import { bunListener } from "./listen.ts"
import { BOX_UPSTREAMS, boxModels } from "./upstreams.ts"
import { sshSeams } from "./ssh.ts"

export interface BoxServices {
  readonly endpoint: BoxEndpointService
  readonly models: BoxModelsService
}

/** The endpoint and the box side, in `scope`: closing it ends every grant. */
export const boxServices = (pool: PoolPath, started: StartedSessions, scope: Scope.Scope) =>
  Effect.gen(function* () {
    const seams = yield* sshSeams.pipe(Scope.provide(scope))
    const endpointLive = endpointLayer(pool, started, {
      listener: bunListener,
      randomBytes: Effect.sync(() => SecureRandom.randomBytesUnsafe(24)),
      providers: [...BOX_UPSTREAMS.keys()],
    })
    const endpointContext = yield* Layer.build(endpointLive).pipe(Scope.provide(scope))
    const modelsContext = yield* Layer.build(Layer.provide(boxModelsLayer(seams.instabox, { ...seams, models: boxModels }), Layer.succeedContext(endpointContext))).pipe(Scope.provide(scope))
    const services: BoxServices = {
      endpoint: Context.get(endpointContext, BoxEndpoint),
      models: Context.get(modelsContext, BoxModels),
    }
    yield* Scope.addFinalizer(scope, services.models.restartHome().pipe(Effect.ignore))
    return services
  }).pipe(Effect.provide(BunServices.layer))
