/**
 * `bun cmd/pool/lift.ts`: the owner's hand on the running server's pool holds. It acts on the live server's pools (the
 * server its `service.json` registers, as scripts/memory-eval/pool.ts reaches it), over the pool's own hand protocol
 * (`POOL_HAND`, mods/pool/status.ts), never on a copy of their state: no restart is needed, and every copy of the
 * plugin folds the lift. No tool offers it: a session's agent cannot lift a hold through the pool.
 *
 *   bun cmd/pool/lift.ts --list                    every live hold: pool, login (acct:…, as the pool log names it), kind, until
 *   bun cmd/pool/lift.ts <pool> <acct> [<model>]   lift that login's own hold, or that model's hold on it
 *   bun cmd/pool/lift.ts <pool> --model <model>    lift that model's hold on every login of the pool
 *
 * A sign-in or an unreadable record is never lifted (the answer says why). A model the provider refuses from this host's
 * region is marked on every login ("every login", kind `region`); `--model` lifts that mark too, and the next request
 * of the model asks the provider again. A lifted login is not trusted: the next refusal or usage reading holds it again
 * at once. Each lift writes one pool log line. Exit 0 when every hold asked was lifted (or listed), 1 when one was not or
 * the server could not be reached, 2 on a usage error.
 */
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Console, DateTime, Effect, FileSystem, Layer, Match, Option, Redacted, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { dirs, variable } from "@dotfiles/decider/tui-dirs"
import { POOL_HAND } from "@dotfiles/opencode-pool/status"

export const USAGE = "usage: bun cmd/pool/lift.ts --list | <pool> <acct:…> [<model>] | <pool> --model <model>"

/** What the command was asked: list the holds, or lift. */
export const Args = Schema.TaggedUnion({
  List: {},
  Lift: { pool: Schema.String, account: Schema.optionalKey(Schema.String), model: Schema.optionalKey(Schema.String) },
})
export type Args = typeof Args.Type

/** Each field of `fields` that is set, as an object to spread. */
const present = (fields: Readonly<Record<string, Option.Option<string>>>): Record<string, string> =>
  Object.fromEntries(Object.entries(fields).flatMap(([key, value]) => Option.toArray(Option.map(value, (set) => [key, set] as const))))

const flag = (text: string) => text.startsWith("-")

/** The command line read, or none when it is not one the command takes. */
export const argsOf = (line: ReadonlyArray<string>): Option.Option<Args> => {
  if (line.length === 1 && Option.contains(Arr.get(line, 0), "--list")) return Option.some(Args.cases.List.make({}))
  const named = Option.filter(Arr.get(line, 0), (text) => !flag(text))
  const after = Arr.get(line, 1)
  const third = Arr.get(line, 2)
  if (Option.isNone(named) || Option.isNone(after) || line.length > 3) return Option.none()
  const last = Option.filter(third, (text) => !flag(text))
  if (after.value === "--model") return Option.map(last, (model) => Args.cases.Lift.make({ pool: named.value, model }))
  if (!after.value.startsWith("acct:") || (Option.isSome(third) && Option.isNone(last))) return Option.none()
  return Option.some(Args.cases.Lift.make({ pool: named.value, account: after.value, ...present({ model: last }) }))
}

const Row = Schema.Struct({
  pool: Schema.String,
  account: Schema.String,
  model: Schema.optionalKey(Schema.String),
  kind: Schema.String,
  until: Schema.Number,
  learned: Schema.optionalKey(Schema.Number),
  cause: Schema.optionalKey(Schema.String),
  causeOnly: Schema.optionalKey(Schema.Boolean),
})
type Row = typeof Row.Type
const decodeHolds = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ output: Schema.Struct({ holds: Schema.Array(Row) }) })))
const decodeLift = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  output: Schema.Struct({
    lifted: Schema.Array(Row),
    refused: Schema.Array(Schema.Struct({ pool: Schema.String, account: Schema.String, model: Schema.optionalKey(Schema.String), reason: Schema.String })),
  }),
})))

/** One hold in a line: never a label, an email or a token, only what the pool log prints. */
export const rowText = (row: Row): string => {
  const model = Option.getOrElse(Option.fromUndefinedOr(row.model), () => "(the login)")
  const region = Option.match(Option.fromUndefinedOr(row.learned), {
    onNone: () => "",
    onSome: (learned) => ` (unavailable from this host on every login, learned ${DateTime.formatIso(DateTime.makeUnsafe(learned))})`,
  })
  const cause = Option.fromUndefinedOr(row.cause)
  const causeOnly = row.causeOnly === true && Option.isSome(cause)
  const kind = Match.value(causeOnly).pipe(Match.when(true, () => ""), Match.orElse(() => ` ${row.kind}`))
  const causeWords = Option.match(cause, {
    onNone: () => "",
    onSome: (cause) => ` (${cause})`,
  })
  return `${row.pool} ${row.account} ${model}${kind}${region}${causeWords} until ${DateTime.formatIso(DateTime.makeUnsafe(row.until))}`
}

