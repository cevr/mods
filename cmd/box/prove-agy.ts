/**
 * The real proof of a boxed agy worker on the BUILT host (bun cmd/box/prove-agy.ts [--dry-run]): the same host as
 * prove.ts (every server plugin daily installs, scratch dirs, prove-run.ts), ONE box (mods-fix-*, 2 vCPUs, 4096 MiB,
 * deleting itself after 30 minutes; --dry-run: the fake instabox and ssh), the FAKE agy as the worker (no Antigravity
 * request, no sign-in). Preflight first: the host answers before the box is made. Its cell runs in its box: a file, a
 * job there, a home-only tool (todowrite), a commit, which comes home at hand-back; then its box is removed.
 */
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { argv } from "bun"
import { Console, Data, Effect, Match, Option } from "effect"
import { agyChecked, boxesChecked } from "./prove-checks.ts"
import { type Checked, lineOf, proveRun } from "./prove-run.ts"
import { agyPlanOf } from "./real-host.plan.ts"

class ProofFailed extends Data.TaggedError("ProofFailed")<{ readonly message: string }> {}

const SIZE = { vcpus: 2, memMib: 4096 }
/** The run's limit: an agy start waits for the pool's first usage read of the scratch login (about 5 minutes). */
const LIMIT_MS = 900_000

const prove = Effect.gen(function* () {
  const dryRun = argv.includes("--dry-run")
  yield* Console.log(Match.value(dryRun).pipe(Match.when(true, () => "dry run: the fake instabox and ssh"), Match.orElse(() => "real boxes, named mods-fix-*")))
  const { preflight, ran } = yield* proveRun({ dryRun, createMs: 3_000, plan: (_workspace, _unit, second) => agyPlanOf(second, { limitMs: LIMIT_MS, size: SIZE }) })
  const checked: ReadonlyArray<Checked> = Option.match(ran, {
    onNone: () => [preflight],
    onSome: (run) => [...agyChecked(run), ...boxesChecked(run, ["G"])],
  })
  for (const each of checked) yield* Console.log(lineOf(each))
  if (checked.some((each) => !each.pass)) return yield* new ProofFailed({ message: `${checked.filter((each) => !each.pass).length} of ${checked.length} failed` })
  yield* Console.log(`all ${checked.length} passed (G boxed)`)
})

BunRuntime.runMain(prove.pipe(Effect.scoped, Effect.provide(BunServices.layer)))
