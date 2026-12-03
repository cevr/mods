// The ledger's kept writes on disk: an append-only file of JSON lines, one `kept` line as a write is kept and one
// `landed` line as it lands (or is dropped past the cap), emptied when none waits, so a write the ledger has not taken
// yet outlives the process that made it: a clean stop, a SIGKILL or a shutdown past its deadline. A write is on disk the
// moment it is kept (`keep` appends before the client holds it), so a stop has nothing left to save. The next start
// reads the file back: every kept write with no landed line after it, in the order it was made, and writes the file
// again with only those. The torn last line of a process killed while it wrote is skipped; any other line that does not
// read is kept aside in `<journal>.bad` and counted, never dropped in silence. Command ids make a replay idempotent:
// the binary answers the same command again as it answered it first.
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import { LedgerWrite } from "../ledger-store.ts"

/** A kept write: its command id, the checkout it was made as, and the write. */
export const Kept = Schema.Struct({ k: Schema.Literal("kept"), id: Schema.String, cwd: Schema.String, write: LedgerWrite })
export type Kept = typeof Kept.Type
/** A kept write that landed, or was dropped past the cap. */
const Landed = Schema.Struct({ k: Schema.Literal("landed"), id: Schema.String, dropped: Schema.optionalKey(Schema.Boolean) })
const Line = Schema.Union([Kept, Landed])
type Line = typeof Line.Type
/** One line of the journal: ONE codec, the JSON form of every write kind the client sends (`LedgerWrite`), both ways. */
const LineJson = Schema.fromJsonString(Schema.toCodecJson(Line))
const decodeLine = Schema.decodeUnknownOption(LineJson)
const encodeLine = Schema.encodeSync(LineJson)
const textOf = (lines: ReadonlyArray<Line>) => lines.map((line) => `${encodeLine(line)}\n`).join("")

/** How many kept writes the journal holds at most: past it the oldest are dropped (`ledger-store.ts` says how many). */
export const JOURNAL_CAP = 10_000
/**
 * How many lines the file takes before it is written again with only the writes that wait: with at most `JOURNAL_CAP`
 * kept lines waiting, a long fault keeps the file under `JOURNAL_CAP + COMPACT_AT` lines, whatever it writes.
 */
export const COMPACT_AT = 2 * JOURNAL_CAP

/** What a start reads back: the kept writes in order, and how many lines did not read (kept aside in `.bad`). */
export interface Loaded {
  readonly pending: ReadonlyArray<Kept>
  readonly bad: number
}

/** Why a journal could not be written. */
export class JournalUnwritable extends Schema.TaggedError<JournalUnwritable>()("JournalUnwritable", { file: Schema.String, reason: Schema.String }) {}

/** The kept writes on disk; a journal that names no file keeps nothing (a test that names no store). */
export interface Journal {
  /** The kept writes the file holds, in order, the file written again with only them. */
  readonly load: Effect.Effect<Loaded>
  /** Appends kept writes: they are kept only once this succeeds. */
  readonly keep: (kept: ReadonlyArray<Kept>) => Effect.Effect<void, JournalUnwritable>
  readonly landed: (ids: ReadonlyArray<string>, dropped: boolean) => Effect.Effect<void>
  /** Nothing waits: the file emptied, so a journal holds lines only while writes do. */
  readonly clear: Effect.Effect<void>
  /** The file written again whole with only `kept`, through a file beside it, so a kill mid-way leaves one whole file. */
  readonly rewrite: (kept: ReadonlyArray<Kept>) => Effect.Effect<void>
}

export const none: Journal = { load: Effect.succeed({ pending: [], bad: 0 }), keep: () => Effect.void, landed: () => Effect.void, clear: Effect.void, rewrite: () => Effect.void }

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

/** The lines of a journal's text, read; the ones that do not, but a torn last one (no newline after it). */
export interface Read {
  readonly lines: ReadonlyArray<Line>
  readonly bad: ReadonlyArray<string>
}

export const readText = (text: string): Read => {
  const raw = text.split("\n")
  // The text after the last newline is a line a write never finished: torn, skipped.
  const whole = raw.slice(0, -1).filter((line) => line.trim() !== "")
  const lines: Array<Line> = []
  const bad: Array<string> = []
  for (const line of whole) Option.match(decodeLine(line), { onNone: () => bad.push(line), onSome: (read) => lines.push(read) })
  return { lines, bad }
}

/** The journal at `file`: appended to, read back whole at a start. */
export const at = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const append = (target: string, text: string) =>
      fs.makeDirectory(path.dirname(target), { recursive: true }).pipe(Effect.andThen(fs.writeFileString(target, text, { flag: "a" })))
    const rewrite = (kept: ReadonlyArray<Kept>) => {
      const next = `${file}.next`
      return fs.makeDirectory(path.dirname(file), { recursive: true }).pipe(
        Effect.andThen(fs.writeFileString(next, textOf(kept))),
        Effect.andThen(fs.rename(next, file)),
        Effect.ignore,
      )
    }
    const journal: Journal = {
      rewrite,
      load: Effect.gen(function* () {
        const { lines, bad } = readText(yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => "")))
        const pending = pendingOf(lines)
        yield* Effect.when(append(`${file}.bad`, bad.map((line) => `${line}\n`).join("")).pipe(Effect.ignore), Effect.succeed(bad.length > 0))
        yield* rewrite(pending)
        return { pending, bad: bad.length }
      }),
      keep: (kept) =>
        Effect.when(append(file, textOf(kept)), Effect.succeed(kept.length > 0)).pipe(
          Effect.asVoid,
          Effect.mapError((error) => new JournalUnwritable({ file, reason: error.message })),
        ),
      landed: (ids, dropped) =>
        Effect.when(append(file, textOf(ids.map((id): Line => ({ k: "landed", id, ...Option.match(Option.liftPredicate(dropped, Boolean), { onNone: () => ({}), onSome: () => ({ dropped: true }) }) })))), Effect.succeed(ids.length > 0)).pipe(Effect.ignore),
      clear: fs.writeFileString(file, "").pipe(Effect.ignore),
    }
    return journal
  })
