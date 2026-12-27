// The host's keep.tokens for a session, as a test's or simulation's stand-in gives it (host-keep.ts). The default is
// the host's own 15,000; a test that sets another value or makes the setting unreadable names its own.
import { Effect, Layer, Result } from "effect"
import { HOST_KEEP_TOKENS } from "../host-keep.ts"
import { HostKeep } from "../service.ts"

export type TailTokens = (sessionID: string) => Result.Result<number, string>

export const known: TailTokens = () => Result.succeed(HOST_KEEP_TOKENS)

/** A host keep reader in memory, failing with the given reason when the setting cannot be known. */
export const layer = (read: TailTokens = known): Layer.Layer<HostKeep> =>
  Layer.succeed(HostKeep, HostKeep.of({ tailTokens: (sessionID) => Effect.fromResult(read(sessionID)) }))
