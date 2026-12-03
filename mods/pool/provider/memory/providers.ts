// Every provider of a host, held in memory: built from providers' folders and
// the configuration's bindings as `bind` resolves them, one service for each
// bound integration. The Providers laws and the model's tests run on it.
import { Context, Effect, Layer, Option } from "effect"
import { type Bindings, bind, type ProviderId } from "../domain.ts"
import { type Folder, PoolProvider, Providers } from "../service.ts"

export const layer = <E, R>(folders: ReadonlyArray<Folder<E, R>>, bindings: Bindings = {}) =>
  Layer.effect(
    Providers,
    Effect.gen(function* () {
      const bound = yield* Effect.fromResult(bind(folders.map((folder) => folder.provider), bindings))
      const folderOf = (id: ProviderId) => Option.fromUndefinedOr(folders.find((folder) => folder.provider.id === id))
      const services = yield* Effect.forEach(bound, ([integration, id]) =>
        Effect.map(Layer.build(Option.getOrThrow(folderOf(id)).layerOf(integration)), (context) => ({ integration, service: Context.get(context, PoolProvider) })),
      )
      return Providers.of({
        all: services.map((each) => each.service),
        byId: (id) => Option.map(Option.fromUndefinedOr(services.find((each) => each.service.provider.id === id)), (each) => each.service),
        ofIntegration: (integrationID) => Option.map(Option.fromUndefinedOr(services.find((each) => each.integration === integrationID)), (each) => each.service),
      })
    }),
  )
