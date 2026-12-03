// The fake agy's log (scenarios/fake-agy.ts, FAKE_AGY_LOG): one JSON line for each start (its argv, and where it
// keeps its sign-in: a file, as AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 asks, or the keychain), model taken and
// conversation loaded. Tests read it back with `readFakeAgyLog`.
import { Option, Schema } from "effect"

export const FakeAgyLine = Schema.Struct({
  argv: Schema.optionalKey(Schema.Array(Schema.String)),
  tokens: Schema.optionalKey(Schema.Literals(["file", "keychain"])),
  setModel: Schema.optionalKey(Schema.String),
  load: Schema.optionalKey(Schema.String),
  /** The process's id, so a test can look for the process itself. */
  pid: Schema.optionalKey(Schema.Number),
})
export type FakeAgyLine = typeof FakeAgyLine.Type

const Line = Schema.fromJsonString(FakeAgyLine)
const decodeLine = Schema.decodeUnknownOption(Line)

/** One line of the log, as the fake writes it. */
export const encodeFakeAgyLine = Schema.encodeSync(Line)

/** The log's lines, in order; a line that is not one is dropped. */
export const readFakeAgyLog = (text: string): ReadonlyArray<FakeAgyLine> =>
  text.split("\n").flatMap((line) => Option.toArray(decodeLine(line)))
