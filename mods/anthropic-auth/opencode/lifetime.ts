// The cache lifetime a session chose (the subagent tool's `cacheLifetime`, cmd/cache), as the host keeps it: in the
// session's metadata, read by the lifetime table's rule (mods/pool/lifetimes.ts).
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Option, Schema } from "effect"
import { chosenLifetime } from "@dotfiles/opencode-pool/lifetimes"
import type { CacheTTL } from "../request-body.ts"

/** The host's session id, as its API takes one. */
const HostSessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))

/** The session's chosen lifetime; none when it chose none or the host cannot read it. */
export const chosenCacheTTL =
  (ctx: Pick<Plugin.Context, "session">) =>
  (sessionID: string): Effect.Effect<Option.Option<CacheTTL>> =>
    Schema.decodeUnknownEffect(HostSessionID)(sessionID).pipe(
      Effect.flatMap((id) => ctx.session.get({ sessionID: id })),
      Effect.map((session) => chosenLifetime(session.metadata)),
      Effect.orElseSucceed(() => Option.none<CacheTTL>()),
    )
