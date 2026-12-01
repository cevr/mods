// The usage record in the plugin's storage: one key per turn,
// `turn/<at, 15 digits>/<sessionID>`, and agy's quota as last seen under
// `quota`. Turns older than KEEP_MS are left out of a read and removed. A
// storage that fails loses a row, never a worker.
import type { Plugin } from "@opencode/plugin/effect"
import { Clock, Effect, Layer, Option, Schema } from "effect"
import { UsageLog } from "../service.ts"
import { Quota, Turn } from "../usage.ts"

/** Turns are kept this long: a week and a day, past the longest quota window agy has. */
export const KEEP_MS = 8 * 24 * 3600e3

const decodeTurn = Schema.decodeUnknownOption(Turn)
const decodeQuota = Schema.decodeUnknownOption(Quota)
const encodeJson = Schema.encodeSync(Schema.toCodecJson(Turn))

/** A turn's key: sorted by time. */
export const turnKey = (turn: Turn): string => `turn/${String(Math.floor(turn.at)).padStart(15, "0")}/${turn.sessionID}`

export const layer = (ctx: Plugin.Context) =>
  Layer.succeed(UsageLog, UsageLog.of({
    add: (turn: Turn) => ctx.storage.set(turnKey(turn), encodeJson(turn)).pipe(Effect.ignore),
    turns: Effect.gen(function* () {
      const page = yield* ctx.storage.scan({ prefix: "turn/", limit: 5000 })
      const cutoff = (yield* Clock.currentTimeMillis) - KEEP_MS
      const old = page.entries.flatMap((entry) => Option.toArray(Option.filter(decodeTurn(entry.value), (turn) => turn.at < cutoff)).map(() => entry.key))
      yield* Effect.forEach(old, (key) => ctx.storage.remove(key), { discard: true })
      return page.entries.flatMap((entry) => Option.toArray(Option.filter(decodeTurn(entry.value), (turn) => turn.at >= cutoff)))
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<Turn> => [])),
    quota: ctx.storage.get("quota").pipe(
      Effect.map((value) => Option.getOrElse(decodeQuota(value), (): Quota => ({}))),
      Effect.orElseSucceed((): Quota => ({})),
    ),
    setQuota: (quota: Quota) => ctx.storage.set("quota", { ...quota }).pipe(Effect.ignore),
  }))