/** What the command prints, and its exit code. */
export interface Said {
  readonly lines: ReadonlyArray<string>
  readonly code: number
}

/** What the server answered (its whole body, as text), in lines, and the exit code. */
export const answerText = (args: Args, body: string): Said =>
  Args.match(args, {
    List: (): Said => Option.match(decodeHolds(body), {
      onNone: () => ({ lines: ["lift: the server's answer did not read as holds"], code: 1 }),
      onSome: ({ output }) => ({ lines: Match.value(output.holds.length).pipe(Match.when(0, () => ["no holds"]), Match.orElse(() => output.holds.map(rowText))), code: 0 }),
    }),
    Lift: (): Said => Option.match(decodeLift(body), {
      onNone: () => ({ lines: ["lift: the server's answer did not read as a lift"], code: 1 }),
      onSome: ({ output }) => ({
        lines: [
          ...output.lifted.map((row) => `lifted: ${rowText(row)}; not trusted: the next refusal or reading holds it again`),
          ...output.refused.map((each) => `not lifted: ${[each.pool, each.account, ...Option.toArray(Option.fromUndefinedOr(each.model))].join(" ")}: ${each.reason}`),
        ],
        code: Match.value(output.refused.length > 0 || output.lifted.length === 0).pipe(Match.when(true, () => 1), Match.orElse(() => 0)),
      }),
    }),
  })

const Registration = Schema.fromJsonString(Schema.Struct({ url: Schema.String, password: Schema.String }))

/** The server's registration file: `OPENCODE_SERVICE_FILE`, else `<XDG state>/opencode/service.json`. */
export const serviceFile = (): string => Option.getOrElse(variable("OPENCODE_SERVICE_FILE"), () => `${dirs().state}/opencode/service.json`)

/** The command against the server `registration` names: what it prints, and its exit code. */
export const run = Effect.fn("lift.run")(function* (args: Args, registration: string) {
  const fs = yield* FileSystem.FileSystem
  const client = yield* HttpClient.HttpClient
  const said = (why: string): Said => ({ lines: [`lift: ${why}`], code: 1 })
  const text = yield* Effect.option(fs.readFileString(registration))
  const found = Option.flatMap(text, Schema.decodeUnknownOption(Registration))
  if (Option.isNone(found)) return said(`no running server is registered in ${registration}`)
  const [method, input] = Args.match(args, {
    List: () => ["holds", {}] as const,
    Lift: (lift) => ["lift", { pool: lift.pool, ...present({ account: Option.fromUndefinedOr(lift.account), model: Option.fromUndefinedOr(lift.model) }) }] as const,
  })
  const request = HttpClientRequest.post(`/api/rpc/${POOL_HAND.id}/${method}`).pipe(
    HttpClientRequest.prependUrl(found.value.url),
    (made) => HttpClientRequest.basicAuth(made, "opencode", Redacted.make(found.value.password)),
    HttpClientRequest.bodyJsonUnsafe({ input }),
  )
  return yield* client.execute(request).pipe(
    Effect.flatMap((response) => Effect.map(response.text, (body) => Match.value(response.status >= 200 && response.status < 300).pipe(
      Match.when(true, () => answerText(args, body)),
      Match.orElse(() => said(`the server answered ${response.status}`)),
    ))),
    Effect.timeoutOrElse({ duration: "15 seconds", orElse: () => Effect.succeed(said("the server did not answer within 15 s")) }),
    Effect.catch(() => Effect.succeed(said("the server did not answer"))),
  )
})

if (import.meta.main)
  Effect.runFork(
    Effect.gen(function* () {
      const parsed = argsOf(Bun.argv.slice(2))
      if (Option.isNone(parsed)) {
        yield* Console.error(USAGE)
        return yield* Effect.sync(() => void (process.exitCode = 2))
      }
      const answer = yield* run(parsed.value, serviceFile())
      yield* Effect.forEach(answer.lines, (text) => Console.log(text), { discard: true })
      yield* Effect.sync(() => void (process.exitCode = answer.code))
    }).pipe(Effect.provide(Layer.mergeAll(FetchHttpClient.layer, BunServices.layer))),
  )
