// The text eval's runner (the owner's prompt of 2026-12-04, step 3): an ablation of the text an agent reads, on any
// repository. Each subcommand is a step over files (steps.ts), so a caller runs them apart, on another host:
//
//   bun scripts/text-eval/main.ts run --input <eval.json> [--only <task>[/<condition>[/<n>]]] [--concurrency N] [--scratch <dir>] [--keep]
//   bun scripts/text-eval/main.ts audit --runs <out>/runs --inventory <tsv: path, unique>
//   bun scripts/text-eval/main.ts blind --runs <out>/runs --seed <text> --judge <dir> --key <file> [--inventory <tsv>] [--strip <word>]…
//   bun scripts/text-eval/main.ts report --key <file> --scores <dir of <id>.json> --runs <out>/runs --rule <rule.json>
//   TEXT_EVAL_LOGIN=<label> bun scripts/text-eval/main.ts lend --store <pool store> --out <out> --minutes <n>
//   bun scripts/text-eval/main.ts return --out <out>
//
// A run whose relay goes to a real provider refuses to start without a lent login (lend.ts), and gives it back when it
// ends; `return` gives it back by hand (after a crash, a kill -9).
//
// The input and every file between the steps are the schemas of spec.ts. `audit` exits 1 naming every void
// replicate; `report` exits 1 naming every replicate that is void, not audited, not scored or missing.
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Clock, Config, Console, DateTime, Effect, Layer, Match, Option, Redacted, Result } from "effect"
import { Command, Flag } from "effect/cli"
import { FetchHttpClient } from "effect/http"
import { giveBack, lend, LOGIN_ENV } from "./lend.ts"
import { auditStep, auditVerdict, blindStep, reportStep, runStep } from "./steps.ts"

/** A failure in words: a step's own message, else the error's. */
const messageOf = (error: { readonly message?: string }): string => Option.getOrElse(Option.fromUndefinedOr(error.message), () => "text-eval failed")

const run = Command.make(
  "run",
  {
    input: Flag.String("input").pipe(Flag.withDescription("The eval's input file (spec.ts Input)")),
    only: Flag.String("only").pipe(Flag.withDescription("A task, task/condition or task/condition/n"), Flag.optional),
    concurrency: Flag.Int("concurrency").pipe(Flag.withDescription("Replicates at a time (at most 8)"), Flag.withDefault(1)),
    scratch: Flag.String("scratch").pipe(Flag.withDescription("Where the clones and homes go (default <out>/scratch)"), Flag.optional),
    keep: Flag.Boolean("keep").pipe(Flag.withDescription("Keep each replicate's scratch root"), Flag.withDefault(false)),
  },
  Effect.fn("textEval.cli.run")(function* (flags) {
    const records = yield* runStep(flags.input, flags.only, flags.scratch, flags.concurrency, flags.keep)
    yield* Effect.forEach(records, (record) =>
      Console.log([record.task, record.condition, record.replicate, `turns ${record.turns}`, `run ${record.runExit}`, `acceptance ${record.acceptanceExit}`, `capped ${record.capped}`, `timedOut ${record.timedOut}`, `pluginErrors ${record.pluginErrors}`].join("\t")),
    )
  }),
).pipe(Command.withDescription("Run every replicate without a record yet"))

const audit = Command.make(
  "audit",
  {
    runs: Flag.String("runs").pipe(Flag.withDescription("The run's runs folder")),
    inventory: Flag.String("inventory").pipe(Flag.withDescription("Tab-separated, with a path and a unique column")),
  },
  Effect.fn("textEval.cli.audit")(function* (flags) {
    const audits = yield* auditStep(flags.runs, flags.inventory)
    const lines = yield* Result.match(auditVerdict(audits), { onSuccess: Effect.succeed, onFailure: Effect.fail })
    yield* Console.log(lines.join("\n"))
  }),
).pipe(Command.withDescription("The leak audit of every replicate; exits 1 naming each void one"))

