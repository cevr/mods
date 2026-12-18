// The box record in a file the owner alone can read (0600, in a 0700 directory), beside the other mods' state:
// `$XDG_STATE_HOME/opencode-box/record.json`, else `~/.local/state/opencode-box/record.json`. A write goes to a
// file beside it, renamed over it, so a home that dies mid-write keeps the last whole record. A missing file is an
// empty record; a file that cannot be read or decoded fails, so the reaper never forgets a box it recorded.
import { Effect, FileSystem, Layer, Option, Path, Schema } from "effect"
import { BoxRecord, EMPTY_RECORD, RecordFailed, RecordStore } from "../record.ts"

/** Where the record lives: under XDG_STATE_HOME when set and not empty, else the home's .local/state. */
export const fileOf = (stateHome: Option.Option<string>, home: string): string =>
  `${Option.getOrElse(Option.filter(stateHome, (dir) => dir !== ""), () => `${home}/.local/state`)}/opencode-box/record.json`

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(BoxRecord))
const encode = Schema.encodeEffect(Schema.fromJsonString(BoxRecord))
const failed = (error: { readonly message: string }) => new RecordFailed({ message: error.message })

/** The record store over a file, through the platform's file system. */
export const make = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const staged = `${file}.tmp`
  return RecordStore.of({
    read: Effect.gen(function* () {
      if (!(yield* Effect.mapError(fs.exists(file), failed))) return EMPTY_RECORD
      const text = yield* Effect.mapError(fs.readFileString(file), failed)
      return yield* Effect.mapError(decode(text), (error) => new RecordFailed({ message: `${file}: ${error.message}` }))
    }),
    write: (record) =>
      Effect.gen(function* () {
        const text = yield* Effect.mapError(encode(record), failed)
        yield* Effect.mapError(fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 }), failed)
        yield* Effect.mapError(fs.writeFileString(staged, `${text}\n`, { mode: 0o600 }), failed)
        yield* Effect.mapError(fs.chmod(staged, 0o600), failed)
        yield* Effect.mapError(fs.rename(staged, file), failed)
      }),
  })
})

export const layer = (file: string) => Layer.effect(RecordStore, make(file))
