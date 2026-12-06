// What waits on the owner's questions, read where it is kept: the open queue items whose `ask` names one, through
// the queue plugin's RPC (`dotfiles-opencode.queue` `get`, one session's queue: cmd/queue/server.ts), and the open
// commitments deferred on one, from this checkout's commitment record (mods/orchestrate/sqlite/record.ts), opened to
// read only. Both reads run at once under the one bound (READ_BOUND); a source past it, or failing, fails the read
// naming it. A source this host does not run names nothing: no queue plugin (the host answers rpc.unavailable or
// rpc.method_not_found), no record file, or no files to read it with.
import * as TuiDirs from "@dotfiles/decider/tui-dirs"
import type { Plugin } from "@opencode/plugin/effect"
import { Cause, Clock, Effect, FileSystem, Layer, Option, Path, Schema } from "effect"
import { Digest } from "effect/crypto"
import { ChildProcessSpawner } from "effect/process"
import { type Referent, referentOf } from "@dotfiles/opencode-orchestrate/reasons"
import type { Snapshot } from "@dotfiles/opencode-orchestrate/record"
import * as SqliteRecord from "@dotfiles/opencode-orchestrate/sqlite/record"
import { type Named, READ_BOUND, Waits, WaitsUnread } from "../service.ts"

/** The queue plugin's RPC, as far as this reads it (the queue's own definition: mods/queue/queue.ts `QUEUE`). */
export const QUEUE = {
  id: "dotfiles-opencode.queue",
  methods: { get: { input: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"] }, output: { type: "object" } } },
  events: {},
} as const

/** A session's queue, as far as this reads it: each item's id, state and ask. */
const Queue = Schema.Struct({ items: Schema.Array(Schema.Struct({ id: Schema.String, state: Schema.String, ask: Schema.optional(Schema.String) })) })

/** What the host answers when no plugin serves the RPC. */
const ABSENT = new Set(["rpc.unavailable", "rpc.method_not_found"])
const Failure = Schema.Struct({ type: Schema.String })

/** Whether the host's failure in `cause` says no plugin serves the RPC. */
export const absent = <E,>(cause: Cause.Cause<E>): boolean =>
  Option.exists(Option.flatMap(Cause.findErrorOption(cause), Schema.decodeUnknownOption(Failure)), (each) => ABSENT.has(each.type))

/** One session's queue from the RPC. */
export type Get = (input: { readonly sessionID: string }) => Effect.Effect<unknown, unknown>

/** The ref an item's `ask` names, read in the queue of `sessionID`: a ref as given, a bare id as that session's. */
export const refIn = (ask: string, sessionID: string): string => Option.getOrElse(Option.liftPredicate(ask.trim(), (text) => text.includes(":")), () => `${sessionID}:${ask.trim()}`)

/** What the queues of `sessionIDs` name: each open item (not done) with an ask. No queue plugin: nothing. */
export const queueNamed = (get: Get) => (sessionIDs: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<Named>, WaitsUnread> =>
  Effect.forEach(sessionIDs, (sessionID) =>
    Effect.suspend(() => get({ sessionID })).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Queue)),
      Effect.map((queue) =>
        queue.items
          .filter((item) => item.state !== "done")
          .flatMap((item) => Option.toArray(Option.map(Option.filter(Option.fromUndefinedOr(item.ask), (ask) => ask.trim() !== ""), (ask) => ({ thing: `queue ${sessionID}/${item.id}`, ask: refIn(ask, sessionID) })))),
      ),
      Effect.catchCause((cause) =>
        Option.match(Option.liftPredicate(cause, absent), {
          onSome: () => Effect.succeed<ReadonlyArray<Named>>([]),
          onNone: () => Effect.fail(new WaitsUnread({ source: "the queue", message: Cause.pretty(cause) })),
        }),
      ),
    ),
  ).pipe(Effect.map((each) => each.flat()))

