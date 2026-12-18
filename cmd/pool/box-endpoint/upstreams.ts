// Where a box's request goes upstream, by the pool's provider id: only the providers served to boxes now
// (mods/pool/box-endpoint.ts SERVED_PROVIDERS); any other is refused by name. And a grant as the command prints it.
import { Option, Schema } from "effect"
import { BOX_PROVIDER, CONFIG_FILE, TOKEN_FILE } from "@dotfiles/opencode-box/endpoint"
import type { BoxGrant } from "@dotfiles/opencode-pool/box-endpoint"
import { HOSTS } from "../hosts.ts"

const ServesBoxes = Schema.Struct({ boxUpstream: Schema.String })
const boxUpstreamOf = (side: (typeof HOSTS)[number]): Option.Option<string> =>
  Option.map(Schema.decodeUnknownOption(ServesBoxes)(side), (serves) => serves.boxUpstream)

/** The models a box's config lists for a provider served to boxes: those the pool's data prices. */
export const boxModels = (providerID: string): ReadonlyArray<string> =>
  HOSTS.flatMap((side) => Option.match(Option.liftPredicate(side, (each) => each.provider.integrations.includes(providerID) && Option.isSome(boxUpstreamOf(each))), {
    onNone: () => [],
    onSome: (served) => Option.match(Option.fromUndefinedOr(served.provider.models), { onNone: () => [], onSome: (models) => Object.keys(models.prices) }),
  }))

/** Each provider a host side serves to boxes, by its id: where its requests go upstream. */
export const BOX_UPSTREAMS: ReadonlyMap<string, string> = new Map(
  HOSTS.flatMap((side): ReadonlyArray<readonly [string, string]> =>
    Option.match(boxUpstreamOf(side), { onNone: () => [], onSome: (base) => side.provider.integrations.map((id) => [id, base] as const) })),
)

const ModelOf = Schema.fromJsonString(Schema.Struct({ model: Schema.String }))

/** The model a request body names; "unknown" for a body that names none. */
export const boxModelOf = (body: Uint8Array): string =>
  Option.match(Schema.decodeUnknownOption(ModelOf)(new TextDecoder().decode(body)), { onNone: () => "unknown", onSome: (read) => read.model })

/** A grant as the command prints it: ports, files in the box, the provider id to pass to `opencode run`. Never its token. */
export const grantJson = (box: string, held: Option.Option<{ readonly grant: BoxGrant }>) => ({
  box,
  ...Option.match(held, {
    onNone: () => ({}),
    onSome: ({ grant }) => ({ session: grant.session, provider: grant.provider, homePort: grant.homePort, boxPort: grant.boxPort, baseURL: `http://127.0.0.1:${grant.boxPort}/v1` }),
  }),
  tokenFile: TOKEN_FILE,
  configFile: CONFIG_FILE,
  providerID: BOX_PROVIDER,
  run: `OPENCODE_CONFIG=${CONFIG_FILE} opencode run -m ${BOX_PROVIDER}/<model> <message>`,
})

export const decodeBoxOpen = Schema.decodeUnknownOption(Schema.Struct({ box: Schema.String, session: Schema.String, provider: Schema.optionalKey(Schema.String) }))
export const decodeBoxClose = Schema.decodeUnknownOption(Schema.Struct({ box: Schema.String }))
