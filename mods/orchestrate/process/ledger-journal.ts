// The ledger's kept writes on disk: an append-only file of JSON lines, one `kept` line as a write is made and one
// `landed` line as it lands (or is dropped past the cap), so a write the ledger has not taken yet outlives the process
// that made it: a clean stop, a SIGKILL or a shutdown past its deadline. The next start reads the file back: every kept
// write with no landed line after it, in the order it was made, and writes the file again with only those. A line that
// does not read (the torn last line of a process killed while it wrote) is skipped, never fatal. Command ids make a
// replay idempotent: the binary answers the same command again as it answered it first.
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import { LedgerWrite } from "../ledger-store.ts"

/** A kept write: its command id, the checkout it was made as, and the write. */
export const Kept = Schema.Struct({ k: Schema.Literal("kept"), id: Schema.String, cwd: Schema.String, write: LedgerWrite })
export type Kept = typeof Kept.Type
/** A kept write that landed, or was dropped past the cap. */
const Landed = Schema.Struct({ k: Schema.Literal("landed"), id: Schema.String, dropped: Schema.optionalKey(Schema.Boolean) })
const Line = Schema.Union([Kept, Landed])
type Line = typeof Line.Type
const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(Line))
const encodeLine = Schema.encodeSync(Schema.fromJsonString(Line))

/** How many kept writes the journal holds at most: past it the oldest are dropped (`ledger-store.ts` says how many). */
export const JOURNAL_CAP = 10_000

/** The kept writes on disk; a journal that names no file keeps nothing (a test that names no store). */
export interface Journal {
  /** The kept writes the file holds, in order, the file written again with only them. */
  readonly load: Effect.Effect<ReadonlyArray<Kept>>
  readonly keep: (kept: ReadonlyArray<Kept>) => Effect.Effect<void>
  readonly landed: (ids: ReadonlyArray<string>, dropped: boolean) => Effect.Effect<void>
  /** Nothing waits: the file emptied, so a journal holds lines only while writes do. */
  readonly clear: Effect.Effect<void>
}

export const none: Journal = { load: Effect.succeed([]), keep: () => Effect.void, landed: () => Effect.void, clear: Effect.void }

/** Every kept write in `lines` with no landed line for it after it, in order. */
export const pendingOf = (lines: ReadonlyArray<Line>): ReadonlyArray<Kept> => {
  const pending: Array<Kept> = []
  for (const line of lines) {
    if (line.k === "kept") pending.push(line)
    else {
      const at = pending.findIndex((each) => each.id === line.id)
      if (at >= 0) pending.splice(at, 1)
    }
  }
  return pending
}

/** The journal at `file`: appended to, read back whole at a start. A failure to write it costs the file, never the write. */
export const at = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const append = (lines: ReadonlyArray<Line>) =>
      Effect.when(
        fs.makeDirectory(path.dirname(file), { recursive: true }).pipe(Effect.andThen(fs.writeFileString(file, lines.map((line) => `${encodeLine(line)}\n`).join(""), { flag: "a" })), Effect.ignore),
        Effect.succeed(lines.length > 0),
      ).pipe(Effect.asVoid)
    const journal: Journal = {
      load: Effect.gen(function* () {
        const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""))
        const pending = pendingOf(text.split("\n").flatMap((line) => Option.toArray(decodeLine(line))))
        // Written again with only what waits, through a file beside it, so a kill mid-way leaves one whole file.
        const next = `${file}.next`
        yield* fs.makeDirectory(path.dirname(file), { recursive: true }).pipe(
          Effect.andThen(fs.writeFileString(next, pending.map((line) => `${encodeLine(line)}\n`).join(""))),
          Effect.andThen(fs.rename(next, file)),
          Effect.ignore,
        )
        return pending
      }),
      keep: append,
      clear: fs.writeFileString(file, "").pipe(Effect.ignore),
      landed: (ids, dropped) => append(ids.map((id): Line => ({ k: "landed", id, ...Option.match(Option.liftPredicate(dropped, Boolean), { onNone: () => ({}), onSome: () => ({ dropped: true }) }) }))),
    }
    return journal
  })
