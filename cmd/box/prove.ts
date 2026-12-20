/**
 * The real proof of boxed children on the BUILT host (bun cmd/box/prove.ts [--dry-run]): the fork through its SDK with
 * every server plugin daily installs, in daily's order, on scratch dirs and a scripted model (prove-run.ts), its boxes
 * REAL instabox boxes named mods-fix-* (2 vCPUs, 4096 MiB, deleting themselves after 30 minutes), or with --dry-run the
 * fake instabox and ssh. First a preflight: the host must answer before any box is made. Then four children, three
 * boxed (at most 3 boxes):
 * - A, a boxed worker (the kernel its runtime): cells in its box, every routed tool and job there, a direct shell
 *   answered as the unboxed worker's is, a home restart mid-work, its commit home.
 * - B, a boxed agent the host offers its tools directly (no kernel): its direct calls in its box.
 * - D, the worker unboxed: the direct answer A's must equal.
 * - G, a boxed agy worker (the FAKE agy: no Antigravity request), in its own workspace: held by the pool at its start
 *   until the pool's first usage read, then admitted by its first call; its cell in its box, a job there, a home-only
 *   tool, a commit that comes home.
 * - R, a start whose setup limit is out of range: refused by name before any box.
 * A's cells also show a binding kept from one cell to the next, and the kernel worker carried in once (none installed
 * after its first cell, the home restart included).
 * Each child gets one create and its box one rm after its work. It prints PASS/FAIL per check, removes whatever box of
 * the run is still listed and prints the run's boxes as instabox lists them. Needs OPENCODE_DEV (the fork checkout) and,
 * without --dry-run, a signed-in instabox.
 */
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { argv } from "bun"
import { Console, Data, Effect, Match, Option } from "effect"
import { agyChecked, boxesChecked, childrenChecked, refusedChecked } from "./prove-checks.ts"
import { type Checked, lineOf, proveRun } from "./prove-run.ts"
import { planOf } from "./real-host.plan.ts"

class ProofFailed extends Data.TaggedError("ProofFailed")<{ readonly message: string }> {}

const SIZE = { vcpus: 2, memMib: 4096 }
/** The run's limit: an agy start waits for the pool's first usage read of the scratch login (about 5 minutes). */
const LIMIT_MS = 900_000

const prove = Effect.gen(function* () {
  const dryRun = argv.includes("--dry-run")
  yield* Console.log(Match.value(dryRun).pipe(Match.when(true, () => "dry run: the fake instabox and ssh"), Match.orElse(() => "real boxes, named mods-fix-*")))
  const { preflight, ran } = yield* proveRun({ dryRun, createMs: 3_000, plan: (workspace, unit, second) => planOf(workspace, unit, { limitMs: LIMIT_MS, size: SIZE, agy: true, refusedStart: true }, second) })
  const checked: ReadonlyArray<Checked> = Option.match(ran, {
    onNone: () => [preflight],
    onSome: (run) => [...childrenChecked(run), ...refusedChecked(run), ...agyChecked(run), ...boxesChecked(run, ["A", "B", "G"])],
  })
  for (const each of checked) yield* Console.log(lineOf(each))
  if (checked.some((each) => !each.pass)) return yield* new ProofFailed({ message: `${checked.filter((each) => !each.pass).length} of ${checked.length} failed` })
  yield* Console.log(`all ${checked.length} passed (A, B and G boxed)`)
})

BunRuntime.runMain(prove.pipe(Effect.scoped, Effect.provide(BunServices.layer)))
