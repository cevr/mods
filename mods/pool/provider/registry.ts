// Every provider of this host, in one place: one line per provider's folder.
// `Providers` is built from their Layers, each an integration's alone; the core
// reads providers only through it. Nothing reads it yet.
import { Context, Effect, Layer, Option } from "effect"
import * as Anthropic from "../anthropic/provider.ts"
import * as Antigravity from "../antigravity/provider.ts"
import * as ChatGPT from "../chatgpt/provider.ts"
import * as Go from "../go/provider.ts"
import type { Logins, Quota } from "../service.ts"
import type { Provider } from "./domain.ts"
import { PoolProvider, Providers } from "./service.ts"

/** Each provider's folder: its data and its Layer. */
export const FOLDERS = [Anthropic, ChatGPT, Antigravity, Go] as const

/** Every provider's data, in the registry's order. */
export const PROVIDERS: ReadonlyArray<Provider> = FOLDERS.map((folder) => folder.provider)

/** Two providers that claim one id or one integration: the registry cannot say whose it is. */
export const clashes = (providers: ReadonlyArray<Provider>): ReadonlyArray<string> => {
  const ids = providers.map((provider) => provider.id)
  const integrations = providers.flatMap((provider) => provider.integrations)
  return [...ids.filter((id, index) => ids.indexOf(id) !== index), ...integrations.filter((name, index) => integrations.indexOf(name) !== index)]
}

/** The provider whose accounts an integration's logins are, among `providers`. */
export const providerOf = (providers: ReadonlyArray<Provider>, integrationID: string): Option.Option<Provider> =>
  Option.fromUndefinedOr(providers.find((provider) => provider.integrations.includes(integrationID)))

/** `Providers` over providers built apart: by id and by integration. */
export const make = (all: ReadonlyArray<PoolProvider["Service"]>): Providers["Service"] =>
  Providers.of({
    all,
    byId: (id) => Option.fromUndefinedOr(all.find((each) => each.provider.id === id)),
    ofIntegration: (integrationID) => Option.fromUndefinedOr(all.find((each) => each.provider.integrations.includes(integrationID))),
  })

/** `make`, unless two of them claim one id or integration: a defect of the registry. */
const checked = (all: ReadonlyArray<PoolProvider["Service"]>) =>
  Option.match(Option.liftPredicate(clashes(all.map((each) => each.provider)), (clashed) => clashed.length > 0), {
    onNone: () => Effect.succeed(make(all)),
    onSome: (clashed) => Effect.die(`providers clash on ${clashed.join(", ")}`),
  })

/** `Providers` of the Layers given, each built on its own. */
export const layerOf = <E, R>(layers: ReadonlyArray<Layer.Layer<PoolProvider, E, R>>) =>
  Layer.effect(
    Providers,
    Effect.flatMap(
      Effect.forEach(layers, (layer) => Effect.map(Layer.build(layer), (context) => Context.get(context, PoolProvider))),
      checked,
    ),
  )

/** Every provider of the registry, over what their Layers need of the host. */
export const layer = layerOf<never, Logins | Quota | Antigravity.Sources>(FOLDERS.map((folder) => folder.layer))
