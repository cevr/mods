// The box side of the pool endpoint (mods/pool/box-endpoint.ts): what a box is given to reach models, and the
// home's duty to carry its requests. The transport is the home's own ssh connection to the box: instabox's ssh
// gateway refuses remote forwards (tcpip-forward), so the home opens a direct-tcpip channel through the gateway to
// the box's own sshd (127.0.0.1:22 in the box), signs in there with a key it minted for this box, and holds
// -R 127.0.0.1:<boxPort>:127.0.0.1:<homePort> on that connection. The box's provider base URL is
// http://127.0.0.1:<boxPort>/v1. Its only credential is the BoxToken, written to a file in the box; Secrets
// cross as NAMES only (instabox.ts SecretName), and no account credential is reachable from the box.
//
// Law: BoxEndpoint.tla, endpoint.test.ts. The ssh key and the forward are seams (Keys, Tunnel): the composition
// (cmd/pool/box-endpoint) gives the real ones over ssh, the laws fakes (endpoint.fake.ts).
import { Context, Effect, Layer, Match, Option, Ref, Schema } from "effect"
import { BoxEndpoint, type BoxGrant, providerPrefix } from "../pool/box-endpoint.ts"
import type { BoxName, Instabox, SecretName, SessionID } from "./instabox.ts"
import { BoxFailed, type BoxError } from "./service.ts"

/** Everything about models a box holds: a loopback URL, the path of its token file, Secret names. No value of an account. */
export interface BoxModelAccess {
  /** http://127.0.0.1:<boxPort>/v1: the grant's first provider; each other is below it at /<provider>. */
  readonly baseURL: string
  /** Where the BoxToken lives inside the box; the box's provider config reads it with {file:<path>}. */
  readonly tokenFile: string
  /** Org Secret NAMES the box may still select (never a model account's). */
  readonly secrets: ReadonlyArray<SecretName>
}

/** What the box sees when it makes a request: the endpoint's HTTP answer, or the forward is gone (connection refused). */
export type BoxSees =
  | { readonly kind: "http"; readonly status: number; readonly retryAfterMs?: number; readonly body: string }
  | { readonly kind: "connection-refused" }

export interface BoxRequest {
  /** The token the box presents, as text (a box may present anything); none for no Authorization header. */
  readonly token: Option.Option<string>
  readonly path: string
  readonly body: string
}

export interface BoxModelsService {
  /** At box start, after the box is ready: mint the grant, write the token file, hold the forward. */
  readonly open: (session: SessionID, box: BoxName, providers?: ReadonlyArray<string>) => Effect.Effect<BoxModelAccess, BoxError>
  /** At removal (hand-back, cancel, reap): revoke the token and drop the forward. */
  readonly close: (session: SessionID) => Effect.Effect<void, BoxError>
  /** A request made inside the box to its base URL, through the forward, as the box sees it. */
  readonly fromBox: (box: BoxName, request: BoxRequest) => Effect.Effect<BoxSees, BoxError>
  /** The token file's contents as written in the box (the test reads what the box can read). */
  readonly tokenIn: (box: BoxName) => Effect.Effect<string, BoxError>
  /** The home server restarts: forwards and tokens die with it. */
  readonly restartHome: () => Effect.Effect<void, BoxError>
  /** The grants held now, with their boxes. */
  readonly grants: () => Effect.Effect<ReadonlyArray<{ readonly box: BoxName; readonly grant: BoxGrant }>>
}

export class BoxModels extends Context.Service<BoxModels, BoxModelsService>()("dotfiles-opencode/box/BoxModels") {}

/** Where a box keeps its token and its provider config: a box path, read by the box's own OpenCode as {file:…}. */
export const BOX_DIR = "~/.config/opencode-box"
export const TOKEN_FILE = `${BOX_DIR}/token`
/** The provider config the prototype proved; run the box's OpenCode with OPENCODE_CONFIG pointing here. */
export const CONFIG_FILE = `${BOX_DIR}/opencode.json`
/** The provider id the box's config names for its grant's first provider: `opencode run -m home/<model>`. */
export const BOX_PROVIDER = "home"
/** The box client package of a provider whose side names none: an OpenAI-compatible one. */
export const DEFAULT_NPM = "@ai-sdk/openai-compatible"

/** The provider id the box's config names for `provider` of a grant: `home` for its first, `home-<provider>` for each other. */
export const boxProviderID = (providers: ReadonlyArray<string>, provider: string): string =>
  Match.value(providers[0] === provider).pipe(Match.when(true, () => BOX_PROVIDER), Match.orElse(() => `${BOX_PROVIDER}-${provider}`))

