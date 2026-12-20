// Every provider of this host, in one place: one line per provider's folder.
// `Providers` is built from their folders and the configuration's bindings as
// `bind` resolves them (a binding wins over a provider's default; a default two
// providers share is a clash until a binding settles it), one service for each
// bound integration. The core reads providers only through it.
import { Context, Effect, Layer, Match, Option, Result } from "effect"
import { PoolId } from "../account-pool.ts"
import * as Anthropic from "../anthropic/provider.ts"
import { SIGN_IN_SOURCE as ANTHROPIC_SIGN_IN } from "../anthropic/sign-in.ts"
import * as Antigravity from "../antigravity/provider.ts"
import { SIGN_IN_SOURCE as ANTIGRAVITY_SIGN_IN } from "../antigravity/sign-in.ts"
import { SIGN_IN_SOURCE as PLAN_SIGN_IN } from "../antigravity/plan-sign-in.ts"
import * as ChatGPT from "../chatgpt/provider.ts"
import * as Go from "../go/provider.ts"
import { SIGN_IN_SOURCE as GO_SIGN_IN } from "../go/sign-in.ts"
import type { SignInSource } from "../sign-in-page.ts"
import type { Logins, Quota } from "../service.ts"
import { type Bindings, bind, type Provider } from "./domain.ts"
import { type Folder, PoolProvider, Providers } from "./service.ts"

/** What the providers' Layers need of the host. */
export type Host = Logins | Quota | Antigravity.Sources

/** A provider's folder over the pool of an integration. */
const pooled = (folder: { readonly provider: Provider; readonly layerOf: (pool: PoolId) => Layer.Layer<PoolProvider, never, Logins | Quota> }): Folder<never, Host> => ({
  provider: folder.provider,
  layerOf: (integration) => folder.layerOf(PoolId.make(integration)),
})

/** Each provider's folder: its data and its Layer over an integration. */
export const FOLDERS: ReadonlyArray<Folder<never, Host>> = [
  pooled(Anthropic),
  pooled(ChatGPT),
  { provider: Antigravity.provider, layerOf: () => Antigravity.layer },
  pooled(Go),
]

/**
 * The providers a pool paces by their own meter, read through a quota source of
 * the provider's (provider/source.ts): the configuration's default for a paced
 * integration none of them claims is the first.
 */
const METERED: readonly [Provider, ...Array<Provider>] = [ChatGPT.provider, Go.provider]

/** The provider whose meter a paced integration reads: the metered provider that defaults to it, else the first. */
export const pacedProviderOf = (integrationID: string): Provider =>
  Option.getOrElse(Option.fromUndefinedOr(METERED.find((provider) => provider.integrations.includes(integrationID))), () => METERED[0])

/** Whose sign-in a paced-only pool's logins are, as its renew line names it. */
export const signInOf = (integrationID: string): string => pacedProviderOf(integrationID).name

/** The connection method a paced integration's logins are. */
export const loginMethodOf = (integrationID: string): "key" | "oauth" =>
  Match.value(pacedProviderOf(integrationID).login).pipe(Match.when("key", (): "key" | "oauth" => "key"), Match.orElse((): "key" | "oauth" => "oauth"))

/** Whether a paced pool holds rate-limit resets the pool can claim. */
export const holdsResets = (integrationID: string): boolean => pacedProviderOf(integrationID).resets

/** Every provider's data, in the registry's order. */
export const PROVIDERS: ReadonlyArray<Provider> = FOLDERS.map((folder) => folder.provider)

/** Each provider's registered sign-in sources, in the registry's order. */
export const SIGN_IN_SOURCES: ReadonlyArray<SignInSource> = [ANTHROPIC_SIGN_IN, GO_SIGN_IN, ANTIGRAVITY_SIGN_IN, PLAN_SIGN_IN]

/** The provider whose accounts an integration's logins are, among `providers`, under `bindings`: none for one nobody binds or defaults to, or a clash. */
export const providerOf = (providers: ReadonlyArray<Provider>, integrationID: string, bindings: Bindings = {}): Option.Option<Provider> =>
  Result.match(bind(providers, bindings), {
    onFailure: () => Option.none(),
    onSuccess: (bound) =>
      Option.flatMap(Option.fromUndefinedOr(bound.find(([integration]) => integration === integrationID)), ([, id]) =>
        Option.fromUndefinedOr(providers.find((provider) => provider.id === id)),
      ),
  })

/** `Providers` of `folders` under `bindings`: one service for each integration `bind` gives a provider, else `ProvidersClash`. */
export const layerOf = <E, R>(folders: ReadonlyArray<Folder<E, R>>, bindings: Bindings = {}) =>
  Layer.effect(
    Providers,
    Effect.gen(function* () {
      const bound = yield* Effect.fromResult(bind(folders.map((folder) => folder.provider), bindings))
      const services = yield* Effect.forEach(bound, ([integration, id]) =>
        Effect.map(Layer.build(Option.getOrThrow(Option.fromUndefinedOr(folders.find((folder) => folder.provider.id === id))).layerOf(integration)), (context) => ({
          integration,
          service: Context.get(context, PoolProvider),
        })),
      )
      return Providers.of({
        all: services.map((each) => each.service),
        byId: (id) => Option.map(Option.fromUndefinedOr(services.find((each) => each.service.provider.id === id)), (each) => each.service),
        ofIntegration: (integrationID) => Option.map(Option.fromUndefinedOr(services.find((each) => each.integration === integrationID)), (each) => each.service),
      })
    }),
  )

/** Every provider of the registry under the configuration's `bindings`, over what their Layers need of the host. */
export const layer = (bindings: Bindings = {}) => layerOf(FOLDERS, bindings)
