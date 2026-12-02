// The default branch of a checkout, read by git: its name and head, its first-parent merges, and a range's commits. Every
// read is a git command at the call, local refs as they are; one that fails reads as none.
import { readableStreamToText, spawn } from "bun"
import { Effect, Layer, Option } from "effect"
import { CandidateMergeConflict, type CandidateUnit, MainLine } from "../service.ts"
import type { Merge } from "../tools.ts"

/** A finished git command: its exit code and its output, trimmed; none when it does not start. */
const run = (cwd: string, args: ReadonlyArray<string>): Effect.Effect<Option.Option<{ readonly code: number; readonly text: string }>> =>
  Effect.try(() => spawn(["git", "-C", cwd, ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore" })).pipe(
    Effect.flatMap((child) => Effect.all({ code: Effect.tryPromise(() => child.exited), text: Effect.tryPromise(() => readableStreamToText(child.stdout)) }, { concurrency: 2 })),
    Effect.map(({ code, text }) => Option.some({ code, text: text.trim() })),
    Effect.orElseSucceed(() => Option.none()),
  )

/** A finished git command capturing both stdout and stderr (for merge diagnostics). */
const runWithError = (cwd: string, args: ReadonlyArray<string>): Effect.Effect<Option.Option<{ readonly code: number; readonly out: string; readonly err: string }>> =>
  Effect.try(() => spawn(["git", "-C", cwd, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })).pipe(
    Effect.flatMap((child) =>
      Effect.all(
        { code: Effect.tryPromise(() => child.exited), out: Effect.tryPromise(() => readableStreamToText(child.stdout)), err: Effect.tryPromise(() => readableStreamToText(child.stderr)) },
        { concurrency: 3 },
      ),
    ),
    Effect.map(({ code, out, err }) => Option.some({ code, out: out.trim(), err: err.trim() })),
    Effect.orElseSucceed(() => Option.none()),
  )

/** A git command's output when it exits 0. */
const git = (cwd: string, args: ReadonlyArray<string>) => run(cwd, args).pipe(Effect.map((ran) => Option.map(Option.filter(ran, (each) => each.code === 0), (each) => each.text)))

const FULL = /^[0-9a-f]{40}$/

/** The full commit `rev` names in `cwd`. */
const commitAt = (cwd: string, rev: string) => git(cwd, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]).pipe(Effect.map(Option.filter((sha) => FULL.test(sha))))

/** The default branch: origin's (`origin/HEAD`'s target), else `main`, else `master`, by name and ref. */
const defaultBranch = Effect.fn("MainLine.defaultBranch")(function* (cwd: string) {
  const origin = yield* git(cwd, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"])
  if (Option.isSome(origin) && Option.isSome(yield* commitAt(cwd, origin.value)))
    return Option.some({ branch: origin.value.replace(/^refs\/remotes\/origin\//, ""), ref: origin.value })
  for (const branch of ["main", "master"]) {
    if (Option.isSome(yield* commitAt(cwd, `refs/heads/${branch}`))) return Option.some({ branch, ref: `refs/heads/${branch}` })
  }
  return Option.none<{ readonly branch: string; readonly ref: string }>()
})

export const layer = Layer.succeed(
  MainLine,
  MainLine.of({
    tip: Effect.fn("MainLine.tip")(function* (checkout: string, at: Option.Option<string>) {
      const found = yield* defaultBranch(checkout)
      if (Option.isNone(found)) return Option.none()
      const head = yield* commitAt(checkout, Option.getOrElse(at, () => found.value.ref))
      return Option.map(head, (sha) => ({ branch: found.value.branch, head: sha }))
    }),
    merges: Effect.fn("MainLine.merges")(function* (checkout: string, head: string, base: Option.Option<string>, limit: number) {
      const range = Option.match(base, { onNone: () => head, onSome: (from) => `${from}..${head}` })
      const listed = yield* git(checkout, ["log", "--first-parent", "--merges", `--max-count=${limit}`, "--format=%H %P%x09%s", range, "--"])
      return Option.getOrElse(listed, () => "")
        .split("\n")
        .filter((line) => line !== "")
        .flatMap((line): ReadonlyArray<Merge> => {
          const [shas = "", subject = ""] = line.split("\t")
          const [sha = "", parent = ""] = shas.split(" ")
          return Option.toArray(Option.liftPredicate({ sha, parent, subject }, () => FULL.test(sha)))
        })
    }),
    between: Effect.fn("MainLine.between")(function* (checkout: string, base: string, head: string) {
      const listed = yield* git(checkout, ["rev-list", `${base}..${head}`, "--"])
      return Option.getOrElse(listed, () => "")
        .split("\n")
        .filter((sha) => FULL.test(sha))
    }),
    commitOf: (checkout, rev) => commitAt(checkout, rev),
    mergeCandidate: Effect.fn("MainLine.mergeCandidate")(function* (verifyCheckout: string, base: string, units: ReadonlyArray<CandidateUnit>) {
      for (const each of units) {
        const present = yield* commitAt(verifyCheckout, each.head)
        if (Option.isNone(present)) {
          const ref = Option.match(Option.fromUndefinedOr(each.branch), { onNone: () => "HEAD", onSome: (branch) => `refs/heads/${branch}` })
          yield* run(verifyCheckout, ["fetch", "--no-tags", each.path, ref])
          if (Option.isNone(yield* commitAt(verifyCheckout, each.head))) {
            yield* run(verifyCheckout, ["fetch", "--no-tags", each.path, "HEAD"])
          }
        }
        const resolved = yield* commitAt(verifyCheckout, each.head)
        if (Option.isNone(resolved)) {
          return yield* new CandidateMergeConflict({ unit: each.unit, head: each.head, message: `commit ${each.head} could not be fetched from ${each.path}` })
        }
        const merged = yield* runWithError(verifyCheckout, [
          "-c",
          "user.name=orchestrate",
          "-c",
          "user.email=orchestrate@local",
          "merge",
          "--no-edit",
          // A unit whose lane already holds the base fast-forwards: the candidate is then its own lane head, the
          // very commit its land pushes.
          "--ff",
          resolved.value,
        ])
        if (Option.isNone(merged) || merged.value.code !== 0) {
          yield* run(verifyCheckout, ["merge", "--abort"])
          const message = Option.match(merged, {
            onNone: () => "git merge could not start",
            onSome: (ran) => {
              if (ran.err !== "") return ran.err
              if (ran.out !== "") return ran.out
              return `git merge exited ${ran.code}`
            },
          })
          return yield* new CandidateMergeConflict({ unit: each.unit, head: each.head, message })
        }
      }
      const head = yield* commitAt(verifyCheckout, "HEAD")
      return Option.getOrElse(head, () => base)
    }),
    fetch: (checkout) => Effect.asVoid(run(checkout, ["fetch", "--quiet", "--no-tags", "origin"])),
    advance: Effect.fn("MainLine.advance")(function* (lane: string, from: string, head: string) {
      if (Option.isNone(yield* commitAt(lane, head))) yield* run(lane, ["fetch", "--no-tags", from, "HEAD"])
      yield* run(lane, ["merge", "--ff-only", "--quiet", head])
      return Option.exists(yield* commitAt(lane, "HEAD"), (at) => at === head)
    }),
  }),
)
