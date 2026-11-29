// The owner's call that steers a latched subagent start from outside OpenCode
// (`bun cmd/wake/steer.ts withdraw|model …`): withdraw it, or move it to
// another model. It lands on the first try, on a server whose plugins have not
// loaded yet:
// - The server loads a location's plugins on that location's first request,
//   and a call with no location goes to the server's own working directory
//   (the fork's packages/server/src/location.ts `requestRef`), whose wakes do
//   not run yet: `rpc.unavailable`, HTTP 400. So the call names the child's own
//   location, read from the session (`GET /api/session/<child>`, its
//   `location.directory`), which is also the latch's: a re-model there keeps
//   it armed where it was made, never moved to an unrelated directory.
// - Until that location's wakes answer, it asks again every `pollMs` for
//   `callMs`, as the OS job's `due` call does (./fire.ts).
// It finds the service as the OS job does: its file under XDG_STATE_HOME (or
// OPENCODE_SERVICE_FILE, as the pool's ssh commands take it: a build from
// source registers `service-local.json`), then `GET /api/info`. It starts no
// service: a latch waits on a running one.
import { Effect, Match, Option, Ref, Schema } from "effect"
import { RemodelAsk, Steered, WAKES, WithdrawAsk } from "../wake.ts"
import { type Answer, find, headersOf, poll, type Reach, serviceFile } from "./fire.ts"

/** What the owner asks: withdraw the child's latched start, or move it to `model`. */
export const Steer = Schema.TaggedUnion({
  Withdraw: { child: Schema.String },
  Remodel: { child: Schema.String, model: Schema.String },
})
export type Steer = typeof Steer.Type

/** The call reached no answer it could read; `message` says how far it got. */
export class SteerUnreached extends Schema.TaggedError<SteerUnreached>()("SteerUnreached", { message: Schema.String }) {}

export interface SteerTiming {
  /** How long each request has to be answered, while the child's location boots. */
  readonly callMs: number
  readonly pollMs: number
}

export const STEER_TIMING: SteerTiming = { callMs: 60_000, pollMs: 500 }

const decodeSession = Schema.decodeUnknownOption(Schema.Struct({ data: Schema.Struct({ location: Schema.Struct({ directory: Schema.String }) }) }))
const decodeSteered = Schema.decodeUnknownOption(Schema.Struct({ output: Steered }))
const encodeWithdraw = Schema.encodeSync(Schema.fromJsonString(Schema.Struct({ input: WithdrawAsk })))
const encodeBody = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const encodeRemodel = Schema.encodeSync(Schema.fromJsonString(Schema.Struct({ input: RemodelAsk })))

/** The wakes' method and its body. */
const callOf = (ask: Steer): readonly [string, string] =>
  Match.valueTags(ask, {
    Withdraw: ({ child }) => ["withdraw", encodeWithdraw({ input: { child } })] as const,
    Remodel: ({ child, model }) => ["remodel", encodeRemodel({ input: { child, model } })] as const,
  })

const shown = (answer: Option.Option<Answer>): string =>
  Option.match(answer, { onNone: () => "no answer", onSome: (each) => `HTTP ${each.status} ${encodeBody(each.body)}` })

/** Steer the child's latched start through the service `env` names; the wakes' answer, steered or refused. */
export const steer = (ask: Steer, env: Readonly<Record<string, string>>, reach: Reach, timing: SteerTiming = STEER_TIMING) =>
  Effect.gen(function* () {
    const file = Option.getOrElse(Option.fromUndefinedOr(env.OPENCODE_SERVICE_FILE), () => serviceFile(env))
    const service = yield* Effect.mapError(
      Effect.flatMap(find(reach, file), (found) => Effect.fromOption(Option.fromUndefinedOr(found))),
      () => new SteerUnreached({ message: `no OpenCode service answered (its file: ${file})` }),
    )
    const base = service.url.replace(/\/$/, "")
    const headers = headersOf(service)
    const last = yield* Ref.make(Option.none<Answer>())
    // Any answer but a booting server's: the session is there (200), or it is not.
    const read = reach.request(`${base}/api/session/${encodeURIComponent(ask.child)}`, { method: "GET", headers }).pipe(
      Effect.tap((answer) => Ref.set(last, Option.fromUndefinedOr(answer))),
      Effect.map((answer) => Option.getOrUndefined(Option.filter(Option.fromUndefinedOr(answer), (each) => each.status !== 503))),
    )
    const session = Option.fromUndefinedOr(yield* poll(read, timing.callMs, timing.pollMs))
    const directory = yield* Effect.mapError(
      Effect.fromOption(Option.flatMap(Option.filter(session, (each) => each.status === 200), (each) => decodeSession(each.body))),
      () => new SteerUnreached({ message: `the service at ${service.url} has no session ${ask.child} to steer (${shown(session)})` }),
    )
    const [method, body] = callOf(ask)
    const query = new URLSearchParams({ "location[directory]": directory.data.location.directory })
    const url = `${base}/api/rpc/${encodeURIComponent(WAKES.id)}/${method}?${query.toString()}`
    // Asked again while the location's wakes are not loaded yet (400 rpc.unavailable) or it boots.
    const call = reach.request(url, { method: "POST", headers, body }).pipe(
      Effect.tap((answer) => Ref.set(last, Option.fromUndefinedOr(answer))),
      Effect.map((answer) => Option.getOrUndefined(Option.flatMap(Option.filter(Option.fromUndefinedOr(answer), (each) => each.status === 200), (each) => decodeSteered(each.body)))),
    )
    const answered = yield* poll(call, timing.callMs, timing.pollMs)
    return yield* Option.match(Option.fromUndefinedOr(answered), {
      onSome: (each) => Effect.succeed(each.output),
      onNone: () =>
        Effect.flatMap(Ref.get(last), (seen) =>
          Effect.fail(new SteerUnreached({ message: `the wakes in ${directory.data.location.directory} did not answer ${method} for ${ask.child} within ${timing.callMs} ms (last: ${shown(seen)})` })),
        ),
    })
  })

/** The one line the owner reads. */
export const lineOf = (ask: Steer, steered: Steered): string =>
  Match.value(steered).pipe(
    Match.when({ outcome: "steered" }, ({ id, parent }) =>
      Match.valueTags(ask, {
        Withdraw: ({ child }) => `withdrawn: ${child}'s start (latch ${id}, parent ${parent}) never runs`,
        Remodel: ({ child, model }) => `moved: ${child}'s start (latch ${id}, parent ${parent}) is decided now on ${model}`,
      }),
    ),
    Match.when({ outcome: "refused" }, ({ reason }) => `not steered: ${reason}`),
    Match.exhaustive,
  )
