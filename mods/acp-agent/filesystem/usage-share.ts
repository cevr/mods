// The logins' last `/usage` readings, shared by every instance of the plugin on
// the host through files in one folder of the plugin's state (never agy's own
// folders; a reading holds the windows agy showed, no token): `<label>.json`
// holds the last reading, written whole and renamed into place, and
// `<label>.claim` the instance that reads the login now, made only if absent,
// taken over when older than CLAIM_STALE_MS or when its process is gone. A reading
// names the agy command line it came from and the server that took it: one
// from another agy, or from a server that has stopped, is not used.
import { Effect, FileSystem, Layer, Option, Path, Random, Schema } from "effect"
import type { Processes } from "@dotfiles/opencode-wake/registry"
import { SharedReading, UsageShare } from "../service.ts"

/** A claim older than this is a reader that is gone: a read takes at most 45 s. */
export const CLAIM_STALE_MS = 2 * 60_000

/** A reading as kept: with the agy command line it came from (another agy, installed or gone since, reads anew). */
const Reading = Schema.fromJsonString(Schema.Struct({ ...SharedReading.fields, source: Schema.String, pid: Schema.Finite, start: Schema.String }))
const decodeReading = Schema.decodeUnknownOption(Reading)
const encodeReading = Schema.encodeSync(Reading)
const Claim = Schema.fromJsonString(Schema.Struct({ at: Schema.Finite, by: Schema.String, pid: Schema.Finite, start: Schema.String }))
const decodeClaim = Schema.decodeUnknownOption(Claim)
const encodeClaim = Schema.encodeSync(Claim)
const decodeCode = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }))

export const layer = (dir: string, agy: ReadonlyArray<string>, processes: Processes, self: number) =>
  Layer.effect(
    UsageShare,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.ignore)
      // This instance's name in a claim: whose claim it is, read back after a takeover.
      const source = agy.join(" ")
      const me = `${self}-${(yield* Random.nextInt).toString(36)}`
      // This server's start, so a claim names a process another can check is still the one that made it.
      const started = Option.getOrElse(Option.map(yield* processes.find(self), (found) => found.start), () => "")
      /**
       * Whether the process that made a claim or a reading still runs (the same one: same pid, same start). Gone only
       * when that is known: no process at the pid, or one that started at another time (the pid reused). A check that
       * could not say (`ps` did not answer, or the maker's own start was not read) counts as running: taking a live
       * reader for gone would read the login again.
       */
      const running = (pid: number, start: string) =>
        Effect.gen(function* () {
          if (!(yield* exists(pid))) return false
          return Option.match(yield* processes.find(pid), { onNone: () => true, onSome: (found) => start === "" || found.start === start })
        })
      /** Whether any process has the pid: signal 0 checks without signalling; only "no such process" says none. */
      const exists = (pid: number) =>
        Effect.try({ try: () => process.kill(pid, 0), catch: (error) => error }).pipe(
          Effect.as(true),
          Effect.catch((error) => Effect.succeed(Option.exists(decodeCode(error), (said) => said.code !== "ESRCH"))),
        )
      const fileOf = (label: string) => path.join(dir, `${label}.json`)
      const claimOf = (label: string) => path.join(dir, `${label}.claim`)
      /** Write `text` to `file` whole: a reader sees the old file or the new one, never part of one. */
      const replace = (file: string, text: string) =>
        Effect.gen(function* () {
          const temp = `${file}.${me}-${(yield* Random.nextInt).toString(36)}.tmp`
          yield* fs.writeFileString(temp, text)
          yield* fs.rename(temp, file)
        })

      const last = (label: string) =>
        fs.readFileString(fileOf(label)).pipe(
          Effect.map((text) => Option.filter(decodeReading(text), (kept) => kept.source === source)),
          // Only a reading a server that still runs took: one a stopped server left (agy may have changed with it) is
          // read anew, once, by whoever comes next.
          Effect.flatMap((kept) =>
            Option.match(kept, {
              onNone: () => Effect.succeed(Option.none<SharedReading>()),
              onSome: (one) => Effect.map(running(one.pid, one.start), (live) => Option.map(Option.liftPredicate(one, () => live), (it): SharedReading => ({ at: it.at, read: it.read }))),
            }),
          ),
          Effect.orElseSucceed(() => Option.none<SharedReading>()),
        )

      const claim = (label: string, now: number) =>
        Effect.gen(function* () {
          const mine = encodeClaim({ at: now, by: me, pid: self, start: started })
          const made = yield* fs.writeFileString(claimOf(label), mine, { flag: "wx" }).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          )
          if (made) return true
          const held = decodeClaim(yield* fs.readFileString(claimOf(label)).pipe(Effect.orElseSucceed(() => "")))
          // A claim being written (unreadable a moment) is held; one older than the stale bound, or whose process is
          // gone (a server stopped mid-read), is taken over.
          if (Option.isNone(held)) return false
          const stale = now - held.value.at > CLAIM_STALE_MS || !(yield* running(held.value.pid, held.value.start))
          if (!stale) return false
          yield* replace(claimOf(label), mine)
          // Two that took it over at once: the last rename holds it.
          return Option.exists(decodeClaim(yield* fs.readFileString(claimOf(label))), (one) => one.by === me)
        }).pipe(Effect.orElseSucceed(() => true))

      const publish = (label: string, reading: SharedReading) =>
        replace(fileOf(label), encodeReading({ ...reading, source, pid: self, start: started })).pipe(
          Effect.andThen(fs.remove(claimOf(label), { force: true })),
          Effect.ignore,
        )

      // Only this instance's own claim: one another took over since is theirs.
      const release = (label: string) =>
        fs.readFileString(claimOf(label)).pipe(
          Effect.flatMap((text) => Effect.when(fs.remove(claimOf(label), { force: true }), Effect.succeed(Option.exists(decodeClaim(text), (one) => one.by === me)))),
          Effect.ignore,
        )

      return UsageShare.of({ last, claim, publish, release })
    }),
  )