/** The box's base URL for `provider` of a grant: /v1 for its first, /v1/<provider> (providerPrefix) for each other. */
export const boxBaseURL = (boxPort: number, providers: ReadonlyArray<string>, provider: string): string =>
  `http://127.0.0.1:${boxPort}/v1${Match.value(providers[0] === provider).pipe(Match.when(true, () => ""), Match.orElse(() => providerPrefix(provider)))}`

/** One provider of the box's config: where its client package sends, in that provider's own wire format, and its models. */
export interface BoxProviderEntry {
  readonly id: string
  readonly provider: string
  readonly npm: string
  readonly baseURL: string
  readonly models: ReadonlyArray<string>
}

/**
 * The box's provider config: one provider per granted provider, each the home endpoint in its own wire format, each
 * keyed by the token file (its client sends it in that wire's own key header). Nothing else: no login of the home's.
 */
const encodeConfig = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
export const providerConfig = (entries: ReadonlyArray<BoxProviderEntry>): string =>
  `${encodeConfig({
    $schema: "https://opencode.ai/config.json",
    provider: Object.fromEntries(entries.map((entry) => [entry.id, {
      npm: entry.npm,
      name: `Home pool (${entry.provider})`,
      options: { baseURL: entry.baseURL, apiKey: `{file:${TOKEN_FILE}}` },
      models: Object.fromEntries(entry.models.map((model) => [model, { name: model }])),
    }])),
  })}\n`


/** Every endpoint key line a box holds ends with a tag of this prefix. */
export const TAG_PREFIX = "opencode-box-"

/** The tag on a box's authorized_keys line: one per session, so a new grant replaces an old one's line. */
export const keyTag = (session: SessionID): string => `${TAG_PREFIX}${session.replace(/[^A-Za-z0-9_-]/g, "_")}`

/** An ssh key the home made for one box: its public line (tagged), and how the home forgets it. */
export interface BoxKey {
  readonly publicKey: string
  readonly privateKeyPath: string
  readonly remove: Effect.Effect<void>
}

export interface Keys {
  readonly make: (tag: string) => Effect.Effect<BoxKey, BoxFailed>
}

/** A held forward: closing it ends its ssh connection, and the box's port with it. */
export interface Forward {
  readonly close: Effect.Effect<void>
}

export interface Tunnel {
  /** Hold -R 127.0.0.1:<boxPort>:127.0.0.1:<homePort> on an ssh connection to the box's own sshd, signed in with `key`. */
  readonly open: (box: BoxName, ports: { readonly boxPort: number; readonly homePort: number }, key: BoxKey) => Effect.Effect<Forward, BoxFailed>
  /** A request made inside the box to 127.0.0.1:<boxPort>, as the box sees it. */
  readonly request: (box: BoxName, boxPort: number, request: BoxRequest) => Effect.Effect<BoxSees, BoxFailed>
}

export interface Seams {
  readonly keys: Keys
  readonly tunnel: Tunnel
  /** The models a box's config lists for a provider (the pool's data); none listed when absent. */
  readonly models?: (provider: string) => ReadonlyArray<string>
  /** The box client package for a provider, in its wire format (its host side's); DEFAULT_NPM when absent. */
  readonly npm?: (provider: string) => string
}

interface Held {
  readonly box: BoxName
  readonly grant: BoxGrant
  readonly key: BoxKey
  readonly forward: Forward
}

const sh = (script: string): ReadonlyArray<string> => ["sh", "-c", script]

// A box has one grant, so a new one drops every tagged line (a dead home's included).
const dropTagged = `grep -v ' ${TAG_PREFIX}[^ ]*$' ~/.ssh/authorized_keys > ~/.ssh/authorized_keys.opencode-box; mv ~/.ssh/authorized_keys.opencode-box ~/.ssh/authorized_keys`
/** Keep every authorized_keys line but the endpoint's, then add stdin's line (the box's sshd reads the file). */
const installKey = () => sh(`umask 077; mkdir -p ~/.ssh; touch ~/.ssh/authorized_keys; ${dropTagged}; cat >> ~/.ssh/authorized_keys`)
const removeKey = () => sh(`touch ~/.ssh/authorized_keys; ${dropTagged}; rm -f ${TOKEN_FILE} ${CONFIG_FILE}`)
const writeFile = (path: string) => sh(`umask 077; mkdir -p ${BOX_DIR}; cat > ${path}`)

const failed = (what: string) => (cause: { readonly kind: string }) => new BoxFailed({ reason: `${what}: ${cause.kind}` })

