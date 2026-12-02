// The logins' last `/usage` readings, shared by every instance of the plugin on
// the host through files in one folder of the plugin's state (never agy's own
// folders; a reading holds the windows agy showed, no token): `<label>.json`
// holds the last reading, written whole and renamed into place, and
// `<label>.claim` the instance that reads the login now, made only if absent,
// taken over when older than CLAIM_STALE_MS (a reader that died).
import { Effect, FileSystem, Layer, Option, Path, Random, Schema } from "effect"
import { SharedReading, UsageShare } from "../service.ts"

/** A claim older than this is a reader that is gone: a read takes at most 45 s. */
export const CLAIM_STALE_MS = 2 * 60_000

const Reading = Schema.fromJsonString(SharedReading)
const decodeReading = Schema.decodeUnknownOption(Reading)
const encodeReading = Schema.encodeSync(Reading)
const Claim = Schema.fromJsonString(Schema.Struct({ at: Schema.Finite, by: Schema.String }))
const decodeClaim = Schema.decodeUnknownOption(Claim)
const encodeClaim = Schema.encodeSync(Claim)

export const layer = (dir: string) =>
  Layer.effect(
    UsageShare,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.ignore)
      // This instance's name in a claim: whose claim it is, read back after a takeover.
      const me = `${process.pid}-${(yield* Random.nextInt).toString(36)}`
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
          Effect.map(decodeReading),
          Effect.orElseSucceed(() => Option.none<SharedReading>()),
        )

      const claim = (label: string, now: number) =>
        Effect.gen(function* () {
          const mine = encodeClaim({ at: now, by: me })
          const made = yield* fs.writeFileString(claimOf(label), mine, { flag: "wx" }).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          )
          if (made) return true
          const held = decodeClaim(yield* fs.readFileString(claimOf(label)).pipe(Effect.orElseSucceed(() => "")))
          // A claim being written (unreadable a moment) is held; one older than the stale bound is taken over.
          if (!Option.exists(held, (one) => now - one.at > CLAIM_STALE_MS)) return false
          yield* replace(claimOf(label), mine)
          // Two that took it over at once: the last rename holds it.
          return Option.exists(decodeClaim(yield* fs.readFileString(claimOf(label))), (one) => one.by === me)
        }).pipe(Effect.orElseSucceed(() => true))

      const publish = (label: string, reading: SharedReading) =>
        replace(fileOf(label), encodeReading(reading)).pipe(
          Effect.andThen(fs.remove(claimOf(label), { force: true })),
          Effect.ignore,
        )

      return UsageShare.of({ last, claim, publish })
    }),
  )
