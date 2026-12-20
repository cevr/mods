// @reads all
// @reads-reason scratch PATH shim counts git subprocess invocations inside GitWorkGit.heads
// Law 2a (WorkGit seam): checking lane heads that are already on main must not spawn O(N) git processes
// as the number of lanes grows from N to 10N.
import { describe, expect } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { env as processEnv, spawnSync, which } from "bun"
import { Array as Arr, Boolean as Bool, Effect, FileSystem, Option, Path, Schema } from "effect"
import { it } from "effect-bun-test"
import { gitInit } from "../../../tests/git-repo.ts"
import { scratch as scratchDir } from "../../../tests/scratch.ts"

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

const encodeStr = Schema.encodeSync(Schema.fromJsonString(Schema.String))
const encodeStrings = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))

describe("GitWorkGit.heads bounded git calls (Law 2a)", () => {
  it.scopedLive("placing N vs 10N on-main lane heads spawns a bounded constant number of git processes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Path.Path
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => scratchDir("work-git-bounded-")),
        (d) => Effect.sync(() => d[Symbol.dispose]()),
      )
      const workGitMod = yield* Effect.orDie(paths.fromFileUrl(new URL("./work-git.ts", import.meta.url)))
      const serviceMod = yield* Effect.orDie(paths.fromFileUrl(new URL("../service.ts", import.meta.url)))
      const lostMod = yield* Effect.orDie(paths.fromFileUrl(new URL("../lost.ts", import.meta.url)))
      const pkgCwd = yield* Effect.orDie(paths.fromFileUrl(new URL("..", import.meta.url)))

      const realGit = Option.getOrElse(Option.fromNullishOr(which("git")), () => "/usr/bin/git")
      const binDir = `${dir.path}/bin`
      const logFile = `${dir.path}/git-calls.log`
      yield* fs.makeDirectory(binDir, { recursive: true })
      const shim = `${binDir}/git`
      yield* fs.writeFileString(shim, `#!/bin/sh\necho "$*" >> "${logFile}"\nexec "${realGit}" "$@"\n`)
      yield* fs.chmod(shim, 0o755)

      const probe = `${dir.path}/probe.ts`
      yield* fs.writeFileString(
        probe,
        [
          `import { Effect } from "effect"`,
          `import * as GitWorkGit from ${encodeStr(workGitMod)}`,
          `import { WorkGit } from ${encodeStr(serviceMod)}`,
          `import { OnMain } from ${encodeStr(lostMod)}`,
          `const [repo, tip, headsJson] = process.argv.slice(2)`,
          `const heads: ReadonlyArray<string> = JSON.parse(headsJson ?? "[]")`,
          `const wanted = heads.map((head) => ({ head, lanes: [repo!] }))`,
          `const seen = await Effect.runPromise(Effect.gen(function* () { return yield* (yield* WorkGit).heads(repo!, tip!, wanted) }).pipe(Effect.provide(GitWorkGit.layer)))`,
          `const ok = wanted.every((w) => { const found = seen.get(w.head); return found !== undefined && OnMain.guards.Landed(found.onMain) })`,
          `if (!ok) { console.error("not all landed"); process.exit(2) }`,
        ].join("\n"),
      )

      const measure = (count: number) =>
        Effect.gen(function* () {
          const repo = `${dir.path}/repo-${count}`
          gitInit(repo, ["-q", "-b", "main"], GIT_ENV)
          const tree = git(repo, ["mktree"])
          const commits: Array<string> = []
          for (let i = 0; i < count; i += 1) {
            const parents = Bool.match(commits.length === 0, {
              onTrue: () => Arr.empty<string>(),
              onFalse: () => ["-p", Option.getOrElse(Arr.last(commits), () => "")],
            })
            commits.push(git(repo, ["commit-tree", tree, ...parents, "-m", `c${i}`]))
          }
          const tip = Option.getOrElse(Arr.last(commits), () => "")
          git(repo, ["update-ref", "refs/heads/main", tip])

          yield* fs.writeFileString(logFile, "")
          const shortHeads = commits.map((c) => c.slice(0, 7))
          const ran = spawnSync([process.execPath, probe, repo, tip, encodeStrings(shortHeads)], {
            cwd: pkgCwd,
            env: { ...processEnv, PATH: `${binDir}:${GIT_ENV.PATH}` },
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          })
          expect(ran.exitCode).toBe(0)
          const text = yield* fs.readFileString(logFile)
          return text.trim().split("\n").filter((l) => l !== "").length
        })

      const smallCalls = yield* measure(5)
      const largeCalls = yield* measure(50)

      // Checking 10x as many on-main heads must not spawn O(N) git processes.
      expect(smallCalls).toBeGreaterThan(0)
      expect(largeCalls).toBe(smallCalls)
      expect(largeCalls).toBeLessThanOrEqual(4)
    }).pipe(Effect.provide(BunServices.layer)),
  )
})
