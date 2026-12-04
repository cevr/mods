// What the paths and hashes a reply names are, on the session's host: the
// server half of the reply links (mods/prime/links.ts), answering the RPC
// `LINKS`. A path is the file or directory it names, absolute, ~/ or relative
// to the session's directory, else to its worktree (the git top level), by its
// real path. A hash is a commit of the session's repository, else of another
// checkout of the same project (a lane under `.work/<repo>/` or `.rifts/<repo>/`
// beside the base), with the repository's default branch read from it
// (`origin/HEAD`, else `init.defaultBranch`), never assumed, and whether the
// commit is on it. git runs by argv, `--end-of-options` before a word from the
// reply, with no shell; nothing is written.
import { Array as Arr, Config, Effect, FileSystem, Option, Path } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { type Candidate, Resolution } from "../links.ts"

/** How many sibling checkouts a hash is looked for in, at most. */
export const CHECKOUTS_MAX = 64

const git = Effect.fn("LinkResolver.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const command = ChildProcess.make("git", ["-C", cwd, ...args], {
    env: { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    extendEnv: true,
    stdin: "ignore",
    forceKillAfter: "2 seconds",
  })
  return yield* spawner.string(command).pipe(
    Effect.map((out) => Option.liftPredicate(out.trim(), (text) => text !== "")),
    Effect.orElseSucceed(() => Option.none<string>()),
  )
})

const succeeds = Effect.fn("LinkResolver.succeeds")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const command = ChildProcess.make("git", ["-C", cwd, ...args], { extendEnv: true, stdin: "ignore", forceKillAfter: "2 seconds" })
  return yield* spawner.exitCode(command).pipe(
    Effect.map((code) => Number(code) === 0),
    Effect.orElseSucceed(() => false),
  )
})

/** The git top level of `directory`, when it is in a repository. */
export const toplevelOf = (directory: string) => git(directory, ["rev-parse", "--show-toplevel"])

/**
 * The folders that may hold the other checkouts of `toplevel`'s project: a lane
 * `<p>/.work/<repo>/<lane>` has its base `<p>/<repo>` and its siblings; a base
 * `<p>/<repo>` has `<p>/.work/<repo>/*` and `<p>/.rifts/<repo>/*`.
 */
export function laneFolders(toplevel: string): { readonly base: string; readonly folders: ReadonlyArray<string> } {
  const lane = /^(.*)\/\.(?:work|rifts)\/([^/]+)\/[^/]+$/.exec(toplevel)
  const parent = toplevel.slice(0, Math.max(0, toplevel.lastIndexOf("/")))
  const name = toplevel.slice(toplevel.lastIndexOf("/") + 1)
  return Option.match(Option.fromNullishOr(lane), {
    onSome: (match) => ({ base: `${match[1]}/${match[2]}`, folders: [`${match[1]}/.work/${match[2]}`, `${match[1]}/.rifts/${match[2]}`] }),
    onNone: () => ({ base: toplevel, folders: [`${parent}/.work/${name}`, `${parent}/.rifts/${name}`] }),
  })
}

/** Every checkout a hash is looked for in, the session's own first, then its base, then the lanes beside them. */
const checkoutsOf = Effect.fn("LinkResolver.checkouts")(function* (toplevel: string) {
  const fs = yield* FileSystem.FileSystem
  const { base, folders } = laneFolders(toplevel)
  const lanes = yield* Effect.forEach(folders, (folder) =>
    fs.readDirectory(folder).pipe(
      Effect.map((names) => names.toSorted().map((name) => `${folder}/${name}`)),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    ),
  )
  return Arr.dedupe([toplevel, base, ...lanes.flat()]).slice(0, CHECKOUTS_MAX)
})

/** The repository's default branch as a ref to diff against: `origin/HEAD`'s target, else `init.defaultBranch` when that branch exists; empty when it names none. */
export const defaultRef = Effect.fn("LinkResolver.defaultRef")(function* (checkout: string) {
  const remote = yield* git(checkout, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])
  if (Option.isSome(remote)) return remote.value
  const configured = yield* git(checkout, ["config", "--get", "init.defaultBranch"])
  const local = yield* Effect.forEach(Option.toArray(configured), (branch) =>
    Effect.map(succeeds(checkout, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]), (found) => Option.liftPredicate(branch, () => found)),
  )
  return Option.getOrElse(Option.flatten(Option.fromNullishOr(local[0])), () => "")
})

