// The box side of the pool endpoint (mods/pool/box-endpoint.ts): what a box is given to reach models, and the
// home's duty to carry its requests. The transport is the home's own ssh connection to the box: instabox's ssh
// gateway refuses remote forwards (tcpip-forward), so the home opens a direct-tcpip channel through the gateway to
// the box's own sshd (127.0.0.1:22 in the box), signs in there with a key it minted for this box, and holds
// -R 127.0.0.1:<boxPort>:127.0.0.1:<homePort> on that connection. The box's provider base URL is
// http://127.0.0.1:<boxPort>/v1. Its only credential is the BoxToken, written to a file in the box; Secrets
// cross as NAMES only (instabox.ts SecretName), and no account credential is reachable from the box.
//
// Contract only (law: BoxEndpoint.tla, endpoint.test.ts): the layer fails with NotImplemented.
import { Context, Effect, Layer, type Option } from "effect"
import type { BoxEndpoint } from "../pool/box-endpoint.ts"
import type { BoxName, Instabox, SecretName, SessionID } from "./instabox.ts"
import { NotImplemented, type BoxError } from "./service.ts"

/** Everything about models a box holds: a loopback URL, the path of its token file, Secret names. No value of an account. */
export interface BoxModelAccess {
  /** http://127.0.0.1:<boxPort>/v1 */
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
  readonly open: (session: SessionID, box: BoxName) => Effect.Effect<BoxModelAccess, BoxError>
  /** At removal (hand-back, cancel, reap): revoke the token and drop the forward. */
  readonly close: (session: SessionID) => Effect.Effect<void, BoxError>
  /** A request made inside the box to its base URL, through the forward, as the box sees it. */
  readonly fromBox: (box: BoxName, request: BoxRequest) => Effect.Effect<BoxSees, BoxError>
  /** The token file's contents as written in the box (the test reads what the box can read). */
  readonly tokenIn: (box: BoxName) => Effect.Effect<string, BoxError>
  /** The home server restarts: forwards and tokens die with it. */
  readonly restartHome: () => Effect.Effect<void, BoxError>
}

export class BoxModels extends Context.Service<BoxModels, BoxModelsService>()("dotfiles-opencode/box/BoxModels") {}

const missing = (what: string): Effect.Effect<never, NotImplemented> => Effect.fail(new NotImplemented({ what }))

/** The box side over one instabox seam and the home's endpoint. Owed: until then every call names the missing piece. */
export const layer = (_instabox: Instabox): Layer.Layer<BoxModels, never, BoxEndpoint> =>
  Layer.succeed(BoxModels, BoxModels.of({
    open: () => missing("BoxModels.open"),
    close: () => missing("BoxModels.close"),
    fromBox: () => missing("BoxModels.fromBox"),
    tokenIn: () => missing("BoxModels.tokenIn"),
    restartHome: () => missing("BoxModels.restartHome"),
  }))
