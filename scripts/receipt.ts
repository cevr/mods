// `bun <dotfiles>/opencode/scripts/receipt.ts`: writes the receipt (mods/work/receipt.ts) of a round's proof
// for the checkout it runs in, in any repository a `rift` land lands by receipts (`rift.mergeCheck`): the
// dotfiles, Ergo, any other. A land takes the receipt while it names the Rift's head and tracked files, and
// runs nothing of the Rift's own again.
//
//   receipt.ts [--store <path>] -- <command> [<command>…]       runs each command (`sh -c`, here, one after another, its
//                                                               output passed through) and receipts them all: focused tests,
//                                                               a mutant run, a TLA+ spec or model run, real-host laws
//   receipt.ts [--store <path>] --attest '<proof>' [--code N]   receipts a proof already made, not run here: the batch
//                                                               verifier's verdict and its findings file, a report
//
// Either way the receipt names where the checkout stood before (its head and the tree of its tracked files
// on disk), each command with its exit and time, and when it ended; it goes into the host's ledger
// (`orchestrate run-receipt`). It exits 1 when a command failed (the receipt is red, and a land runs the
// Rift's focused gate or stops), 2 on a usage error, else 0: by the checks alone. A ledger that cannot take the
// receipt (no binary, a store it cannot read, a checkout in no project) is said on stderr; nothing is kept for later.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Layer, Match, Option, Result } from "effect"
import { ledgerLayer, scriptReceipts } from "../mods/work/process/landing.ts"

const ENV = process.env
const ARGV = process.argv.slice(2)
const USAGE = "usage: receipt.ts [--store <path>] -- <command> [<command>…] | receipt.ts [--store <path>] --attest '<proof>' [--code N]"

/** The argument after `flag`, when `flag` is there. */
const after = (flag: string, args: ReadonlyArray<string> = ARGV): Option.Option<string> =>
  Option.flatMap(
    Option.filter(Option.some(args.indexOf(flag)), (at) => at >= 0),
    (at) => Arr.get(args, at + 1),
  )

/** Leading `--store <path>` stripped from `ARGV` (leaving commands intact). */
const storeArg = Option.filter(Arr.get(ARGV, 1), () => ARGV[0] === "--store")
const REST = Option.match(storeArg, { onNone: () => ARGV, onSome: () => ARGV.slice(2) })
const envEntries = Object.entries(ENV).flatMap(([key, value]) =>
  Option.toArray(Option.map(Option.fromUndefinedOr(value), (present): readonly [string, string] => [key, present])),
)
const PASS_ENV: Readonly<Record<string, string>> = Object.fromEntries(
  Option.match(storeArg, {
    onNone: () => envEntries,
    onSome: (store) => [...envEntries, ["ORCHESTRATE_STORE", store] as const],
  }),
)

/** A command run here through `sh -c`, its output passed through, to its exit code. */
const ran = (command: string) => () => Bun.spawn(["sh", "-c", command], { env: ENV, stdout: "inherit", stderr: "inherit" }).exited

/** One step of the receipt: its command, and its run to an exit or the exit of a proof made elsewhere. */
interface Step {
  readonly command: string
  readonly exit: number | (() => Promise<number>)
}

/** The run's steps: the one attested proof, or each command (a leading `--` is dropped by Bun before this sees it). */
const steps: ReadonlyArray<Step> = Match.value(REST.includes("--attest")).pipe(
  Match.when(true, () =>
    Option.match(after("--attest", REST), {
      onSome: (proof) => [{ command: `attested: ${proof}`, exit: Number(Option.getOrElse(after("--code", REST), () => "0")) }],
      onNone: () => [],
    }),
  ),
  Match.orElse(() => Arr.map(Arr.filter(REST, (each, at) => at > 0 || each !== "--"), (command) => ({ command, exit: ran(command) }))),
)

/** The line a run ends with, and its exit: the checks' alone, whether or not the ledger took the receipt. */
const ending = (checks: ReadonlyArray<{ readonly code: number }>, id: Result.Result<string, string>) => {
  const red = checks.filter((check) => check.code !== 0).length
  const verdict = Arr.match(Arr.filter(checks, (check) => check.code !== 0), {
    onEmpty: () => "green",
    onNonEmpty: () => `RED (${red} of ${checks.length} failed)`,
  })
  const where = Result.match(id, {
    onSuccess: (batch) => batch,
    onFailure: (why) => `not recorded in the ledger (${why}); nothing is kept, so a land runs this checkout's round check again`,
  })
  return { line: `receipt: ${verdict}: ${where}`, code: Math.min(1, red) }
}

const callsLayer = ledgerLayer(PASS_ENV).pipe(Layer.provide(BunServices.layer))

Arr.match(steps, {
  onEmpty: () => {
    console.error(USAGE)
    process.exit(2)
  },
  onNonEmpty: (some) =>
    scriptReceipts(process.cwd(), "round", some, { env: PASS_ENV, callsLayer }).then(({ checks, id }) => {
      const end = ending(checks, id)
      console.error(end.line)
      process.exit(end.code)
    }),
})
