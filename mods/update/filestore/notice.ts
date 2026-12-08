import { namesBuild, UpstreamReading } from "@dotfiles/opencode-prime/update"
import { Clock, Effect, Layer, Option, Schema } from "effect"
import { iso } from "../gate.ts"
import { buildOf, parseRecord, promoted } from "../record.ts"
import { Notice } from "../service.ts"
import type { Settings } from "../settings.ts"
import { readText, writeText } from "./files.ts"

const ReadingJson = Schema.fromJsonString(UpstreamReading, { space: 2 })
const decode = Schema.decodeUnknownOption(ReadingJson)
const encode = Schema.encodeSync(ReadingJson)

/**
 * The reading with the failure set (`Option.some`) or cleared; a host with no reading gets one that counts nothing.
 * A reading whose `build` is not `installed` (the record's build: the fork this host runs) is treated as absent
 * the same way: its count and its block are about a build an install has replaced, so only the failure survives,
 * and the TUI draws no count for a build other than the one it runs (mods/prime `upstreamNotice`).
 */
export const withFailure = (reading: Option.Option<UpstreamReading>, failed: Option.Option<string>, at: string, installed: Option.Option<string>): UpstreamReading => {
  const current = Option.filter(reading, (each) => Option.exists(installed, (fork) => namesBuild(each.build, fork)))
  const base: UpstreamReading = Option.getOrElse(current, () => ({ commits: 0, blocked: false, upstream: "", build: "", at }))
  const { failed: _gone, ...rest } = base
  return Option.match(failed, { onNone: () => rest, onSome: (text) => ({ ...rest, failed: text }) })
}

/**
 * The notice in the reading Prime's TUI corner already draws (`@dotfiles/opencode-prime/update`,
 * daily's `upstream.json`): read on each TUI start and reconnect, so a restart shows it, and no
 * server plugin is needed to show it. Its writer reads the installed record for the build this host
 * runs, so a reading daily wrote for another build is kept as a reading of none (`withFailure`).
 */
export const layer = (settings: Pick<Settings, "notice" | "record">) => {
  /** The installed build's fork commit, none when the record is absent or names no commits. */
  const installed = readText(settings.record).pipe(
    Effect.map((text) => Option.flatMap(Option.flatMap(text, parseRecord), (record) => buildOf(promoted(record)))),
    Effect.map((build) => Option.map(build, (each) => each.fork)),
  )
  const set = (failed: Option.Option<string>) =>
    Effect.gen(function* () {
      const reading = Option.flatMap(yield* readText(settings.notice), decode)
      if (Option.isNone(failed) && !Option.exists(reading, (each) => Option.isSome(Option.fromNullishOr(each.failed)))) return
      const at = iso(yield* Clock.currentTimeMillis)
      const fork = yield* installed
      yield* writeText("write the update notice", settings.notice, `${encode(withFailure(reading, failed, at, fork))}\n`)
    }).pipe(Effect.orElseSucceed(() => "unwritten"), Effect.asVoid)
  return Layer.succeed(Notice, Notice.of({ show: (text) => set(Option.some(text)), clear: set(Option.none()) }))
}
