// The default branch of a checkout, read by git: its name and head, its first-parent merges, and a range's commits. Every
// read is a git command at the call, local refs as they are; one that fails reads as none.
import { env as processEnv, file, readableStreamToText, spawn, spawnSync } from "bun"
import { Array as Arr, Effect, Layer, Option } from "effect"
import { CandidateMergeConflict, type CandidateUnit, type LaneBaseSync, LaneStuck, type LockSeen, MainLine } from "../service.ts"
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

/**
 * The lock file git's error names in `lane` (`Unable to create '<path>.lock': File exists.`): whether it is empty and
 * whether a running process has it open, as `lsof` says (unknown when lsof does not run). Git keeps a lock it holds
 * open until it is done, so an empty one no process has open was left by a git that stopped: stale.
 */
const lockOf = (lane: string, said: string): Effect.Effect<Option.Option<LockSeen>> =>
  Effect.gen(function* () {
    const named = Option.fromNullishOr(/Unable to create '([^']+\.lock)': File exists/.exec(said)).pipe(Option.flatMap((found) => Option.fromNullishOr(found[1])))
    if (Option.isNone(named)) return Option.none()
    // The lane's index lock as the lane's own path names it, so the clearing command reads in the lane's terms; any other lock as git named it.
    const listed = yield* git(lane, ["rev-parse", "--git-path", "index.lock"])
    const ours = Option.map(listed, (each) => Option.getOrElse(Option.liftPredicate(each, (path) => path.startsWith("/")), () => `${lane.replace(/\/+$/, "")}/${each}`))
    const path = Option.getOrElse(Option.filter(ours, () => named.value.endsWith("/index.lock")), () => named.value)
    const found = file(path)
    if (!(yield* Effect.promise(() => found.exists()))) return Option.none()
    const held = yield* Effect.try(() => spawnSync(["lsof", "-t", "--", path], { stdin: "ignore", stdout: "pipe", stderr: "ignore" })).pipe(
      Effect.map((ran): LockSeen["held"] => {
        if (ran.exitCode === 0 && ran.stdout.toString().trim() !== "") return "yes"
        if (ran.exitCode === 1) return "no"
        return "unknown"
      }),
      Effect.orElseSucceed((): LockSeen["held"] => "unknown"),
    )
    return Option.some({ path, empty: found.size === 0, held })
  })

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
        let fetchSaid = Option.none<{ readonly code: number; readonly out: string; readonly err: string }>()
        const present = yield* commitAt(verifyCheckout, each.head)
        if (Option.isNone(present)) {
          const ref = Option.match(Option.fromUndefinedOr(each.branch), { onNone: () => "HEAD", onSome: (branch) => `refs/heads/${branch}` })
          fetchSaid = yield* runWithError(verifyCheckout, ["fetch", "--no-tags", each.path, ref])
          if (Option.isNone(yield* commitAt(verifyCheckout, each.head))) {
            fetchSaid = yield* runWithError(verifyCheckout, ["fetch", "--no-tags", each.path, "HEAD"])
          }
        }
        const resolved = yield* commitAt(verifyCheckout, each.head)
        if (Option.isNone(resolved)) {
          // Git's own words for the last fetch, when it said any.
          const said = Option.match(Option.filter(fetchSaid, (ran) => ran.err !== ""), { onNone: () => "", onSome: (ran) => `: ${ran.err}` })
          return yield* new CandidateMergeConflict({ unit: each.unit, head: each.head, message: `commit ${each.head} could not be fetched from ${each.path}${said}` })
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
      type Ran = { readonly code: number; readonly out: string; readonly err: string }
      const fetched: Option.Option<Ran> = yield* Option.match(yield* commitAt(lane, head), {
        onNone: () => runWithError(lane, ["fetch", "--no-tags", from, "HEAD"]),
        onSome: () => Effect.succeedNone,
      })
      const merged = yield* runWithError(lane, ["merge", "--ff-only", "--quiet", head])
      // The lane's head decides, not the exit: a move that happened is one, however git ended.
      if (Option.exists(yield* commitAt(lane, "HEAD"), (at) => at === head)) return
      // The fetch stopped it when it failed and left the commit missing; else the merge did.
      const fetchStopped = Option.filter(fetched, (ran) => ran.code !== 0)
      const stopped = yield* Option.match(fetchStopped, {
        onNone: () => Effect.succeed({ step: `git merge --ff-only ${head}`, ran: merged }),
        onSome: (ran) =>
          Effect.map(commitAt(lane, head), (present) =>
            Option.match(present, { onNone: () => ({ step: `git fetch --no-tags ${from} HEAD`, ran: Option.some(ran) }), onSome: () => ({ step: `git merge --ff-only ${head}`, ran: merged }) }),
          ),
      })
      const { step } = stopped
      const said = Option.match(stopped.ran, {
        onNone: () => "git could not start",
        onSome: (ran) => Option.getOrElse(Arr.findFirst([ran.err, ran.out], (text) => text !== ""), () => `git exited ${ran.code}`),
      })
      const lock = yield* lockOf(lane, said)
      return yield* new LaneStuck({ lane, step, said, ...Option.match(lock, { onNone: () => ({}), onSome: (found) => ({ lock: found }) }) })
    }),
    within: Effect.fn("MainLine.within")(function* (checkout: string, main: string, from: string, candidate: string) {
      if (Option.isNone(yield* commitAt(checkout, candidate))) yield* run(checkout, ["fetch", "--no-tags", "--quiet", from, "HEAD"])
      if (Option.isNone(yield* commitAt(checkout, candidate))) return false
      const outside = yield* git(checkout, ["rev-list", "--no-merges", main, `^${candidate}`, "--"])
      return Option.exists(outside, (listed) => listed === "")
    }),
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
