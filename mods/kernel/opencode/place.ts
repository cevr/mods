// Where a session's worker runs, as the host's placer answers (worker/place.ts WORKER_PLACE, served by cmd/box): here,
// over a channel, or refused by name. A session marked placed (its metadata's PLACED_KEY) whose placer does not answer
// never runs its worker here: its cell is refused, by name, rather than touch the home host.
import type { Plugin } from "@opencode/plugin/effect"
import { Effect, Option, Predicate, Schema } from "effect"
import { WorkerLost } from "../service.ts"
import type { KernelSessionId } from "../session.ts"
import { PLACED_KEY, PlaceAnswer, type Placed, WORKER_PLACE } from "../worker/place.ts"

type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]

const decodeAnswer = Schema.decodeUnknownEffect(PlaceAnswer)

/** What the kernel needs of the host: ask the placer, and read a session's metadata. */
export interface Host {
  readonly ask: (session: string, program: string) => Effect.Effect<unknown, unknown>
  readonly metadata: (session: string) => Effect.Effect<Readonly<Record<string, unknown>>, unknown>
}

/** The host's placer and sessions, as OpenCode gives them to a plugin. */
export const hostOf = (ctx: Plugin.Context): Host => ({
  ask: (session, program) => Effect.suspend(() => ctx.rpc(WORKER_PLACE).place({ sessionID: session, program })),
  metadata: (session) =>
    ctx.session.get({ sessionID: session as SessionID }).pipe(Effect.map((found) => Option.getOrElse(Option.fromUndefinedOr(found.metadata), () => ({})))),
})

/** The words of a placed session's cell when its placer cannot be reached. */
export const UNPLACED = "box: this session's worker runs in its box, and the box plugin did not say where; its cell never runs on the home host"

/** The Workers `place` over `host` (worker/workers.ts Config.place). */
export const place =
  (host: Host) =>
  (session: KernelSessionId, program: string): Effect.Effect<Option.Option<Placed>, WorkerLost> =>
    host.ask(session, program).pipe(
      Effect.flatMap(decodeAnswer),
      Effect.matchEffect({
        // No placer answered: a session marked placed is refused; any other runs here.
        onFailure: () =>
          host.metadata(session).pipe(
            Effect.orElseSucceed((): Readonly<Record<string, unknown>> => ({})),
            Effect.flatMap((metadata) => (Predicate.hasProperty(metadata, PLACED_KEY) ? Effect.fail(new WorkerLost({ message: UNPLACED })) : Effect.succeed(Option.none<Placed>()))),
          ),
        onSuccess: (answer) => {
          if (answer.refused !== undefined) return Effect.fail(new WorkerLost({ message: answer.refused }))
          return Effect.succeed(
            Option.map(Option.fromUndefinedOr(answer.argv), (argv): Placed => ({ argv, ...Option.match(Option.fromUndefinedOr(answer.keptDir), { onNone: () => ({}), onSome: (keptDir) => ({ keptDir }) }) })),
          )
        },
      }),
    )
