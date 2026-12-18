// Where a box's request goes upstream, by the pool's provider id: only the providers a host side serves to boxes
// (its `boxUpstream`); any other is refused by name. The client package a box reaches each with, the providers a grant
// names when its caller names none, and a grant as the command prints it.
import { Option, Predicate, Schema } from "effect"
import { boxBaseURL, boxProviderID, CONFIG_FILE, DEFAULT_NPM, TOKEN_FILE } from "@dotfiles/opencode-box/endpoint"
import type { BoxGrant } from "@dotfiles/opencode-pool/box-endpoint"
import type { BoxPrepare, BoxSigner } from "../host.ts"
import { HOSTS } from "../hosts.ts"

const ServesBoxes = Schema.Struct({
  boxUpstream: Schema.String,
  boxNpm: Schema.optionalKey(Schema.String),
  boxDefault: Schema.optionalKey(Schema.Boolean),
  boxHeaders: Schema.optionalKey(Schema.Array(Schema.String)),
  boxKeyHeader: Schema.optionalKey(Schema.String),
})
const servesOf = (side: (typeof HOSTS)[number]) => Schema.decodeUnknownOption(ServesBoxes)(side)
const sideServing = (providerID: string) =>
  Option.fromUndefinedOr(HOSTS.find((side) => side.provider.integrations.includes(providerID) && Option.isSome(servesOf(side))))

/** The models a box's config lists for a provider served to boxes: those the pool's data prices. */
export const boxModels = (providerID: string): ReadonlyArray<string> =>
  Option.match(sideServing(providerID), {
    onNone: () => [],
    onSome: (served) => Option.match(Option.fromUndefinedOr(served.provider.models), { onNone: () => [], onSome: (models) => Object.keys(models.prices) }),
  })

/** The client package a box's OpenCode reaches a provider with, in that provider's wire format. */
export const boxNpm = (providerID: string): string =>
  Option.getOrElse(Option.flatMap(Option.flatMap(sideServing(providerID), servesOf), (serves) => Option.fromUndefinedOr(serves.boxNpm)), () => DEFAULT_NPM)

/** Each provider a host side serves to boxes, by its id: where its requests go upstream. */
export const BOX_UPSTREAMS: ReadonlyMap<string, string> = new Map(
  HOSTS.flatMap((side): ReadonlyArray<readonly [string, string]> =>
    Option.match(servesOf(side), { onNone: () => [], onSome: (serves) => side.provider.integrations.map((id) => [id, serves.boxUpstream] as const) })),
)

/** The providers a grant names when its caller names none: those whose side says so, as every grant named before grants named more. */
export const BOX_DEFAULT_PROVIDERS: ReadonlyArray<string> = HOSTS.flatMap((side) =>
  Option.match(Option.filter(servesOf(side), (serves) => serves.boxDefault === true), { onNone: () => [], onSome: () => side.provider.integrations }))

/** The request headers the served providers' wires read that pass from a box upstream (never a key). */
export const BOX_HEADERS: ReadonlyArray<string> = [...new Set(HOSTS.flatMap((side) =>
  Option.match(servesOf(side), { onNone: () => [], onSome: (serves) => Option.getOrElse(Option.fromUndefinedOr(serves.boxHeaders), () => []) })))]

/** The headers a served provider's box client sends its key in, besides Authorization: the box token rides there. */
export const BOX_KEY_HEADERS: ReadonlyArray<string> = [...new Set(HOSTS.flatMap((side) =>
  Option.match(servesOf(side), { onNone: () => [], onSome: (serves) => Option.toArray(Option.fromUndefinedOr(serves.boxKeyHeader)) })))]

const isSigner = (value: unknown): value is BoxSigner => Predicate.hasProperty(value, "send") && Predicate.isFunction(value.send)

/** The signer of a provider its own auth plugin signs, from its side: none for a provider the pool signs itself. */
export const boxSignerOf = (providerID: string): Option.Option<BoxSigner> =>
  Option.flatMap(sideServing(providerID), (side) => Option.filter(Option.fromUndefinedOr(Object.getOwnPropertyDescriptor(side, "boxSigner")?.value), isSigner))

const isPrepare = (value: unknown): value is BoxPrepare => Predicate.isFunction(value)

/** How a box's request of a provider the pool signs itself is prepared at home, from its side: none leaves it as the box sent it. */
export const boxPrepareOf = (providerID: string): Option.Option<BoxPrepare> =>
  Option.flatMap(sideServing(providerID), (side) => Option.filter(Option.fromUndefinedOr(Object.getOwnPropertyDescriptor(side, "boxPrepare")?.value), isPrepare))

const ModelOf = Schema.fromJsonString(Schema.Struct({ model: Schema.String }))

/** The model a request body names; "unknown" for a body that names none. */
export const boxModelOf = (body: Uint8Array): string =>
  Option.match(Schema.decodeUnknownOption(ModelOf)(new TextDecoder().decode(body)), { onNone: () => "unknown", onSome: (read) => read.model })

/** A grant as the command prints it: ports, files in the box, the provider id to pass to `opencode run` for each. Never its token. */
export const grantJson = (box: string, held: Option.Option<{ readonly grant: BoxGrant }>) => ({
  box,
  ...Option.match(held, {
    onNone: () => ({}),
    onSome: ({ grant }) => ({
      session: grant.session,
      providers: grant.providers,
      homePort: grant.homePort,
      boxPort: grant.boxPort,
      baseURL: boxBaseURL(grant.boxPort, grant.providers, grant.providers[0] ?? ""),
      providerIDs: Object.fromEntries(grant.providers.map((provider) => [provider, boxProviderID(grant.providers, provider)])),
    }),
  }),
  tokenFile: TOKEN_FILE,
  configFile: CONFIG_FILE,
  run: `OPENCODE_CONFIG=${CONFIG_FILE} opencode run -m <providerID>/<model> <message>`,
})

const Providers = Schema.optionalKey(Schema.Array(Schema.String))
export const decodeBoxOpen = Schema.decodeUnknownOption(Schema.Struct({ box: Schema.String, session: Schema.String, provider: Schema.optionalKey(Schema.String), providers: Providers }))
export const decodeBoxClose = Schema.decodeUnknownOption(Schema.Struct({ box: Schema.String }))
