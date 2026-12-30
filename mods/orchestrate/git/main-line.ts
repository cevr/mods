// The default branch of a checkout, read by git: its name and head, its first-parent merges, and a range's commits. Every
// read is a git command at the call, local refs as they are; one that fails reads as none.
import { env as processEnv, readableStreamToText, spawn } from "bun"
import { Array as Arr, Effect, Layer, Option } from "effect"
import { type LaneBaseSync, MainLine } from "../service.ts"
import type { Merge } from "../tools.ts"

/** A finished git command: its exit code and its output, trimmed; none when it does not start. */
const run = (cwd: string, args: ReadonlyArray<string>): Effect.Effect<Option.Option<{ readonly code: number; readonly text: string }>> =>
  Effect.try(() => spawn(["git", "-C", cwd, ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore" })).pipe(
    Effect.flatMap((child) => Effect.all({ code: Effect.tryPromise(() => child.exited), text: Effect.tryPromise(() => readableStreamToText(child.stdout)) }, { concurrency: 2 })),
    Effect.map(({ code, text }) => Option.some({ code, text: text.trim() })),
    Effect.orElseSucceed(() => Option.none()),
  )

/** Maximum time (ms) a lane's origin fetch may wait before proceeding offline. */
const LANE_FETCH_TIMEOUT_MS = 5_000

/** A git command bounded by `timeoutMs` and non-interactive (never blocks on a terminal prompt). */
const runBounded = (cwd: string, args: ReadonlyArray<string>, timeoutMs: number): Effect.Effect<Option.Option<{ readonly code: number; readonly text: string }>> =>
  Effect.scoped(
    Effect.gen(function* () {
      const child = yield* Effect.acquireRelease(
        Effect.try(() =>
          spawn(["git", "-C", cwd, ...args], {
            stdin: "ignore",
            stdout: "pipe",
            stderr: "ignore",
            env: { ...processEnv, GIT_TERMINAL_PROMPT: "0" },
          }),
        ),
        (proc) =>
          Effect.try(() => {
            if (Option.isNone(Option.fromNullishOr(proc.exitCode))) proc.kill()
          }).pipe(Effect.ignore),
      )
      const done = Effect.all(
        { code: Effect.tryPromise(() => child.exited), text: Effect.tryPromise(() => readableStreamToText(child.stdout)) },
        { concurrency: 2 },
      ).pipe(Effect.map(({ code, text }) => Option.some({ code, text: text.trim() })))
      return yield* Effect.timeoutOption(done, timeoutMs).pipe(Effect.map(Option.flatten))
    }),
  ).pipe(Effect.orElseSucceed(() => Option.none()))

/** Resolves origin's default branch ref and commit in `cwd` (origin/HEAD, else origin/main, else origin/master). */
const originDefaultOf = (cwd: string, fallbackBranch: Option.Option<string>) =>
  Effect.gen(function* () {
    const sym = yield* git(cwd, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"])
    const candidates = Arr.dedupe([
      ...Option.toArray(Option.filter(sym, (ref) => ref.startsWith("refs/remotes/origin/"))),
      "refs/remotes/origin/main",
      "refs/remotes/origin/master",
      ...Option.toArray(Option.map(fallbackBranch, (branch) => `refs/remotes/origin/${branch}`)),
    ])
    for (const fullRef of candidates) {
      const sha = yield* git(cwd, ["rev-parse", "--verify", "--quiet", `${fullRef}^{commit}`])
      if (Option.isSome(sha) && FULL.test(sha.value)) {
        const short = fullRef.replace(/^refs\/remotes\//, "")
        return Option.some({ fullRef, short, head: sha.value })
      }
    }
    return Option.none<{ readonly fullRef: string; readonly short: string; readonly head: string }>()
  })

/** Advances a newly made lane to `originRef` when base is behind and clean of its own commits, else reports behind/ahead/diverged. */
const syncAgainstOrigin = (lanePath: string, originRef: { readonly fullRef: string; readonly short: string; readonly head: string }) =>
  Effect.gen(function* (): Effect.fn.Return<LaneBaseSync> {
    const counts = yield* git(lanePath, ["rev-list", "--left-right", "--count", `HEAD...${originRef.fullRef}`])
    if (Option.isNone(counts)) return { kind: "current", ref: originRef.short }
    const parts = counts.value.split(/\s+/)
    const ahead = Number(parts[0] ?? "0")
    const behind = Number(parts[1] ?? "0")
    if (!Number.isFinite(ahead) || !Number.isFinite(behind) || (ahead === 0 && behind === 0)) return { kind: "current", ref: originRef.short }
    if (ahead > 0 && behind === 0) return { kind: "ahead", ref: originRef.short, ahead }
    if (ahead > 0 && behind > 0) return { kind: "diverged", ref: originRef.short, behind, ahead }
    // ahead === 0 && behind > 0: never clobber uncommitted tracked changes copied from a dirty base checkout.
    const trackedDirty = yield* git(lanePath, ["status", "--porcelain", "--untracked-files=no"])
    if (Option.exists(trackedDirty, (text) => text !== "")) return { kind: "behind", ref: originRef.short, behind }
    const reset = yield* run(lanePath, ["reset", "--quiet", "--hard", originRef.head])
    if (Option.exists(reset, (r) => r.code === 0) && Option.contains(yield* commitAt(lanePath, "HEAD"), originRef.head)) {
      return { kind: "advanced", ref: originRef.short, behind, head: originRef.head.slice(0, 7), fullHead: originRef.head }
    }
    return { kind: "behind", ref: originRef.short, behind }
  })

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
    prepareLaneBase: Effect.fn("MainLine.prepareLaneBase")(function* (lanePath: string, baseCheckout: string, _branch: string): Effect.fn.Return<LaneBaseSync> {
      const originUrl = yield* git(lanePath, ["remote", "get-url", "origin"])
      if (Option.isNone(originUrl) || originUrl.value === "") return { kind: "no-remote" }
      const fetched = yield* runBounded(lanePath, ["fetch", "--quiet", "--no-tags", "origin"], LANE_FETCH_TIMEOUT_MS)
      const baseBranch = yield* git(baseCheckout, ["branch", "--show-current"]).pipe(Effect.map(Option.filter((b) => b !== "")))
      const originRef = yield* originDefaultOf(lanePath, baseBranch)
      if (Option.isNone(fetched) || fetched.value.code !== 0) {
        return Option.match(originRef, {
          onNone: (): LaneBaseSync => ({ kind: "offline" }),
          onSome: (ref): LaneBaseSync => ({ kind: "offline", ref: ref.short }),
        })
      }
      if (Option.isNone(originRef)) return { kind: "no-remote" }
      return yield* syncAgainstOrigin(lanePath, originRef.value)
    }),
  }),
)
