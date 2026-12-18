// `bun scripts/check-in-box.ts <commit or branch> [--merge <base>] [--limit <minutes>] [--log <file>]`: runs the gate
// (`bun scripts/gate.ts`, with `--merge <base>` the land's merge check) for a head in its own Linux box, so several
// run at once and none takes this machine's cores. It starts a box from the newest image (scripts/box-image.ts)
// whose mods commit is in the head's history, brings the head's commits in as a git bundle (the head may be lane
// work never pushed) with the base's when the image lacks them, runs scripts/check-in-box.sh there (the same gate
// command, OPENCODE_DEV at the box's fork checkout), shows its output as it comes, copies the whole log to `--log`
// when named, and exits with the gate's exit code. The box is always removed: when the gate ends, on a time limit
// (default 30 minutes; exit 124), on Ctrl-C or a kill; and the server deletes it 15 minutes past the limit
// should this process die without its cleanup.
//
// Exit: the gate's; 124 past the limit; 2 could not run (no commit, no image, a box that would not start).
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Clock, Console, Data, Duration, Effect, Exit, FileSystem, Option, Path, Random } from "effect"
import { boxName, createArgs, imageFor, imagesOf, jobOf, run, runShown } from "./box-check.ts"

class Failed extends Data.TaggedError("CheckInBoxFailed")<{ readonly code: number; readonly why: string }> {}

const INSTABOX = "instabox"
const TIMED_OUT = 124
/** How long past the limit the server deletes a box this run could not remove. */
const GRACE_MINUTES = 15

const need = Effect.fn("CheckInBox.need")(function* (command: string, args: ReadonlyArray<string>, cwd: string, why: string) {
  const ran = yield* run(command, args, cwd)
  if (ran.code !== 0) return yield* new Failed({ code: 2, why: `${why}: ${ran.err.trim() || ran.out.trim()}` })
  return ran.out.trim()
})

/** A flag's value, when given. */
export const flagOf = (argv: ReadonlyArray<string>, name: string): Option.Option<string> =>
  Option.flatMap(Option.filter(Option.some(argv.indexOf(name)), (at) => at >= 0), (at) => Arr.get(argv, at + 1))

/** The arguments that are neither a flag nor a flag's value. */
export const positionals = (argv: ReadonlyArray<string>): ReadonlyArray<string> =>
  argv.filter((each, at) => !each.startsWith("--") && !Option.exists(Arr.get(argv, at - 1), (before) => before.startsWith("--")))

const seconds = (from: number, to: number) => `${Math.round((to - from) / 1000)} s`

const commitOf = (rev: string, root: string) => need("git", ["rev-parse", "--verify", `${rev}^{commit}`], root, `no commit ${rev}`)

const isAncestor = (root: string, of: string) =>
  Effect.fn("CheckInBox.isAncestor")(function* (commit: string) {
    return (yield* run("git", ["merge-base", "--is-ancestor", commit, of], root)).code === 0
  })

/** Writes a bundle of the given commits less what the image holds, under throwaway refs it then removes; none when the image holds them all. */
const bundleOf = Effect.fn("CheckInBox.bundleOf")(function* (root: string, file: string, nonce: string, image: string, commits: ReadonlyArray<readonly [string, string]>) {
  const missing: Array<readonly [string, string]> = []
  for (const each of commits) if (!(yield* isAncestor(root, image)(each[1]))) missing.push(each)
  if (missing.length === 0) return false
  const refs = missing.map(([name]) => `refs/check-in-box/${nonce}/${name}`)
  return yield* Effect.acquireUseRelease(
    Effect.forEach(missing, ([name, commit]) => need("git", ["update-ref", `refs/check-in-box/${nonce}/${name}`, commit], root, "git update-ref")),
    () => need("git", ["bundle", "create", "-q", file, ...refs, `^${image}`], root, "git bundle").pipe(Effect.as(true)),
    () => Effect.forEach(refs, (ref) => run("git", ["update-ref", "-d", ref], root), { discard: true }).pipe(Effect.ignore),
  )
})

