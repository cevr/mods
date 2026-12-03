// The record's file as the retention index reads it (retention-index.ts `RecordFile`): beside the record, a mark
// every writer of the record touches after each change it makes (the plugin's copies, the record's CLI), and when it
// was last touched. The record file's own time will not do: SQLite moves the write-ahead log into it when a copy
// closes the file, a change of no content. A mark that is not there is none.
import { file, write } from "bun"
import { Clock, Effect, Layer, Option } from "effect"
import { RecordFile } from "../retention-index.ts"

/** The mark beside the record at `path`. */
export const markOf = (path: string) => `${path}.written`

/** When the record at `path` last changed, epoch ms: its mark's time; none when there is no mark. */
export const changedAt = (path: string) =>
  Effect.tryPromise(() => file(markOf(path)).stat()).pipe(
    Effect.map((info) => info.mtimeMs),
    Effect.option,
  )

/** Touches the mark of the record at `path`: the record changed now. */
export const touch = (path: string) => Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.tryPromise(() => write(markOf(path), `${now}\n`))).pipe(Effect.asVoid)

/** The record at `path` (none: a record in memory, which no other writer reaches). */
export const layer = (path: Option.Option<string>) =>
  Layer.succeed(
    RecordFile,
    RecordFile.of({
      path,
      changedAt,
      touch: Option.match(path, { onNone: () => Effect.void, onSome: (at) => Effect.catchCause(touch(at), (cause) => Effect.logWarning("orchestrate: the record's change mark was not written", { cause })) }),
    }),
  )
