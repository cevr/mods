// `bun scripts/box-image.ts [<mods commit>] [--fork <commit>]`: makes the box image the mods merge check runs from
// (scripts/check-in-box.ts). It starts a fresh Linux box (instabox, 8 vCPU / 16 GB, deleted by the server after an
// hour whatever becomes of this run), runs scripts/box-image.sh in it (mods at the commit, default origin/main;
// the fork at the commit, default the head of its `prime-look` on GitHub; bun at the fork's pinned version; both
// installs; a git identity; the login shell's environment), saves it as the snapshot `mods-main-<commit>`, removes
// the box, and removes all but the newest 3 such snapshots. Both clones are public: the box gets no credential.
//
// Exit: 0 saved (or already saved), 1 the box's setup failed, 2 could not run.
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Clock, Console, Data, Effect, Exit, Option, Path, Random } from "effect"
import { boxName, createArgs, describeImage, FORK_BRANCH, FORK_URL, imageName, imagesOf, jobOf, KEEP, MODS_URL, prunable, run, runShown } from "./box-check.ts"

class Failed extends Data.TaggedError("BoxImageFailed")<{ readonly code: number; readonly why: string }> {}

const INSTABOX = "instabox"
const LIMIT_MINUTES = 60
const HEX40 = /^[0-9a-f]{40}$/

const need = Effect.fn("BoxImage.need")(function* (command: string, args: ReadonlyArray<string>, cwd: string, why: string) {
  const ran = yield* run(command, args, cwd)
  if (ran.code !== 0) return yield* new Failed({ code: 2, why: `${why}: ${ran.err.trim() || ran.out.trim()}` })
  return ran.out.trim()
})

const flag = (argv: ReadonlyArray<string>, name: string) => Option.flatMap(Option.filter(Option.some(argv.indexOf(name)), (at) => at >= 0), (at) => Arr.get(argv, at + 1))

const seconds = (from: number, to: number) => `${Math.round((to - from) / 1000)} s`

export const main = Effect.fn("BoxImage.main")(function* (argv: ReadonlyArray<string>) {
  const path = yield* Path.Path
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url))
  const started = yield* Clock.currentTimeMillis
  const given = Option.getOrElse(Arr.head(argv.filter((each, at) => !each.startsWith("--") && argv[at - 1] !== "--fork")), () => "origin/main")
  const mods = yield* need("git", ["rev-parse", "--verify", `${given}^{commit}`], root, `no commit ${given}`)
  const fork = yield* Option.match(flag(argv, "--fork"), {
    onSome: Effect.succeed,
    onNone: () => need("git", ["ls-remote", FORK_URL, `refs/heads/${FORK_BRANCH}`], root, "the fork branch").pipe(Effect.map((line) => Option.getOrElse(Arr.head(line.split(/\s/)), () => ""))),
  })
  if (!HEX40.test(fork)) return yield* new Failed({ code: 2, why: `the fork commit must be 40 hex: ${fork}` })
  const name = imageName(mods)
  const before = imagesOf(yield* need(INSTABOX, ["snapshot", "ls", "--json"], root, "instabox snapshot ls"))
  if (before.some((image) => image.name === name)) {
    yield* Console.log(`box-image: ${name} is already saved`)
    return 0
  }
  const box = boxName(`image-${mods.slice(0, 8)}`, (yield* Random.nextInt).toString(36).slice(-4))
  yield* Console.log(`box-image: mods ${mods}, fork ${fork}, box ${box}`)
  const made = yield* Effect.acquireUseRelease(
    need(INSTABOX, createArgs(box, LIMIT_MINUTES, Option.none()), root, "instabox create"),
    () =>
      Effect.gen(function* () {
        const ready = yield* Clock.currentTimeMillis
        yield* Console.log(`box-image: box ready in ${seconds(started, ready)}`)
        yield* need(INSTABOX, ["push", box, path.join(root, "scripts/box-image.sh"), "/data/home/box-image.sh"], root, "instabox push")
        const launched = yield* run(INSTABOX, ["exec", "--background", box, "--", "bash", "box-image.sh", MODS_URL, mods, FORK_URL, fork], root)
        const job = jobOf(`${launched.out}${launched.err}`)
        if (Option.isNone(job)) return yield* new Failed({ code: 2, why: `instabox exec named no job: ${launched.err.trim()}` })
        yield* runShown(INSTABOX, ["jobs", "logs", box, job.value, "-f"], root)
        const setup = yield* run(INSTABOX, ["jobs", "wait", box, job.value], root)
        if (setup.code !== 0) return yield* new Failed({ code: 1, why: `the box's setup exited ${setup.code}` })
        const facts = yield* need(INSTABOX, ["exec", box, "--", "cat", "box-image.json"], root, "the image's facts")
        const bun = Option.getOrElse(Option.map(Option.fromNullishOr(/"bun":"([^"]+)"/.exec(facts)), (match) => String(match[1])), () => "")
        const setupDone = yield* Clock.currentTimeMillis
        yield* Console.log(`box-image: setup took ${seconds(ready, setupDone)}`)
        yield* need(INSTABOX, ["snapshot", "save", box, "--name", name, "--description", describeImage({ mods, fork, bun })], root, "instabox snapshot save")
        const saved = yield* Clock.currentTimeMillis
        yield* Console.log(`box-image: saved ${name} in ${seconds(setupDone, saved)}`)
        return saved
      }),
    () => run(INSTABOX, ["rm", "--yes", box], root).pipe(Effect.tap((ran) => Console.log(`box-image: removed ${box} (exit ${ran.code})`)), Effect.ignore),
  )
  const after = imagesOf(yield* need(INSTABOX, ["snapshot", "ls", "--json"], root, "instabox snapshot ls"))
  for (const old of prunable(after, KEEP)) {
    const ran = yield* run(INSTABOX, ["snapshot", "rm", "--yes", old], root)
    yield* Console.log(`box-image: pruned ${old} (exit ${ran.code})`)
  }
  yield* Console.log(`box-image: ${name} made in ${seconds(started, made)}`)
  return 0
})

/** The exit code: the run's own, a failure's, or 2 for anything else (printed). */
export const runMain = (argv: ReadonlyArray<string>) =>
  main(argv).pipe(
    Effect.catch((error) =>
      Option.match(Option.liftPredicate(error, (each) => each instanceof Failed), {
        onSome: (failed) => Console.error(`box-image: ${failed.why}`).pipe(Effect.as(failed.code)),
        onNone: () => Console.error(`box-image: ${String(error)}`).pipe(Effect.as(2)),
      }),
    ),
  )

if (import.meta.main)
  BunRuntime.runMain(runMain(Bun.argv.slice(2)).pipe(Effect.provide(BunServices.layer)), {
    disableErrorReporting: true,
    teardown: (exit, onExit) => onExit(Exit.match(exit, { onSuccess: Number, onFailure: () => 2 })),
  })
