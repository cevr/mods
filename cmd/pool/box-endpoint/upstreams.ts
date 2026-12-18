// Where a box's request goes upstream, by the pool's provider id: only the providers served to boxes now
// (mods/pool/box-endpoint.ts SERVED_PROVIDERS); any other is refused by name. And a grant as the command prints it.
import { Option, Schema } from "effect"
import { BOX_PROVIDER, CONFIG_FILE, TOKEN_FILE } from "@dotfiles/opencode-box/endpoint"
import type { BoxGrant } from "@dotfiles/opencode-pool/box-endpoint"

export const BOX_UPSTREAMS: ReadonlyMap<string, string> = new Map([["opencode-go", "https://opencode.ai/zen/go/v1"]])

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