/** A referent that is an owner question, `<session>:<q id>`. */
const isOwnerQuestion = (referent: Referent): referent is Extract<Referent, { readonly id: string }> => referent.kind === "owner-question"

/** What the record names: each open commitment whose reason is an owner question. */
export const recordNamed = (snapshot: Snapshot): ReadonlyArray<Named> =>
  [...snapshot.commitments.values()]
    .filter((row) => row.state === "open")
    .flatMap((row) =>
      Option.toArray(
        Option.flatMap(row.reason, (reason) =>
          Option.map(Option.filter(referentOf(reason.referent), isOwnerQuestion), (referent) => ({ thing: `commitment ${row.id}`, ask: referent.id })),
        ),
      ),
    )

/** The record of the checkout at `directory`, read only, on the host's files: none when it has no record file. */
const recordRead = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const file = yield* SqliteRecord.pathOf(Option.some(TuiDirs.dirs().state), yield* SqliteRecord.keyOfCheckout(directory))
    if (!(yield* fs.exists(file))) return Option.none<Snapshot>()
    const now = yield* Clock.currentTimeMillis
    return Option.some(yield* Effect.scoped(Effect.flatMap(SqliteRecord.open(file, { readonly: true, now }), (opened) => SqliteRecord.make(opened.db, opened.refusal).read)))
  })

/**
 * What the commitment record of `directory` names, on the platform the host gives a plugin; a host that gives none
 * (no files to read a record with) has no record, so nothing.
 */
export const commitmentsNamed = (directory: string) =>
  Effect.gen(function* () {
    const platform = Option.all({
      fs: yield* Effect.serviceOption(FileSystem.FileSystem),
      path: yield* Effect.serviceOption(Path.Path),
      spawner: yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner),
    })
    // A plugin with no checkout has no record (and the empty path would read the process's own directory's).
    return Option.match(Option.filter(platform, () => directory !== ""), {
      onNone: (): Effect.Effect<ReadonlyArray<Named>, WaitsUnread> => Effect.succeed([]),
      onSome: ({ fs, path, spawner }): Effect.Effect<ReadonlyArray<Named>, WaitsUnread> =>
        recordRead(directory).pipe(
          Effect.map((snapshot) => Option.match(snapshot, { onNone: () => [], onSome: recordNamed })),
          Effect.provide(Layer.mergeAll(Layer.succeed(FileSystem.FileSystem, fs), Layer.succeed(Path.Path, path), Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner), Digest.layerWebCrypto)),
          Effect.catchCause((cause) => Effect.fail(new WaitsUnread({ source: "the commitment record", message: Cause.pretty(cause) }))),
        ),
    })
  })

/** `source` within the one bound, failing as `name` past it. */
const bounded = <A,>(name: string, source: Effect.Effect<A, WaitsUnread>) =>
  source.pipe(Effect.timeoutOrElse({ duration: READ_BOUND, orElse: () => Effect.fail(new WaitsUnread({ source: name, message: `no answer within ${READ_BOUND}` })) }))

/** Both sources at once, each within the one bound: what they name together. */
export const layerOf = (get: Get, commitments: Effect.Effect<ReadonlyArray<Named>, WaitsUnread>): Layer.Layer<Waits> =>
  Layer.succeed(
    Waits,
    Waits.of({
      named: (sessionIDs) =>
        Effect.all([bounded("the queue", queueNamed(get)(sessionIDs)), bounded("the commitment record", commitments)], { concurrency: 2 }).pipe(
          Effect.map(([queue, record]) => [...queue, ...record]),
        ),
    }),
  )

/** The live sources: the queue plugin's RPC on the plugin's context, and the record of the plugin's checkout. */
export const fromContext = (ctx: Plugin.Context) =>
  Layer.unwrap(
    Effect.map(
      commitmentsNamed(Option.match(Option.fromUndefinedOr(ctx.location), { onNone: () => "", onSome: (location) => location.directory })),
      (commitments) => layerOf((input) => ctx.rpc(QUEUE).get(input), commitments),
    ),
  )