/**
 * The commit `hash` names in `checkout`, as a resolution: its full id, whether it has a parent, the default ref and
 * whether it is on it. With a remote that is `origin/<default>` only: a checkout's local default branch can hold
 * commits that never landed.
 */
const commitIn = Effect.fn("LinkResolver.commitIn")(function* (checkout: string, hash: string) {
  const sha = yield* git(checkout, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${hash}^{commit}`])
  if (Option.isNone(sha)) return Option.none<Resolution>()
  const parent = yield* succeeds(checkout, ["rev-parse", "--verify", "--quiet", `${sha.value}^`])
  const base = yield* defaultRef(checkout)
  const on = yield* Effect.forEach(Arr.filter([base], (ref) => ref !== ""), (ref) => succeeds(checkout, ["merge-base", "--is-ancestor", sha.value, ref]))
  return Option.some(Resolution.cases.Commit.make({ sha: sha.value, checkout, parent, base, landed: on.some(Boolean) }))
})

/** The first of `checkouts` (in order) where `hash` names a commit, asking no further once one does. */
const firstCommit = (checkouts: ReadonlyArray<string>, hash: string): Effect.Effect<Option.Option<Resolution>, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Arr.match(checkouts, {
    onEmpty: () => Effect.succeed(Option.none()),
    onNonEmpty: ([head, ...rest]) => Effect.flatMap(commitIn(head, hash), Option.match({ onSome: (hit) => Effect.succeed(Option.some(hit)), onNone: () => firstCommit(rest, hash) })),
  })

/** A path from the reply as the file or directory it names (by its real path), or missing. */
const pathIn = Effect.fn("LinkResolver.pathIn")(function* (directory: string, toplevel: Option.Option<string>, typed: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* Config.String("HOME").pipe(Effect.orElseSucceed(() => ""))
  const tries = Arr.match([typed.startsWith("~/"), path.isAbsolute(typed)], {
    onEmpty: () => [],
    onNonEmpty: ([tilde, absolute]) => {
      if (tilde) return [path.join(home, typed.slice(2))]
      if (absolute) return [typed]
      return [path.resolve(directory, typed), ...Option.toArray(Option.map(toplevel, (top) => path.resolve(top, typed)))]
    },
  })
  const found = yield* Effect.forEach(tries, (candidate) =>
    fs.stat(candidate).pipe(
      Effect.flatMap((info) => Effect.map(fs.realPath(candidate), (real) => Option.some({ real, directory: info.type === "Directory", file: info.type === "File" }))),
      Effect.orElseSucceed(() => Option.none<{ readonly real: string; readonly directory: boolean; readonly file: boolean }>()),
    ),
  )
  return Option.match(Arr.findFirst(found, Option.isSome), {
    onNone: (): Resolution => Resolution.cases.Missing.make({}),
    onSome: (hit): Resolution =>
      Option.match(Option.filter(hit, (entry) => entry.file), {
        onSome: (entry) => Resolution.cases.File.make({ path: entry.real }),
        onNone: () => Option.match(Option.filter(hit, (entry) => entry.directory), { onSome: () => Resolution.cases.Directory.make({}), onNone: () => Resolution.cases.Missing.make({}) }),
      }),
  })
})

/** Each candidate's resolution, in order, from the session's `directory`: a pull request needs none (Missing stands in). */
export const resolve = Effect.fn("LinkResolver.resolve")(function* (directory: string, candidates: ReadonlyArray<Candidate>) {
  const toplevel = yield* toplevelOf(directory)
  const hashes = candidates.some((candidate) => candidate._tag === "Hash")
  const checkouts = yield* Option.match(Option.filter(toplevel, () => hashes), { onNone: () => Effect.succeed<ReadonlyArray<string>>([]), onSome: checkoutsOf })
  return yield* Effect.forEach(
    candidates,
    (candidate): Effect.Effect<Resolution, never, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner> => {
      if (candidate._tag === "Path") return pathIn(directory, toplevel, candidate.path)
      if (candidate._tag === "Pull") return Effect.succeed<Resolution>(Resolution.cases.Missing.make({}))
      return Effect.map(firstCommit(checkouts, candidate.raw), Option.getOrElse((): Resolution => Resolution.cases.Missing.make({})))
    },
    { concurrency: 4 },
  )
})

/** This host's name (`hostname`), empty when it does not say. */
export const hostName = Effect.fn("LinkResolver.hostName")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* spawner.string(ChildProcess.make("hostname", [], { stdin: "ignore", forceKillAfter: "2 seconds" })).pipe(
    Effect.map((out) => out.trim()),
    Effect.orElseSucceed(() => ""),
  )
})
