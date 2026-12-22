// What a role's sessions would have cost at other compaction windows: a replay of the cache mod's ledger. Read-only;
// prints totals only: no session, login or id.
//
//   bun scripts/compaction-window.ts [--agent implementor] [--since 7d] [--rework 15000] [--file <ledger.jsonl>]
//
// Each session's primary requests are walked in time order with a simulated context: it grows as the session's prompt
// grew, and by `UNSEEN_GROWTH` where the session itself compacted (its prompt fell by more than 30%), which hides that
// step's growth. Once it reaches a window's trigger (the window less the host's 15%), one compaction is charged: the
// context read, `SUMMARY_TOKENS` of output, and the restarted context (`RESTART_TOKENS` and the `--rework` tokens the
// session reads again) written for an hour. Each request is charged its context at the read price, or at the write price
// when its cache had expired. A session is one agent's on one host, from `--since` on. New prompt written per request
// costs the same at every window, so it is left out: compare the rows, not a row with a bill. The last
// line is the break-even: the rework from which the roles' window (`ROLE_WINDOW`) stops paying against the roots'.
import { Array as Arr, Clock, Console, Data, DateTime, Effect, FileSystem, Option, Order, Path } from "effect"
import { Command, Flag } from "effect/cli"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { DEFAULT_DIR, FILE_NAME, parse } from "../mods/cache/filestore/request-log.ts"
import { type Rate, writeRate } from "../mods/cache/price.ts"
import type { LedgerLine } from "../mods/cache/request-log.ts"
import { familyOf, parseTtl } from "../mods/cache/ttl.ts"
import { ROLE_WINDOW, WINDOW } from "../mods/orchestrate/compaction.ts"

const HOUR = 3_600_000
/** The share of a window the host keeps free: it compacts at the rest (the fork's `RESERVE_SHARE`, session/compaction.ts). */
const RESERVE_SHARE = 0.15
/** A prompt under this share of the one before means the session compacted between the two. */
const COMPACTED_BELOW = 0.7
/** The growth of a step a real compaction hides, about a step's usual growth. */
const UNSEEN_GROWTH = 3_000
/** A summary's output, and the context a session restarts at (measured median, 7 days to 2026-12-21). */
const SUMMARY_TOKENS = 10_000
const RESTART_TOKENS = 65_000

/** The windows the table compares. */
export const WINDOWS: ReadonlyArray<number> = [200_000, 235_000, ROLE_WINDOW, 300_000, 350_000, WINDOW]

interface ModelRate extends Rate {
  readonly output: number
}
/** The models.dev catalog's prices of the models our roles run on, USD per million tokens (read 2026-12-21). */
const CATALOG = new Map<string, ModelRate>([
  ["anthropic/claude-opus-5-5", { input: 4, cacheRead: 0.2, cacheWrite: 5, output: 20 }],
  ["anthropic/claude-opus-5-6", { input: 4, cacheRead: 0.2, cacheWrite: 5, output: 20 }],
  ["anthropic/claude-fable-5-2", { input: 8, cacheRead: 0.2, cacheWrite: 10, output: 40 }],
  // It bills no cache write: a write pays the input price.
  ["opencode-go/deepseek-v4.1-flash", { input: 0.15, cacheRead: 0.003, cacheWrite: 0.15, output: 0.6 }],
])
const rateOf = (model: string): Option.Option<ModelRate> => Option.fromUndefinedOr(CATALOG.get(model))

/** What writing a million tokens to a model's cache costs, for a lifetime. */
const writeOf = (model: string, rate: Rate, lifetimeMs: number): number => {
  const [provider = "", ...id] = model.split("/")
  return writeRate(rate, familyOf(provider, id.join("/")), lifetimeMs)
}

/** What `cost` (millionths of a dollar) comes to at a model's prices; nothing for a model with no price. */
const priced = (model: string, cost: (rate: ModelRate) => number): number =>
  Option.match(rateOf(model), { onNone: () => 0, onSome: (rate) => cost(rate) / 1_000_000 })
const requestUsd = (line: LedgerLine, context: number): number =>
  priced(line.model, (rate) => {
    if (line.cause === "expired") return context * writeOf(line.model, rate, line.ttlMs)
    return context * rate.cacheRead
  })
const compactionUsd = (line: LedgerLine, context: number, restart: number): number =>
  priced(line.model, (rate) => context * rate.cacheRead + SUMMARY_TOKENS * rate.output + restart * writeOf(line.model, rate, HOUR))

/** The context a window compacts at, as the host computes it. */
export const triggerOf = (window: number): number => window - Math.floor(window * RESERVE_SHARE)

/** The primary requests of `agent` since `since`, by session, each session's in time order. */
export const sessionsOf = (lines: ReadonlyArray<LedgerLine>, agent: string, since: number): ReadonlyArray<ReadonlyArray<LedgerLine>> =>
  Object.values(Arr.groupBy(lines.filter((line) => line.kind === "primary" && line.agent === agent && line.at >= since), (line) => `${line.host} ${line.sessionID}`)).map(
    Arr.sort(Order.mapInput(Order.Number, (line: LedgerLine) => line.at)),
  )

