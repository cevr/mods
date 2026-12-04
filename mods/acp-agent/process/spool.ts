// The spool over a folder (../spool.ts), which every instance of the plugin on
// a host serves (the server loads it once per folder). Each instance reads a
// call file the tool server renames in and leaves it alone unless it runs the
// call's worker; then it claims the call by renaming it aside (only one rename
// wins, so a cell runs once), deletes it, answers it, and renames its reply in
// beside it. A call no instance owns is claimed and answered the same way once
// it has waited UNOWNED_WAIT: its worker ended, or it never was. A folder
// change starts a scan; a scan every two seconds catches a change the watch
// missed and the calls left waiting. Each call runs in its own fiber, at most
// SPOOL_CALLS at once.
import { Clock, Duration, Effect, FileSystem, Layer, Option, Path, Random, Ref, Schedule, Semaphore, Stream } from "effect"
import { Spool } from "../service.ts"
import { type Call, CALL_SUFFIX, callIdOf, decodeCall, encodeReply, type Reply, replyFile } from "../spool.ts"

/**
 * At most this many cell calls run at once on the host; one more waits for a running call to end, never fails. It
 * bounds the code cells running, not the workers: how many agy workers run is the pool's width (admission.ts).
 */
export const SPOOL_CALLS = 32

/** How long a call no instance owns waits before one instance answers it: longer than any instance takes to see its own. */
export const UNOWNED_WAIT = Duration.seconds(30)

export const layer = (dir: string, unownedWait: Duration.Input = UNOWNED_WAIT) =>
  Layer.effect(
    Spool,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const wait = Duration.toMillis(unownedWait)

      const serve = Effect.fn("AcpSpool.serve")(function* (owns: (call: Call) => Effect.Effect<boolean>, answer: (call: Call) => Effect.Effect<Reply>) {
        yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 }).pipe(Effect.ignore)
        const room = yield* Semaphore.make(SPOOL_CALLS)
        const taken = yield* Ref.make<ReadonlySet<string>>(new Set())
        /** When this instance first saw each call it does not own. */
        const seen = yield* Ref.make<ReadonlyMap<string, number>>(new Map())
        const tag = (yield* Random.nextInt).toString(36)

        const reply = (written: Reply) => {
          const target = path.join(dir, replyFile(written.id))
          const draft = `${target}.tmp`
          return fs.writeFileString(draft, encodeReply(written)).pipe(Effect.andThen(fs.rename(draft, target)), Effect.ignore)
        }

        /** Claim the call file for this instance: false when another instance renamed it first. */
        const claim = (file: string) => {
          const aside = `${file}.taken-${tag}`
          return fs.rename(file, aside).pipe(
            Effect.andThen(fs.remove(aside)),
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          )
        }

        /** Whether a call this instance does not own has waited long enough to be answered. */
        const overdue = (id: string) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            const first = yield* Ref.modify(seen, (map) => {
              const at = Option.getOrElse(Option.fromUndefinedOr(map.get(id)), () => now)
              return [at, new Map([...map, [id, at]])] as const
            })
            return now - first >= wait
          })

        const take = (id: string, name: string) =>
          Effect.gen(function* () {
            const file = path.join(dir, name)
            const call = decodeCall(yield* fs.readFileString(file))
            const mine = Option.isSome(call) && (yield* owns(call.value))
            if (!mine && !(yield* overdue(id))) return
            if (!(yield* claim(file))) return
            yield* Ref.update(seen, (map) => new Map([...map].filter(([kept]) => kept !== id)))
            yield* Option.match(call, {
              onNone: () => reply({ id, ok: false, text: "The tool server sent a call that did not decode." }),
              onSome: (decoded) => answer(decoded).pipe(Effect.flatMap(reply)),
            })
          }).pipe(
            Effect.ignore,
            room.withPermits(1),
            Effect.ensuring(Ref.update(taken, (ids) => new Set([...ids].filter((kept) => kept !== id)))),
          )

        const start = (name: string) =>
          Option.match(callIdOf(name), {
            onNone: () => Effect.void,
            onSome: (id) =>
              Ref.modify(taken, (ids) => [!ids.has(id), new Set([...ids, id])] as const).pipe(
                Effect.flatMap((fresh) => Effect.when(Effect.forkScoped(take(id, name)), Effect.succeed(fresh))),
              ),
          })

        const scan = fs.readDirectory(dir).pipe(
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
          // A call gone (answered by its owner) leaves this instance's record of it too.
          Effect.tap((names) => Ref.update(seen, (map) => new Map([...map].filter(([id]) => names.includes(`${id}${CALL_SUFFIX}`))))),
          Effect.flatMap((names) => Effect.forEach(names, start, { discard: true })),
        )

        const changes = fs.watch(dir).pipe(Stream.map(() => 0), Stream.catch(() => Stream.empty))
        const ticks = Stream.fromSchedule(Schedule.spaced(Duration.seconds(2))).pipe(Stream.map(() => 0))
        yield* Stream.merge(Stream.make(0), Stream.merge(changes, ticks)).pipe(Stream.runForEach(() => scan), Effect.forkScoped)
      })

      return Spool.of({ serve })
    }),
  )
