// The spool over a folder (../spool.ts): each call file the tool server
// renames in is read, deleted, answered, and its reply renamed in beside it.
// A folder change starts a scan; a scan every two seconds catches a change
// the watch missed. Each call runs in its own fiber, at most SPOOL_CALLS at
// once.
import { Duration, Effect, FileSystem, Layer, Option, Path, Ref, Schedule, Semaphore, Stream } from "effect"
import { Spool } from "../service.ts"
import { type Call, callIdOf, decodeCall, encodeReply, type Reply, replyFile } from "../spool.ts"

/** At most this many cell calls run at once (one per worker, the cap's four, and some room). */
export const SPOOL_CALLS = 8

export const layer = (dir: string) =>
  Layer.effect(
    Spool,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path

      const serve = Effect.fn("AcpSpool.serve")(function* (answer: (call: Call) => Effect.Effect<Reply>) {
        yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 }).pipe(Effect.ignore)
        const room = yield* Semaphore.make(SPOOL_CALLS)
        const taken = yield* Ref.make<ReadonlySet<string>>(new Set())

        const reply = (written: Reply) => {
          const target = path.join(dir, replyFile(written.id))
          const draft = `${target}.tmp`
          return fs.writeFileString(draft, encodeReply(written)).pipe(Effect.andThen(fs.rename(draft, target)), Effect.ignore)
        }

        const take = (id: string, name: string) =>
          Effect.gen(function* () {
            const file = path.join(dir, name)
            const text = yield* fs.readFileString(file)
            yield* fs.remove(file)
            yield* Option.match(decodeCall(text), {
              onNone: () => reply({ id, ok: false, text: "The tool server sent a call that did not decode." }),
              onSome: (call) => answer(call).pipe(Effect.flatMap(reply)),
            })
          }).pipe(
            Effect.ignore,
            room.withPermits(1),
            Effect.ensuring(Ref.update(taken, (ids) => new Set([...ids].filter((kept) => kept !== id)))),
          )

        const claim = (name: string) =>
          Option.match(callIdOf(name), {
            onNone: () => Effect.void,
            onSome: (id) =>
              Ref.modify(taken, (ids) => [!ids.has(id), new Set([...ids, id])] as const).pipe(
                Effect.flatMap((fresh) => Effect.when(Effect.forkScoped(take(id, name)), Effect.succeed(fresh))),
              ),
          })

        const scan = fs.readDirectory(dir).pipe(
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
          Effect.flatMap((names) => Effect.forEach(names, claim, { discard: true })),
        )

        const changes = fs.watch(dir).pipe(Stream.map(() => 0), Stream.catch(() => Stream.empty))
        const ticks = Stream.fromSchedule(Schedule.spaced(Duration.seconds(2))).pipe(Stream.map(() => 0))
        yield* Stream.merge(Stream.make(0), Stream.merge(changes, ticks)).pipe(Stream.runForEach(() => scan), Effect.forkScoped)
      })

      return Spool.of({ serve })
    }),
  )
