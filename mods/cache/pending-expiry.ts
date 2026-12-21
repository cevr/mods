// The field check of the waiting implementor's hour: how many requests rewrote a five-minute cache that expired while
// the session waited on work of its own (a shell, a job, a child) that was pending when its turn ended. The hour is
// chosen on the requests sent while such work runs, so for an implementor the count is expected to stay 0. Lines
// written before the ledger kept `pendingAtTurnEnd` read and never count. `command` is cmd/cache/pending-expiries.ts.
import { Array as Arr, Data, DateTime, Effect, FileSystem, Option, Schema } from "effect"
import { LedgerLine } from "./request-log.ts"

/** Five minutes, the lifetime the count is about. */
export const FIVE_MINUTES_MS = 300_000

/** The lifetime the request before a line wrote its cache for: its longest breakpoint; none on a line without them. */
export const previousLifetimeMs = (line: LedgerLine): Option.Option<number> =>
  Option.map(
    Option.filter(Option.fromUndefinedOr(line.previousBreakpoints), (breakpoints) => breakpoints.length > 0),
    (breakpoints) => Math.max(...breakpoints.map((each) => each.ttlMs)),
  )

/** Whether a line rewrote a five-minute cache that expired over a wait on pending work. */
export const expiredWithPending = (line: LedgerLine): boolean =>
  line.cause === "expired" && line.pendingAtTurnEnd === true && Option.contains(previousLifetimeMs(line), FIVE_MINUTES_MS)

export interface PendingExpiries {
  /** Lines that expired at five minutes with work pending. */
  readonly count: number
  /** The cache-write tokens they cost. */
  readonly written: number
  /** The count by agent, in the order first seen. */
  readonly byAgent: ReadonlyArray<readonly [string, number]>
}

/** The lines since `since` (epoch ms), of `agent` when named, that expired at five minutes with work pending. */
export const pendingExpiries = (lines: ReadonlyArray<LedgerLine>, since: number, agent: Option.Option<string>): PendingExpiries => {
  const found = lines.filter((line) => line.at >= since && Option.getOrElse(Option.map(agent, (name) => name === line.agent), () => true) && expiredWithPending(line))
  const agents = Arr.dedupe(found.map((line) => line.agent))
  return {
    count: found.length,
    written: found.reduce((sum, line) => sum + line.write, 0),
    byAgent: agents.map((name) => [name, found.filter((line) => line.agent === name).length] as const),
  }
}

/** The command's input. */
export interface Args {
  readonly since: number
  readonly agent: Option.Option<string>
  readonly file: Option.Option<string>
  readonly json: boolean
}

/** A command line the command cannot read. */
export class UsageError extends Data.TaggedError("UsageError")<{ readonly message: string }> {}

const valueOf = (argv: ReadonlyArray<string>, name: string) =>
  Option.flatMap(Arr.findFirstIndex(argv, (arg) => arg === name), (index) => Option.filter(Arr.get(argv, index + 1), (value) => !value.startsWith("--")))

/** The command line, read: `--since <ISO time>` (required), `--agent <name>`, `--file <ledger.jsonl>`, `--json`. */
export const parseArgs = (argv: ReadonlyArray<string>): Effect.Effect<Args, UsageError> =>
  Option.match(Option.flatMap(valueOf(argv, "--since"), (value) => DateTime.make(value)), {
    onNone: () => Effect.fail(new UsageError({ message: "--since <ISO time> is required" })),
    onSome: (since) =>
      Effect.succeed({ since: DateTime.toEpochMillis(since), agent: valueOf(argv, "--agent"), file: valueOf(argv, "--file"), json: argv.includes("--json") }),
  })

/** The command's answer as `--json` prints it. */
const JsonReport = Schema.Struct({
  since: Schema.String,
  agent: Schema.optionalKey(Schema.String),
  count: Schema.Number,
  written: Schema.Number,
  byAgent: Schema.Record(Schema.String, Schema.Number),
})
const encodeReport = Schema.encodeSync(Schema.fromJsonString(JsonReport))

/** What the command prints for a ledger's lines. */
export const report = (lines: ReadonlyArray<LedgerLine>, args: Args): string => {
  const found = pendingExpiries(lines, args.since, args.agent)
  const since = DateTime.formatIso(DateTime.makeUnsafe(args.since))
  if (args.json) return encodeReport({ since, ...Option.match(args.agent, { onNone: () => ({}), onSome: (agent) => ({ agent }) }), count: found.count, written: found.written, byAgent: Object.fromEntries(found.byAgent) })
  const agents = found.byAgent.map(([name, count]) => `${name} ${count}`).join(", ")
  return `expired at 5 min with work pending since ${since}: ${found.count} (${found.written} tokens written)${Option.match(Option.liftPredicate(agents, (text) => text !== ""), { onNone: () => "", onSome: (text) => ` [${text}]` })}`
}

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(LedgerLine))

/** The lines of a ledger's text that decode, in order. */
export const ledgerLines = (text: string): ReadonlyArray<LedgerLine> => text.split("\n").flatMap((raw) => Option.toArray(decodeLine(raw)))

/** The command: reads the ledger file (`--file`, else `defaultFile`) and answers what it prints; it writes nothing. */
export const command = (argv: ReadonlyArray<string>, defaultFile: string) =>
  Effect.gen(function* () {
    const args = yield* parseArgs(argv)
    const fs = yield* FileSystem.FileSystem
    const file = Option.getOrElse(args.file, () => defaultFile)
    const text = yield* fs.readFileString(file).pipe(Effect.mapError((error) => new UsageError({ message: `cannot read ${file}: ${error.message}` })))
    return report(ledgerLines(text), args)
  })