/** The box side over one instabox seam, the home's endpoint and the ssh seams. */
export const layer = (instabox: Instabox, seams: Seams): Layer.Layer<BoxModels, never, BoxEndpoint> =>
  Layer.effect(BoxModels, Effect.gen(function* () {
    const endpoint = yield* BoxEndpoint
    const held = yield* Ref.make(new Map<BoxName, Held>())

    const exec = (box: BoxName, argv: ReadonlyArray<string>, what: string, stdin?: string) =>
      instabox.exec(box, argv, stdin).pipe(
        Effect.mapError(failed(what)),
        Effect.flatMap((result) => Match.value(result.exitCode).pipe(
          Match.when(0, () => Effect.succeed(result.stdout)),
          Match.orElse((code) => Effect.fail(new BoxFailed({ reason: `${what}: exit ${code}` }))),
        )),
      )

    const drop = (entry: Held) => Effect.gen(function* () {
      yield* Ref.update(held, (map) => { const next = new Map(map); next.delete(entry.box); return next })
      yield* entry.forward.close
      yield* endpoint.revoke(entry.grant.session).pipe(Effect.ignore)
      yield* exec(entry.box, removeKey(), "remove the box's key").pipe(Effect.ignore)
      yield* entry.key.remove
    })

    const bySession = (session: SessionID) =>
      Effect.map(Ref.get(held), (map) => Option.fromUndefinedOr([...map.values()].find((entry) => entry.grant.session === session)))

    const open = (session: SessionID, box: BoxName, providers?: ReadonlyArray<string>) => Effect.gen(function* () {
      for (const entry of Option.toArray(Option.fromUndefinedOr((yield* Ref.get(held)).get(box)))) yield* drop(entry)
      for (const entry of Option.toArray(yield* bySession(session))) yield* drop(entry)
      const grant = yield* endpoint.mint(session, providers).pipe(Effect.mapError((error) => new BoxFailed({ reason: `grant: ${error._tag}` })))
      const tag = keyTag(session)
      const baseURL = boxBaseURL(grant.boxPort, grant.providers, grant.providers[0] ?? "")
      const entries = grant.providers.map((provider): BoxProviderEntry => ({
        id: boxProviderID(grant.providers, provider),
        provider,
        npm: Option.getOrElse(Option.map(Option.fromUndefinedOr(seams.npm), (npm) => npm(provider)), () => DEFAULT_NPM),
        baseURL: boxBaseURL(grant.boxPort, grant.providers, provider),
        models: Option.getOrElse(Option.map(Option.fromUndefinedOr(seams.models), (models) => models(provider)), () => []),
      }))
      const key = yield* seams.keys.make(tag).pipe(Effect.onError(() => endpoint.revoke(session).pipe(Effect.ignore)))
      const undo = Effect.all([endpoint.revoke(session).pipe(Effect.ignore), exec(box, removeKey(), "remove the box's key").pipe(Effect.ignore), key.remove], { discard: true })
      const forward = yield* Effect.gen(function* () {
        yield* exec(box, installKey(), "install the box's key", `${key.publicKey.trim()}\n`)
        yield* exec(box, writeFile(TOKEN_FILE), "write the token file", grant.token)
        yield* exec(box, writeFile(CONFIG_FILE), "write the provider config", providerConfig(entries))
        return yield* seams.tunnel.open(box, { boxPort: grant.boxPort, homePort: grant.homePort }, key)
      }).pipe(Effect.onError(() => undo))
      yield* Ref.update(held, (map) => new Map([...map, [box, { box, grant, key, forward }]]))
      const access: BoxModelAccess = { baseURL, tokenFile: TOKEN_FILE, secrets: [] }
      return access
    })

    return BoxModels.of({
      open: (session, box, providers) => open(session, box, providers),
      close: (session) => Effect.flatMap(bySession(session), (found) => Option.match(found, { onNone: () => Effect.void, onSome: drop })),
      fromBox: (box, request) => Effect.gen(function* () {
        const entry = Option.fromUndefinedOr((yield* Ref.get(held)).get(box))
        const port = Option.match(entry, { onNone: () => DEFAULT_PORT, onSome: (found) => found.grant.boxPort })
        return yield* seams.tunnel.request(box, port, request)
      }),
      tokenIn: (box) => exec(box, ["cat", TOKEN_FILE], "read the token file"),
      restartHome: () => Effect.gen(function* () {
        // The home's process ends: its forwards and keys go with it, and every grant ends. Boxes keep a stale line until
        // the next grant for their session replaces it.
        for (const entry of (yield* Ref.get(held)).values()) yield* Effect.all([entry.forward.close, entry.key.remove], { discard: true })
        yield* Ref.set(held, new Map())
        yield* endpoint.restart().pipe(Effect.ignore)
      }),
      grants: () => Effect.map(Ref.get(held), (map) => [...map.values()].map((entry) => ({ box: entry.box, grant: entry.grant }))),
    })
  }))

const DEFAULT_PORT = 18080