export interface Row {
  readonly window: number
  readonly compactions: number
  readonly usd: number
}

/** How much a request added to its session's context. */
const growth = (before: number, prompt: number): number => {
  if (prompt < before * COMPACTED_BELOW) return UNSEEN_GROWTH
  return Math.max(0, prompt - before)
}

/** The sessions replayed at one window. */
export const replay = (sessions: ReadonlyArray<ReadonlyArray<LedgerLine>>, window: number, rework: number): Row => {
  const trigger = triggerOf(window)
  const restart = RESTART_TOKENS + rework
  return sessions.reduce<Row>((total, session) => {
    const end = session.reduce(
      (state, line) => {
        const context = state.context + growth(state.prompt, line.prompt)
        if (context < trigger) return { prompt: line.prompt, context, compactions: state.compactions, usd: state.usd + requestUsd(line, context) }
        return {
          prompt: line.prompt,
          context: restart,
          compactions: state.compactions + 1,
          usd: state.usd + compactionUsd(line, context, restart) + requestUsd(line, restart),
        }
      },
      { prompt: 0, context: 0, compactions: 0, usd: 0 },
    )
    return { window, compactions: total.compactions + end.compactions, usd: total.usd + end.usd }
  }, { window, compactions: 0, usd: 0 })
}

/** The rework, to the next thousand tokens, from which the roles' window costs no less than the roots'; none when it always costs less. */
export const breakEven = (sessions: ReadonlyArray<ReadonlyArray<LedgerLine>>): Option.Option<number> =>
  Arr.findFirst(
    Arr.makeBy(Math.floor((triggerOf(ROLE_WINDOW) - RESTART_TOKENS) / 1_000), (thousands) => thousands * 1_000),
    (rework) => replay(sessions, ROLE_WINDOW, rework).usd >= replay(sessions, WINDOW, rework).usd,
  )

/** The table, and what it was made from. */
export const render = (sessions: ReadonlyArray<ReadonlyArray<LedgerLine>>, agent: string, rework: number): string => {
  const requests = sessions.flat()
  const unpriced = Arr.dedupe(requests.map((line) => line.model).filter((model) => Option.isNone(rateOf(model))))
  const free = requests.filter((line) => unpriced.includes(line.model)).length
  return [
    `${agent}: ${sessions.length} sessions, ${requests.length} requests, ${rework} tokens of rework a compaction`,
    ...Arr.map(Option.toArray(Option.liftPredicate(free, (count) => count > 0)), (count) => `counted as $0, no catalog price here: ${count} requests (${unpriced.join(", ")})`),
    ["window", "trigger", "compactions", "dollars"].map((head) => head.padStart(12)).join(""),
    ...WINDOWS.map((window) => {
      const row = replay(sessions, window, rework)
      return [String(window), String(triggerOf(window)), String(row.compactions), row.usd.toFixed(2)].map((cell) => cell.padStart(12)).join("")
    }),
    Option.match(breakEven(sessions), {
      onNone: () => `${ROLE_WINDOW} costs less than ${WINDOW} at every rework`,
      onSome: (rework) => `break-even: ${ROLE_WINDOW} costs less than ${WINDOW} below ${rework} tokens of rework`,
    }),
  ].join("\n")
}

class UsageError extends Data.TaggedError("UsageError")<{ readonly message: string }> {}

/** `7d`, `24h` or an ISO time, as epoch ms. */
const sinceOf = (text: string, now: number) =>
  Option.fromUndefinedOr(parseTtl(text)).pipe(
    Option.map((back) => now - back),
    Option.orElse(() => Option.map(DateTime.make(text), DateTime.toEpochMillis)),
    Option.match({ onNone: () => Effect.fail(new UsageError({ message: `--since ${text}: give 24h, 7d or an ISO time` })), onSome: Effect.succeed }),
  )

const command = Command.make(
  "compaction-window",
  {
    agent: Flag.String("agent").pipe(Flag.withDescription("The agent whose sessions are replayed"), Flag.withDefault("implementor")),
    since: Flag.String("since").pipe(Flag.withDescription("How far back: 24h, 7d or an ISO time"), Flag.withDefault("7d")),
    rework: Flag.Int("rework").pipe(Flag.withDescription("Tokens a session reads again after a compaction"), Flag.withDefault(15_000)),
    file: Flag.String("file").pipe(Flag.withDescription("The cache ledger (default: this host's)"), Flag.optional),
  },
  ({ agent, since, rework, file }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const from = yield* sinceOf(since, yield* Clock.currentTimeMillis)
      const text = yield* fs.readFileString(Option.getOrElse(file, () => path.join(DEFAULT_DIR, FILE_NAME)))
      yield* Console.log(render(sessionsOf(parse(text), agent, from), agent, rework))
    }),
)

if (import.meta.main) BunRuntime.runMain(Command.run(command, { version: "1.0.0" }).pipe(Effect.provide(BunServices.layer)))
