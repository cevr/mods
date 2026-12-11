// What the kernel's status of running calls reads and does through the host (mods/kernel/status.ts): the cache
// mod's clock of each session's newest request (`clock` and event `sent` of its RPC,
// @dotfiles/opencode-cache/request-log `CACHE_LEDGER`), and a wake of an idle session with the status, a message
// it reads at once. A host without the cache mod answers none and tells nothing, so no status is ever due.
import type { Plugin } from "@opencode/plugin/effect"
import type { SessionID as HostSessionID } from "@opencode/schema/session-id"
import { CACHE_LEDGER, CacheClock as Clock, SentClock } from "@dotfiles/opencode-cache/request-log"
import { CacheClock, Wakes } from "@dotfiles/opencode-kernel/service"
import { Effect, Layer, Option, Schema, Stream } from "effect"

// A plugin gets `@opencode/schema` for its types only, so the id is branded here, as mods/kernel/opencode/cell-times.ts does.
const SessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))
const sessionIDOf = (sessionID: string): HostSessionID => SessionID.make(sessionID)

const decodeClock = Schema.decodeUnknownOption(Clock)
const decodeSent = Schema.decodeUnknownOption(SentClock)

export const fromContext = (ctx: Plugin.Context) =>
  Layer.mergeAll(
    Layer.succeed(
      CacheClock,
      CacheClock.of({
        // Reached at each use: a host that offers no cache RPC answers none, never fails the plugin's start.
        last: (session) =>
          Effect.suspend(() => ctx.rpc(CACHE_LEDGER).clock({ sessionID: session })).pipe(
            Effect.map(decodeClock),
            Effect.catchCause(() => Effect.succeedNone),
          ),
        sent: Stream.suspend(() => ctx.rpc(CACHE_LEDGER).events.subscribe("sent")).pipe(
          // Its data, whether the host hands the event that carries it or the data alone.
          Stream.flatMap((event) => Stream.fromIterable(Option.toArray(Option.orElse(decodeSent(event.data), () => decodeSent(event))))),
          Stream.map(({ sessionID, at, ttlMs, kept }) => ({ session: sessionID, at, ttlMs, ...Option.match(Option.fromUndefinedOr(kept), { onNone: () => ({}), onSome: (each) => ({ kept: each }) }) })),
          // With no cache mod there is no clock: no status is due. No retry: an idle kernel polls nothing.
          Stream.catchCause(() => Stream.empty),
        ),
      }),
    ),
    Layer.succeed(
      Wakes,
      Wakes.of({
        wake: (session, notice) =>
          ctx.session
            .synthetic({ sessionID: sessionIDOf(session), text: notice.text, description: notice.description, delivery: "steer", resume: true })
            .pipe(
              Effect.asVoid,
              Effect.catchCause((cause) => Effect.logWarning("kernel: could not wake a session with its calls' status", { session, cause })),
            ),
      }),
    ),
  )
