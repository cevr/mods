// `bun scripts/no-wait.ts [--check | --tighten]`: the ratchet over timed waits in scenarios/ and tests/. A scenario or a
// test proves a step by the event that makes it true (a server event, a log line, a store row, a process's exit: drive.ts
// `until`), never by sleeping or by reading again on a timer. Each file's count of timed waits (a sleep, a timeout or
// interval timer, a spaced, fixed or exponential schedule, a delay, a `holdsFor` window) is held to its budget in
// scripts/no-wait.json: `--check` fails unless every count equals its budget (a file with none is zero), so a new wait
// fails and a removed one must lower the budget in the same change; `--tighten` lowers budgets to the counts and never
// raises one. The kept scenarios and their runner (scenarios/kept/, scenarios/runner/) have no budget: zero.
import { Boolean as Bool, Console, Effect, FileSystem, Match, Path, Schema } from "effect"
import { Command, Flag } from "effect/cli"
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

/** One timed wait: what it is matched by. */
export const WAIT = /\bsleep(?:Sync)?\s*\(|\bsetTimeout\s*\(|\bsetInterval\s*\(|\bSchedule\.(?:spaced|fixed|exponential|windowed)\b|\bEffect\.(?:sleep|delay)\b|\bholdsFor\s*\(|\bAtomics\.wait\b/g

/** The folders the ratchet holds; under the first two no budget is ever given. */
export const ROOTS = ["scenarios/", "tests/"] as const
export const ZERO = ["scenarios/kept/", "scenarios/runner/"] as const

/** A source's timed waits, comments left out (a line comment, a block comment's lines). */
export const countWaits = (source: string): number =>
  source
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/, ""))
    .filter((line) => !/^\s*\*/.test(line) && !/^\s*\/\*/.test(line))
    .reduce((total, line) => total + [...line.matchAll(WAIT)].length, 0)

const Budgets = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Number))

/** What `--check` says of counts against budgets: one line per file off its budget, and the zero folders' budgets. */
export const verdictOf = (counts: Readonly<Record<string, number>>, budgets: Readonly<Record<string, number>>): ReadonlyArray<string> => {
  const files = [...new Set([...Object.keys(counts), ...Object.keys(budgets)])].sort()
  const off = files
    .filter((file) => (counts[file] ?? 0) !== (budgets[file] ?? 0))
    .map((file) => `${file}: ${counts[file] ?? 0} timed wait(s), budget ${budgets[file] ?? 0}${Bool.match((counts[file] ?? 0) > (budgets[file] ?? 0), { onTrue: () => " (a new wait: await the event that proves the step, drive.ts until)", onFalse: () => " (lower its budget: bun scripts/no-wait.ts --tighten)" })}`)
  const zero = Object.keys(budgets).filter((file) => ZERO.some((root) => file.startsWith(root))).map((file) => `${file}: ${ZERO.join(" and ")} take no budget`)
  return [...off, ...zero]
}

/** The budgets `--tighten` writes: each lowered to its count, none raised, none kept for a file at zero. */
export const tightened = (counts: Readonly<Record<string, number>>, budgets: Readonly<Record<string, number>>): Record<string, number> =>
  Object.fromEntries(Object.entries(budgets).map(([file, budget]) => [file, Math.min(budget, counts[file] ?? 0)] as const).filter(([, budget]) => budget > 0))

const counts = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url))
  const listed = yield* spawner.string(ChildProcess.make("git", ["ls-files", "-co", "--exclude-standard", ...ROOTS], { cwd: root, forceKillAfter: "5 seconds" }))
  const files = listed.split("\n").filter((file) => /\.(ts|tsx)$/.test(file))
  const each = yield* Effect.forEach(files, (file) => Effect.map(fs.readFileString(path.join(root, file)).pipe(Effect.orElseSucceed(() => "")), (source) => [file, countWaits(source)] as const), { concurrency: 16 })
  return { root, counts: Object.fromEntries(each.filter(([, count]) => count > 0)) }
})

/** The budgets as the policy file holds them: one file a line, sorted. */
export const policyText = (budgets: Readonly<Record<string, number>>): string =>
  `{\n${Object.keys(budgets).sort().map((file) => ` ${Schema.encodeSync(Schema.fromJsonString(Schema.String))(file)}: ${budgets[file] ?? 0}`).join(",\n")}\n}\n`

const run = (mode: "check" | "tighten" | "report") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { root, counts: now } = yield* counts
    const policy = `${root}/scripts/no-wait.json`
    const budgets = yield* fs.readFileString(policy).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Budgets)))
    if (mode === "tighten") return yield* fs.writeFileString(policy, policyText(tightened(now, budgets)))
    const lines = verdictOf(now, budgets)
    yield* Console.log(`no-wait: ${Object.values(now).reduce((a, b) => a + b, 0)} timed waits in ${Object.keys(now).length} files`)
    if (mode === "check" && lines.length > 0) return yield* Console.error(lines.join("\n")).pipe(Effect.andThen(Effect.fail("no-wait: off budget")))
    yield* Effect.forEach(lines, (line) => Console.log(line), { discard: true })
  })

const command = Command.make("no-wait", { check: Flag.Boolean("check").pipe(Flag.withDefault(false)), tighten: Flag.Boolean("tighten").pipe(Flag.withDefault(false)) }, (flags) =>
  run(Match.value(flags).pipe(Match.when({ tighten: true }, () => "tighten" as const), Match.when({ check: true }, () => "check" as const), Match.orElse(() => "report" as const))),
)

if (import.meta.main) BunRuntime.runMain(Command.run(command, { version: "1.0.0" }).pipe(Effect.provide(BunServices.layer)))
