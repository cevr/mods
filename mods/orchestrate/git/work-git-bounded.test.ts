// @reads all
// @reads-reason scratch PATH shim counts git subprocess invocations inside GitWorkGit.heads
// Law 2a (WorkGit seam): checking lane heads that are already on main must not spawn O(N) git processes
// as the number of lanes grows from N to 10N.
import { describe, expect } from "bun:test"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { env as processEnv, spawnSync, which } from "bun"
import { Effect } from "effect"
import { it } from "effect-bun-test"
import { gitInit } from "../../../tests/git-repo.ts"
import { scratch as scratchDir } from "../../../tests/scratch.ts"

const GIT_ENV = {
  PATH: processEnv["PATH"] ?? "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t.invalid",
}

const git = (repo: string, args: ReadonlyArray<string>) =>
  spawnSync(["git", "-C", repo, ...args], { env: GIT_ENV, stdin: "ignore", stdout: "pipe", stderr: "ignore" }).stdout.toString().trim()

const WORK_GIT_MODULE = new URL("./work-git.ts", import.meta.url).pathname
const SERVICE_MODULE = new URL("../service.ts", import.meta.url).pathname
const LOST_MODULE = new URL("../lost.ts", import.meta.url).pathname

describe("GitWorkGit.heads bounded git calls (Law 2a)", () => {
  it.scopedLive("placing N vs 10N on-main lane heads spawns a bounded constant number of git processes", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => scratchDir("work-git-bounded-")),
        (d) => Effect.sync(() => d[Symbol.dispose]()),
      )
      const realGit = which("git") ?? "/usr/bin/git"
      const binDir = `${dir.path}/bin`
      const logFile = `${dir.path}/git-calls.log`
      mkdirSync(binDir, { recursive: true })
      const shim = `${binDir}/git`
      writeFileSync(shim, `#!/bin/sh\necho "$*" >> "${logFile}"\nexec "${realGit}" "$@"\n`)
      chmodSync(shim, 0o755)

      const probe = `${dir.path}/probe.ts`
      writeFileSync(
        probe,
        [
          `import { Effect } from "effect"`,
          `import * as GitWorkGit from ${JSON.stringify(WORK_GIT_MODULE)}`,
          `import { WorkGit } from ${JSON.stringify(SERVICE_MODULE)}`,
          `import { OnMain } from ${JSON.stringify(LOST_MODULE)}`,
          `const [repo, tip, headsJson] = process.argv.slice(2)`,
          `const heads: ReadonlyArray<string> = JSON.parse(headsJson ?? "[]")`,
          `const wanted = heads.map((head) => ({ head, lanes: [repo!] }))`,
          `const seen = await Effect.runPromise(Effect.gen(function* () { return yield* (yield* WorkGit).heads(repo!, tip!, wanted) }).pipe(Effect.provide(GitWorkGit.layer)))`,
          `const ok = wanted.every((w) => { const found = seen.get(w.head); return found !== undefined && OnMain.guards.Landed(found.onMain) })`,
          `if (!ok) { console.error("not all landed"); process.exit(2) }`,
        ].join("\n"),
      )

      const measure = (count: number) => {
        const repo = `${dir.path}/repo-${count}`
        gitInit(repo, ["-q", "-b", "main"], GIT_ENV)
        const tree = git(repo, ["mktree"])
        const commits: Array<string> = []
        for (let i = 0; i < count; i += 1) {
          const parents = commits.length === 0 ? [] : ["-p", commits.at(-1)!]
          commits.push(git(repo, ["commit-tree", tree, ...parents, "-m", `c${i}`]))
        }
        const tip = commits.at(-1)!
        git(repo, ["update-ref", "refs/heads/main", tip])

        writeFileSync(logFile, "")
        const shortHeads = commits.map((c) => c.slice(0, 7))
        const ran = spawnSync([process.execPath, probe, repo, tip, JSON.stringify(shortHeads)], {
          cwd: new URL("..", import.meta.url).pathname,
          env: { ...processEnv, PATH: `${binDir}:${GIT_ENV.PATH}` },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        })
        expect(ran.exitCode).toBe(0)
        return readFileSync(logFile, "utf8").split("\n").filter((line) => line.trim() !== "").length
      }

      const smallCalls = measure(5)
      const largeCalls = measure(50)

      // Must observe real git calls (non-vacuous) and stay O(1) from N to 10N.
      expect(smallCalls).toBeGreaterThan(0)
      expect(largeCalls).toBe(smallCalls)
      expect(largeCalls).toBeLessThanOrEqual(6)
    }),
  )
})
