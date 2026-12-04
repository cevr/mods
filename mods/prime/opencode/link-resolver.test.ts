// The server half of reply links on real files and real git repositories in a
// scratch folder: a project whose default branch is `trunk` (read from
// origin/HEAD, never assumed), its base checkout and a lane beside it under
// `.work/<repo>/`. Paths resolve from the session's directory, else its
// worktree; a hash resolves in the session's checkout, else in a lane.
import { expect } from "bun:test"
import { Effect, FileSystem } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { hostServices } from "../../../sim/host-services.ts"
import * as Seed from "../../../sim/seed.ts"
import { gitClone, gitInit, withProcessEnv } from "../../../tests/git-repo.ts"
import { Candidate, Resolution } from "../links.ts"
import { defaultRef, laneFolders, resolve } from "./link-resolver.ts"

const ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
}
const GIT_ENV = withProcessEnv(ENV)

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
    spawner.string(ChildProcess.make("git", args, { cwd, env: ENV, extendEnv: true, stdin: "ignore", forceKillAfter: "2 seconds" })),
  ).pipe(Effect.map((out) => out.trim()))

/** origin (bare, default branch trunk), the base clone with a landed and an unlanded commit, and a lane with its own commit. */
const project = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "prime-links-" }))
  const seed = `${root}/seed`
  yield* fs.makeDirectory(`${seed}/docs/sub`, { recursive: true })
  yield* Effect.sync(() => gitInit(seed, ["-q", "-b", "trunk"], GIT_ENV))
  yield* fs.writeFileString(`${seed}/docs/plan.md`, "# Plan\n")
  yield* fs.writeFileString(`${seed}/docs/sub/keep.txt`, "x\n")
  yield* git(seed, "add", ".")
  yield* git(seed, "commit", "-q", "-m", "first")
  yield* fs.writeFileString(`${seed}/board.excalidraw`, "{}\n")
  yield* git(seed, "add", ".")
  yield* git(seed, "commit", "-q", "-m", "landed")
  yield* Effect.sync(() => gitClone(seed, `${root}/origin.git`, ["-q", "--bare"], GIT_ENV))
  yield* Effect.sync(() => gitClone(`${root}/origin.git`, `${root}/p/proj`, ["-q"], GIT_ENV))
  const base = `${root}/p/proj`
  const landed = yield* git(base, "rev-parse", "HEAD")
  yield* git(base, "checkout", "-q", "-b", "side")
  yield* git(base, "commit", "-q", "--allow-empty", "-m", "side")
  const side = yield* git(base, "rev-parse", "HEAD")
  yield* git(base, "checkout", "-q", "trunk")
  yield* fs.makeDirectory(`${root}/p/.work/proj`, { recursive: true })
  const lane = `${root}/p/.work/proj/lane-a`
  yield* Effect.sync(() => gitClone(`${root}/origin.git`, lane, ["-q"], GIT_ENV))
  yield* git(lane, "commit", "-q", "--allow-empty", "-m", "lane")
  const laneOnly = yield* git(lane, "rev-parse", "HEAD")
  return { base, lane, landed, side, laneOnly }
})

const path = (raw: string) => Candidate.cases.Path.make({ raw, path: raw })
const hash = (raw: string) => Candidate.cases.Hash.make({ raw })
const commit = (sha: string, checkout: string, landed: boolean) => Resolution.cases.Commit.make({ sha, checkout, parent: true, base: "origin/trunk", landed })

Seed.simulationTest(
  "paths resolve from the directory, else the worktree; a directory and a missing path are said so",
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* project
      const got = yield* resolve(`${fixture.base}/docs`, [path("plan.md"), path("docs/plan.md"), path("sub"), path("gone.md"), path(`${fixture.base}/board.excalidraw`)])
      expect(got).toEqual([
        Resolution.cases.File.make({ path: `${fixture.base}/docs/plan.md` }),
        Resolution.cases.File.make({ path: `${fixture.base}/docs/plan.md` }),
        Resolution.cases.Directory.make({}),
        Resolution.cases.Missing.make({}),
        Resolution.cases.File.make({ path: `${fixture.base}/board.excalidraw` }),
      ])
    }),
  ).pipe(Effect.provide(hostServices)),
)

Seed.simulationTest(
  "a hash is a commit of the session's checkout or of a lane beside it, on the default branch read from the repository or not",
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* project
      expect(yield* defaultRef(fixture.base)).toBe("origin/trunk")
      const got = yield* resolve(fixture.base, [hash(fixture.landed.slice(0, 9)), hash(fixture.side.slice(0, 10)), hash(fixture.laneOnly.slice(0, 8)), hash("0a0a0a0a0a")])
      expect(got).toEqual([
        commit(fixture.landed, fixture.base, true),
        commit(fixture.side, fixture.base, false),
        commit(fixture.laneOnly, fixture.lane, false),
        Resolution.cases.Missing.make({}),
      ])
      // From the lane, the base's own unlanded commit is found in the base.
      expect(yield* resolve(fixture.lane, [hash(fixture.side.slice(0, 10))])).toEqual([commit(fixture.side, fixture.base, false)])
    }),
  ).pipe(Effect.provide(hostServices)),
)

Seed.simulationTest(
  "the folders a project's lanes sit in, from its base or from a lane",
  Effect.sync(() => {
    expect(laneFolders("/d/p/proj")).toEqual({ base: "/d/p/proj", folders: ["/d/p/.work/proj", "/d/p/.rifts/proj"] })
    expect(laneFolders("/d/p/.work/proj/x")).toEqual({ base: "/d/p/proj", folders: ["/d/p/.work/proj", "/d/p/.rifts/proj"] })
  }),
)
