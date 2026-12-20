// Where a session's worker runs, as the host's placer answers (worker/place.ts WORKER_PLACE, served by cmd/box): here,
// over a channel, or refused by name. A session marked placed (its metadata's PLACED_KEY) whose placer does not answer
// never runs its worker here: its cell is refused, by name, rather than touch the home host.
import type { Plugin } from "@opencode/plugin/effect"
import { type Duration, Effect, Option, Predicate, Schedule, Schema } from "effect"
import { WorkerLost } from "../service.ts"
import type { KernelSessionId } from "../session.ts"
import { PLACED_KEY, PlaceAnswer, type Placed, WORKER_PLACE } from "../worker/place.ts"

const SessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))

const decodeAnswer = Schema.decodeUnknownEffect(PlaceAnswer)

/** What the kernel needs of the host: ask the placer, and whether a session is marked placed (its metadata's PLACED_KEY). */
export interface Host {
  readonly ask: (session: string, program: string) => Effect.Effect<unknown, unknown>
  readonly marked: (session: string) => Effect.Effect<boolean, unknown>
}

/** The host's placer and sessions, as OpenCode gives them to a plugin. */
export const hostOf = (ctx: Plugin.Context): Host => ({
  ask: (session, program) => Effect.suspend(() => ctx.rpc(WORKER_PLACE).place({ sessionID: session, program })),
  marked: (session) =>
    Effect.suspend(() => ctx.session.get({ sessionID: SessionID.make(session) })).pipe(
      Effect.map((found) => Predicate.hasProperty(Option.getOrElse(Option.fromUndefinedOr(found.metadata), () => ({})), PLACED_KEY)),
    ),
})

/** The words of a placed session's cell when its placer cannot be reached. */
export const UNPLACED = "box: this session's worker runs in its box, and the box plugin did not say where; its cell never runs on the home host"

/**
 * How long a placed session's cell waits for its placer: a home starting (the box plugin not loaded yet) or closing
 * (its placer gone first) answers no placer for a moment; the cell asks again each pause, up to tries asks.
 */
export interface PlacerWait {
  readonly pause: Duration.Input
  readonly tries: number
}
export const PLACER_WAIT: PlacerWait = { pause: "1 second", tries: 60 }

/** The Workers `place` over `host` (worker/workers.ts Config.place). */
export const place =
  (host: Host, wait: PlacerWait = PLACER_WAIT) =>
  (session: KernelSessionId, program: string): Effect.Effect<Option.Option<Placed>, WorkerLost> => {
    const asked = Effect.flatMap(host.ask(session, program), decodeAnswer)
    return asked.pipe(
      Effect.matchEffect({
        // No placer answered: a session marked placed asks again (bounded), then is refused; any other runs here.
        onFailure: () =>
          host.marked(session).pipe(
            Effect.orElseSucceed(() => false),
            Effect.flatMap((marked) =>
              Effect.when(
                asked.pipe(
                  Effect.retry({ times: Math.max(0, wait.tries - 2), schedule: Schedule.spaced(wait.pause) }),
                  Effect.delay(wait.pause),
                  Effect.mapError(() => new WorkerLost({ message: UNPLACED })),
                ),
                Effect.succeed(marked),
              ),
            ),
            Effect.map(Option.getOrElse((): PlaceAnswer => ({}))),
            Effect.flatMap(answered),
          ),
        onSuccess: answered,
      }),
    )
  }

/** A placer's answer: refused by name, or where the worker runs (none: here). */
const answered = (answer: PlaceAnswer): Effect.Effect<Option.Option<Placed>, WorkerLost> =>
  Option.match(Option.fromUndefinedOr(answer.refused), {
    onSome: (refused) => Effect.fail(new WorkerLost({ message: refused })),
    onNone: () =>
      Effect.succeed(Option.map(Option.fromUndefinedOr(answer.argv), (argv): Placed => ({ argv, ...Option.match(Option.fromUndefinedOr(answer.keptDir), { onNone: () => ({}), onSome: (keptDir) => ({ keptDir }) }) }))),
  })