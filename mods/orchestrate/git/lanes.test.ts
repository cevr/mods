// Unit tests for mods/orchestrate/git/lanes.ts: direct .git metadata reading (HEAD, loose refs, packed-refs,
// .git/config branch description & orchestrate-lane mark) without spawning git subprocesses.
import { describe, expect, test } from "bun:test"
import { env as processEnv, spawnSync, write } from "bun"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, FileSystem, Option } from "effect"
import { it } from "effect-bun-test"
import { gitInit } from "../../../tests/git-repo.ts"
import { scratch as scratchDir } from "../../../tests/scratch.ts"
import { LaneReader } from "../service.ts"
import * as GitLanes from "./lanes.ts"

const GIT_ENV = {
  PATH: Option.getOrElse(Option.fromUndefinedOr(processEnv["PATH"]), () => "/usr/bin:/bin"),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t.invalid",
}

const git = (repo: string, args: ReadonlyArray<string>) =>
  spawnSync(["git", "-C", repo, ...args], { env: GIT_ENV, stdin: "ignore", stdout: "pipe", stderr: "ignore" }).stdout.toString().trim()

describe("GitLanes.parseBranchConfig", () => {
  test("extracts purpose for current branch and madeOn matching exact lane path", () => {
    const cfg = [
      "[core]",
      "\trepositoryformatversion = 0",
      '[branch "feat/other"]',
      "\tdescription = Other purpose",
      "\torchestrate-lane = /scratch/.work/repo/other",
      '[branch "feat/billing"]',
      "\tdescription = Bill each seat once",
      "\torchestrate-lane = /scratch/.work/repo/billing",
      '[branch "feat/copied"]',
      "\torchestrate-lane = /scratch/.work/repo/elsewhere",
    ].join("\n")

    expect(GitLanes.parseBranchConfig(cfg, "/scratch/.work/repo/billing", Option.some("feat/billing"))).toEqual({
      purpose: "Bill each seat once",
      madeOn: "feat/billing",
    })
    // A clone from another lane does not inherit its orchestrate-lane mark.
    expect(GitLanes.parseBranchConfig(cfg, "/scratch/.work/repo/billing-clone", Option.some("feat/billing"))).toEqual({
      purpose: "Bill each seat once",
    })
    // Detached HEAD keeps madeOn but has no current branch description.
    expect(GitLanes.parseBranchConfig(cfg, "/scratch/.work/repo/billing", Option.none())).toEqual({
      madeOn: "feat/billing",
    })
  })
})

describe("GitLanes.readGitMeta", () => {
  it.scopedLive("reads branch, short head, packed-refs, detached HEAD, purpose and madeOn directly from .git", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => scratchDir("git-lanes-meta-")),
        (d) => Effect.sync(() => d[Symbol.dispose]()),
      )
      const repo = `${dir.path}/billing`
      gitInit(repo, ["-q", "-b", "feat/billing"], GIT_ENV)
      yield* Effect.promise(() => write(`${repo}/a.txt`, "hello\n"))
      git(repo, ["add", "a.txt"])
      git(repo, ["commit", "-q", "-m", "initial"])
      const fullHead = git(repo, ["rev-parse", "HEAD"])
      git(repo, ["config", "branch.feat/billing.description", "Bill each seat once"])
      git(repo, ["config", "branch.feat/billing.orchestrate-lane", repo])

      // Loose ref
      const loose = yield* GitLanes.readGitMeta(repo)
      expect(loose.git).toBe(true)
      expect(loose.branch).toBe("feat/billing")
      expect(loose.head).toBe(fullHead.slice(0, 7))
      expect(loose.purpose).toBe("Bill each seat once")
      expect(loose.madeOn).toBe("feat/billing")

      // Packed refs
      git(repo, ["pack-refs", "--all"])
      const packed = yield* GitLanes.readGitMeta(repo)
      expect(packed.branch).toBe("feat/billing")
      expect(packed.head).toBe(fullHead.slice(0, 7))

      // Detached HEAD
      git(repo, ["checkout", "-q", "--detach", fullHead])
      const detached = yield* GitLanes.readGitMeta(repo)
      expect(Option.fromUndefinedOr(detached.branch)).toEqual(Option.none())
      expect(detached.head).toBe(fullHead.slice(0, 7))
      expect(detached.madeOn).toBe("feat/billing")
      expect(Option.fromUndefinedOr(detached.purpose)).toEqual(Option.none())

      // Non-git directory
      const plain = `${dir.path}/not-a-repo`
      yield* fs.makeDirectory(plain, { recursive: true })
      expect((yield* GitLanes.readGitMeta(plain)).git).toBe(false)
    }).pipe(Effect.provide(BunServices.layer)),
  )
})

describe("GitLanes.layer fallback", () => {
  it.scopedLive("returns Option.none() for a directory outside any registered work base", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => scratchDir("git-lanes-unreg-")),
        (d) => Effect.sync(() => d[Symbol.dispose]()),
      )
      const reader = yield* LaneReader
      const res = yield* reader.listFast(dir.path, { includeState: false })
      expect(Option.isNone(res)).toBe(true)
    }).pipe(Effect.provide(GitLanes.layer)),
  )
})