export const main = Effect.fn("CheckInBox.main")(function* (argv: ReadonlyArray<string>) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url))
  const started = yield* Clock.currentTimeMillis
  const rev = Arr.head(positionals(argv))
  if (Option.isNone(rev)) return yield* new Failed({ code: 2, why: "usage: check-in-box.ts <commit or branch> [--merge <base>] [--limit <minutes>] [--log <file>]" })
  const limit = Number(Option.getOrElse(flagOf(argv, "--limit"), () => "30"))
  if (!Number.isInteger(limit) || limit < 1) return yield* new Failed({ code: 2, why: "--limit takes whole minutes" })
  const base = flagOf(argv, "--merge")
  const head = yield* commitOf(rev.value, root)
  const baseCommit = yield* Option.match(base, { onNone: () => Effect.succeed("-"), onSome: (each) => commitOf(each, root) })
  const images = imagesOf(yield* need(INSTABOX, ["snapshot", "ls", "--json"], root, "instabox snapshot ls"))
  const image = yield* imageFor(images, isAncestor(root, head))
  if (Option.isNone(image)) return yield* new Failed({ code: 2, why: `no mods image in ${head}'s history: make one (bun scripts/box-image.ts)` })
  const nonce = (yield* Random.nextInt).toString(36).slice(-5)
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "check-in-box-" })
  const bundle = path.join(scratch, "check.bundle")
  const commits: ReadonlyArray<readonly [string, string]> = Option.match(base, { onNone: () => [["head", head]], onSome: () => [["head", head], ["base", baseCommit]] })
  const bundled = yield* bundleOf(root, bundle, nonce, image.value.mods, commits)
  const box = boxName(head.slice(0, 8), nonce)
  yield* Console.log(`check-in-box: head ${head}, image ${image.value.name}, box ${box}`)
  return yield* Effect.acquireUseRelease(
    need(INSTABOX, createArgs(box, limit + GRACE_MINUTES, Option.some(image.value.name)), root, "instabox create").pipe(Effect.as(box)),
    () =>
      Effect.gen(function* () {
        const ready = yield* Clock.currentTimeMillis
        yield* Console.log(`check-in-box: box ready in ${seconds(started, ready)}`)
        if (bundled) yield* need(INSTABOX, ["push", box, bundle, "/data/home/check.bundle"], root, "instabox push")
        yield* need(INSTABOX, ["push", box, path.join(root, "scripts/check-in-box.sh"), "/data/home/check-in-box.sh"], root, "instabox push")
        const args = ["bash", "check-in-box.sh", head, Option.getOrElse(base, () => "-"), baseCommit]
        const launched = yield* run(INSTABOX, ["exec", "--background", box, "--", ...args], root)
        const job = jobOf(`${launched.out}${launched.err}`)
        if (Option.isNone(job)) return yield* new Failed({ code: 2, why: `instabox exec named no job: ${launched.err.trim()}` })
        yield* Console.log(`check-in-box: gate job ${job.value} started ${seconds(ready, yield* Clock.currentTimeMillis)} after ready`)
        const ended = yield* Effect.gen(function* () {
          yield* runShown(INSTABOX, ["jobs", "logs", box, job.value, "-f"], root)
          return (yield* run(INSTABOX, ["jobs", "wait", box, job.value], root)).code
        }).pipe(Effect.timeoutOption(Duration.minutes(limit)))
        const done = yield* Clock.currentTimeMillis
        yield* Option.match(flagOf(argv, "--log"), {
          onNone: () => Effect.void,
          onSome: (file) => run(INSTABOX, ["pull", box, `/data/home/.instabox/jobs/${job.value}/out`, path.resolve(file)], root).pipe(Effect.ignore),
        })
        const code = Option.getOrElse(ended, () => TIMED_OUT)
        if (Option.isNone(ended)) yield* Console.error(`check-in-box: the gate passed the ${limit} min limit`)
        yield* Console.log(`check-in-box: gate exit ${code} after ${seconds(ready, done)} in the box, ${seconds(started, done)} in all`)
        return code
      }),
    (made) => run(INSTABOX, ["rm", "--yes", made], root).pipe(Effect.tap((ran) => Console.log(`check-in-box: removed ${made} (exit ${ran.code})`)), Effect.ignore),
  )
}, Effect.scoped)

/** The exit code: the gate's, a failure's, or 2 for anything else (printed). */
export const runMain = (argv: ReadonlyArray<string>) =>
  main(argv).pipe(
    Effect.catch((error) =>
      Option.match(Option.liftPredicate(error, (each) => each instanceof Failed), {
        onSome: (failed) => Console.error(`check-in-box: ${failed.why}`).pipe(Effect.as(failed.code)),
        onNone: () => Console.error(`check-in-box: ${String(error)}`).pipe(Effect.as(2)),
      }),
    ),
  )

if (import.meta.main)
  BunRuntime.runMain(runMain(Bun.argv.slice(2)).pipe(Effect.provide(BunServices.layer)), {
    disableErrorReporting: true,
    teardown: (exit, onExit) => onExit(Exit.match(exit, { onSuccess: Number, onFailure: () => 2 })),
  })