const blind = Command.make(
  "blind",
  {
    runs: Flag.String("runs").pipe(Flag.withDescription("The run's runs folder")),
    seed: Flag.String("seed").pipe(Flag.withDescription("The shuffle's seed")),
    judge: Flag.String("judge").pipe(Flag.withDescription("The folder the judge reads (rewritten)")),
    key: Flag.String("key").pipe(Flag.withDescription("Where the key goes, outside the judge's folder")),
    inventory: Flag.String("inventory").pipe(Flag.withDescription("More text files whose hunks come out"), Flag.optional),
    strip: Flag.String("strip").pipe(Flag.withDescription("A word to take out (a branch name)"), Flag.atLeast(0)),
  },
  Effect.fn("textEval.cli.blind")(function* (flags) {
    const ids = yield* blindStep(flags.runs, flags.seed, flags.judge, flags.key, flags.inventory, flags.strip)
    yield* Console.log(`${ids.length} packets in ${flags.judge}; the key is ${flags.key}`)
  }),
).pipe(Command.withDescription("The judge's blinded packets and a separate key"))

const report = Command.make(
  "report",
  {
    key: Flag.String("key").pipe(Flag.withDescription("The blinding key")),
    scores: Flag.String("scores").pipe(Flag.withDescription("A folder of <id>.json scores")),
    runs: Flag.String("runs").pipe(Flag.withDescription("The run's runs folder, with each audit.json")),
    rule: Flag.String("rule").pipe(Flag.withDescription("The pre-registered rule (spec.ts Rule)")),
  },
  Effect.fn("textEval.cli.report")(function* (flags) {
    const lines = yield* reportStep(flags.key, flags.scores, flags.runs, flags.rule)
    yield* Console.log(lines.join("\n"))
  }),
).pipe(Command.withDescription("Medians and the prune rule's verdict; exits 1 naming what blocks one"))

const lendCommand = Command.make(
  "lend",
  {
    store: Flag.String("store").pipe(Flag.withDescription("The pool's login store (the folder holding .slots/anthropic)")),
    out: Flag.String("out").pipe(Flag.withDescription("The run's out folder: every copy stays under it")),
    minutes: Flag.Int("minutes").pipe(Flag.withDescription("The lease: it must end before the token's refresh window opens")),
  },
  Effect.fn("textEval.cli.lend")(function* (flags) {
    const label = yield* Config.Redacted(LOGIN_ENV)
    const now = yield* Clock.currentTimeMillis
    const lent = yield* lend(flags.store, Redacted.value(label), flags.out, flags.minutes, now)
    const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms))
    yield* Console.log(`lent 1 login to the out folder; the token expires ${iso(lent.expires)}, the lease ends ${iso(lent.until)}`)
  }),
).pipe(Command.withDescription(`Lend one Claude login's access token (never its refresh token) to the run's out folder; the label is read from ${LOGIN_ENV}`))

const returnCommand = Command.make(
  "return",
  { out: Flag.String("out").pipe(Flag.withDescription("The run's out folder")) },
  Effect.fn("textEval.cli.return")(function* (flags) {
    const done = yield* giveBack(flags.out)
    yield* Console.log(`${Match.value(done.lent).pipe(Match.when(true, () => "returned the lent login"), Match.orElse(() => "nothing lent"))}: ${done.removed} files removed, ${done.left} files under the out folder hold the token`)
  }),
).pipe(Command.withDescription("Remove every lent credential under the out folder and prove it by a scan"))

const textEval = Command.make("text-eval").pipe(Command.withDescription("The text ablation runner"), Command.withSubcommands([run, audit, blind, report, lendCommand, returnCommand]))

const main = Command.run(textEval, { version: "1.0.0" }).pipe(Effect.tapError((error) => Console.error(messageOf(error))))

if (import.meta.main) BunRuntime.runMain(main.pipe(Effect.provide(Layer.mergeAll(BunServices.layer, FetchHttpClient.layer))), { disableErrorReporting: true })
