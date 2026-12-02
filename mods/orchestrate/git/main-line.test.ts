// @reads all
// @reads-reason nonliteral subprocess arguments at mods/orchestrate/git/main-line.test.ts: spawnSync(["git", "-C", repo, ...args], { env: ENV, stdin: "ignore", stdout: "pipe", stderr: "i
// The default branch read by git in scratch repositories this test makes with git plumbing and removes: the
// MainLine laws (laws.ts) over real git, as memory/main-line.test.ts runs them over the memory line.
import { describe, expect } from "bun:test"
import { env as processEnv, spawnSync, write } from "bun"
import { Effect } from "effect"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { MainLine } from "../service.ts"
import { gitInit } from "../../../tests/git-repo.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { scratch } from "../../../tests/scratch.ts"
import { mainLineLaws } from "../laws.ts"
import * as GitMainLine from "./main-line.ts"

const ENV = {
  PATH: processEnv["PATH"] ?? "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t.invalid",
}

/** Git in `repo`: its output, trimmed. */
const git = (repo: string, args: ReadonlyArray<string>) =>
  spawnSync(["git", "-C", repo, ...args], { env: ENV, stdin: "ignore", stdout: "pipe", stderr: "ignore" }).stdout.toString().trim()

mainLineLaws(
  "git's MainLine over scratch repositories",
  Effect.gen(function* () {
    const held = yield* Effect.acquireRelease(
      Effect.sync(() => scratch("main-line-")),
      (dir) => Effect.sync(() => dir[Symbol.dispose]()),
    )
    return {
      layer: GitMainLine.layer,
      repository: (name: string, branch: string, merges: number) =>
        Effect.sync(() => {
          const checkout = `${held.path}/${name}`
          gitInit(checkout, ["-q", "-b", branch], ENV)
          const tree = git(checkout, ["mktree"])
          const commit = (parents: ReadonlyArray<string>, message: string) => git(checkout, ["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent]), "-m", message])
          const line = [commit([], "root")]
          const tips: Array<string> = []
          for (let n = 0; n < merges; n += 1) {
            const head = line.at(-1) ?? ""
            const tip = commit([head], `tip ${n}`)
            tips.push(tip)
            line.push(commit([head, tip], `Merge branch 'feat/u${n}'`))
          }
          git(checkout, ["update-ref", `refs/heads/${branch}`, line.at(-1) ?? ""])
          return { checkout, line, tips }
        }),
      origin: (checkout: string, sha: string) =>
        Effect.sync(() => {
          git(checkout, ["update-ref", "refs/remotes/origin/main", sha])
          git(checkout, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"])
        }),
      plain: Effect.as(
        Effect.promise(() => write(`${held.path}/plain/.keep`, "", { createPath: true })),
        `${held.path}/plain`,
      ),
    }
  }),
)

describe("git's MainLine.mergeCandidate", () => {
  effectTest(
    "merges lane heads from separate checkouts onto base (one lane fast-forwards), moves a lane to the candidate, and fails cleanly on conflict",
    Effect.gen(function* () {
      const held = yield* Effect.acquireRelease(
        Effect.sync(() => scratch("merge-cand-")),
        (dir) => Effect.sync(() => dir[Symbol.dispose]()),
      )
      const baseRepo = `${held.path}/base`
      gitInit(baseRepo, ["-q", "-b", "main"], ENV)
      yield* Effect.promise(() => write(`${baseRepo}/shared.txt`, "base\n", { createPath: true }))
      git(baseRepo, ["add", "shared.txt"])
      git(baseRepo, ["commit", "-q", "-m", "root"])
      const baseSha = git(baseRepo, ["rev-parse", "HEAD"])

      const makeLane = (name: string, branch: string, file: string, content: string) =>
        Effect.gen(function* () {
          const dir = `${held.path}/${name}`
          spawnSync(["git", "clone", "-q", baseRepo, dir], { env: ENV, stdin: "ignore", stdout: "ignore", stderr: "ignore" })
          git(dir, ["checkout", "-q", "-b", branch])
          yield* Effect.promise(() => write(`${dir}/${file}`, content, { createPath: true }))
          git(dir, ["add", file])
          git(dir, ["commit", "-q", "-m", `feat: ${name}`])
          return { path: dir, branch, head: git(dir, ["rev-parse", "HEAD"]) }
        })

      const laneA = yield* makeLane("lane-a", "feat/a", "a.txt", "from a\n")
      const laneB = yield* makeLane("lane-b", "feat/b", "b.txt", "from b\n")
      const verifyOk = `${held.path}/verify-ok`
      spawnSync(["git", "clone", "-q", baseRepo, verifyOk], { env: ENV, stdin: "ignore", stdout: "ignore", stderr: "ignore" })
      git(verifyOk, ["checkout", "-q", "--detach", baseSha])

      const main = yield* MainLine
      const mergedHead = yield* main.mergeCandidate(verifyOk, baseSha, [
        { unit: "a", path: laneA.path, head: laneA.head, branch: laneA.branch },
        { unit: "b", path: laneB.path, head: laneB.head, branch: laneB.branch },
      ])
      expect(mergedHead).toMatch(/^[0-9a-f]{40}$/)
      expect(mergedHead).not.toBe(baseSha)
      expect(git(verifyOk, ["show", "HEAD:a.txt"])).toBe("from a")
      expect(git(verifyOk, ["show", "HEAD:b.txt"])).toBe("from b")
      // A land moves a lane, fast-forward only, to the candidate its batch accepted: main then fast-forwards to it.
      expect(yield* main.advance(laneA.path, verifyOk, mergedHead)).toBe(true)
      expect(git(laneA.path, ["rev-parse", "HEAD"])).toBe(mergedHead)
      // One lane over its base fast-forwards: the candidate is the lane head itself, the commit its land pushes.
      const verifyOne = `${held.path}/verify-one`
      spawnSync(["git", "clone", "-q", baseRepo, verifyOne], { env: ENV, stdin: "ignore", stdout: "ignore", stderr: "ignore" })
      git(verifyOne, ["checkout", "-q", "--detach", baseSha])
      expect(yield* main.mergeCandidate(verifyOne, baseSha, [{ unit: "b", path: laneB.path, head: laneB.head, branch: laneB.branch }])).toBe(laneB.head)

      const laneC = yield* makeLane("lane-c", "feat/c", "shared.txt", "from c\n")
      const laneD = yield* makeLane("lane-d", "feat/d", "shared.txt", "from d\n")
      const verifyConflict = `${held.path}/verify-conflict`
      spawnSync(["git", "clone", "-q", baseRepo, verifyConflict], { env: ENV, stdin: "ignore", stdout: "ignore", stderr: "ignore" })
      git(verifyConflict, ["checkout", "-q", "--detach", baseSha])

      const conflict = yield* Effect.flip(
        main.mergeCandidate(verifyConflict, baseSha, [
          { unit: "c", path: laneC.path, head: laneC.head, branch: laneC.branch },
          { unit: "d", path: laneD.path, head: laneD.head, branch: laneD.branch },
        ]),
      )
      expect(conflict._tag).toBe("CandidateMergeConflict")
      expect(conflict.unit).toBe("d")
      expect(git(verifyConflict, ["status", "--porcelain"])).toBe("")
    }).pipe(Effect.scoped, Effect.provide(GitMainLine.layer)),
    hangGuard("process-fixture"),
  )
})