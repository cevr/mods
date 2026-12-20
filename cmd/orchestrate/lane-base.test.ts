// @reads all
// @reads-reason spawns git in scratch fixture repositories with a bare origin remote for Law 3
// Law 3 (The Base): lane fetches origin (bounded; offline = goes on) and makes the lane at origin's default
// branch when the local base is behind and clean of its own commits, or else reports how far the base is
// behind or ahead of origin (fixture repository with a remote: behind, ahead, diverged, offline, up-to-date).
import { describe, expect } from "bun:test"
import { cpSync, mkdirSync, writeFileSync } from "node:fs"
import { env as processEnv, spawnSync } from "bun"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, Layer, Option, Schema, Stream } from "effect"
import { it } from "effect-bun-test"
import * as CallLogTest from "@dotfiles/opencode-orchestrate/memory/call-log"
import * as CodexAdmissionTest from "@dotfiles/opencode-orchestrate/memory/codex-admission"
import * as FleetTest from "@dotfiles/opencode-orchestrate/memory/fleet"
import * as GitMainLine from "@dotfiles/opencode-orchestrate/git/main-line"

import * as MemoryLedgerStore from "@dotfiles/opencode-orchestrate/memory/ledger-store"
import * as ModelsTest from "@dotfiles/opencode-orchestrate/memory/models"
import * as PoolPaceTest from "@dotfiles/opencode-orchestrate/memory/pool-pace"
import * as RunDocsTest from "@dotfiles/opencode-orchestrate/memory/run-docs"
import * as SessionsTest from "@dotfiles/opencode-orchestrate/memory/sessions"
import * as SkillTest from "@dotfiles/opencode-orchestrate/memory/skill"
import * as StepLogTest from "@dotfiles/opencode-orchestrate/memory/step-log"
import * as WorkGitTest from "@dotfiles/opencode-orchestrate/memory/work-git"
import { NOTHING_HELD } from "@dotfiles/opencode-orchestrate/ledger"
import { NO_HOLDS } from "@dotfiles/opencode-orchestrate/idle"
import * as OpenCodeLatches from "@dotfiles/opencode-orchestrate/opencode/latches"
import * as OpenCodeRuns from "@dotfiles/opencode-orchestrate/opencode/runs"
import * as OpenCodeSteer from "@dotfiles/opencode-orchestrate/opencode/steer"
import { LedgerPlace, RootHolds } from "@dotfiles/opencode-orchestrate/service"
import { RIFT_RPC, type Created, type Lane, type Listed } from "@dotfiles/opencode-work/rpc"
import { gitClone, gitInit } from "../../tests/git-repo.ts"
import { scratch as scratchDir } from "../../tests/scratch.ts"
import Orchestrate, { make as makeOrchestrate, memoryRecord, noDocuments } from "./server.ts"

type Host = Parameters<(typeof Orchestrate)["effect"]>[0]

const GIT_ENV = {
  PATH: processEnv["PATH"] ?? "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t.invalid",
}

const git = (repo: string, args: ReadonlyArray<string>): string => {
  const ran = spawnSync(["git", "-C", repo, ...args], { env: GIT_ENV, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  if (ran.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed in ${repo}: ${ran.stderr.toString()}`)
  return ran.stdout.toString().trim()
}

const commitFile = (repo: string, file: string, body: string, msg: string): string => {
  writeFileSync(`${repo}/${file}`, body)
  git(repo, ["add", file])
  git(repo, ["commit", "-q", "-m", msg])
  return git(repo, ["rev-parse", "HEAD"])
}

interface AddedTool {
  readonly name: string
  readonly input: Schema.Codec<unknown, unknown>
  readonly execute: (input: unknown, context: { readonly sessionID: string; readonly messageID: string; readonly id: string }) => Effect.Effect<{ readonly content: ReadonlyArray<{ readonly text?: string }> }, { readonly message?: string }>
}

/** Starts the real orchestrate plugin on a stand-in host wired to a real scratch git repo + GitMainLine. */
const bootInBase = (base: string, lanesRoot: string) =>
  Effect.gen(function* () {
    const lanes = new Map<string, Lane>()
    const inspectPath = (path: string): Lane => {
      const branch = git(path, ["branch", "--show-current"])
      const head = git(path, ["rev-parse", "--short", "HEAD"])
      let purpose: string | undefined
      try {
        const desc = git(path, ["config", "--get", `branch.${branch}.description`])
        if (desc !== "") purpose = desc
      } catch {}
      return { path, ...(branch ? { branch } : {}), head, state: "clean", ...(purpose ? { purpose } : {}), ...(branch ? { madeOn: branch } : {}) }
    }
    const riftHandlers = {
      list: () =>
        Effect.sync((): Listed => ({
          outcome: "answered",
          text: "",
          source: base,
          workrift: false,
          rifts: [...lanes.values()],
        })),
      create: (raw: unknown) =>
        Effect.sync((): Created => {
          const input = raw as { readonly branch: string; readonly name?: string; readonly purpose?: string }
          const name = input.name ?? input.branch.split("/").at(-1) ?? "lane"
          const dest = `${lanesRoot}/${name}`
          mkdirSync(lanesRoot, { recursive: true })
          // Copy local base checkout as work new does, then switch to the new branch at local base HEAD.
          cpSync(base, dest, { recursive: true })
          git(dest, ["checkout", "-q", "-b", input.branch])
          if (input.purpose) git(dest, ["config", `branch.${input.branch}.description`, input.purpose])
          git(dest, ["config", `branch.${input.branch}.orchestrate-lane`, dest])
          const lane = inspectPath(dest)
          lanes.set(dest, lane)
          return { outcome: "answered", text: `Created ${dest}`, rift: lane }
        }),
      inspect: (raw: unknown) =>
        Effect.sync(() => {
          const input = raw as { readonly path: string }
          const lane = inspectPath(input.path)
          lanes.set(input.path, lane)
          return { outcome: "answered", text: "", rift: lane }
        }),
      describe: (raw: unknown) =>
        Effect.sync(() => {
          const input = raw as { readonly path: string; readonly purpose: string }
          const branch = git(input.path, ["branch", "--show-current"])
          git(input.path, ["config", `branch.${branch}.description`, input.purpose])
          const lane = inspectPath(input.path)
          lanes.set(input.path, lane)
          return { outcome: "answered", text: "", rift: lane }
        }),
      land: () => Effect.succeed({ outcome: "failed", message: "unused" }),
    }

    const addedTools = new Map<string, AddedTool>()
    const storage = new Map<string, unknown>()
    const rootSession = "ses_rootbase000001"

    const host = {
      options: { now: "2026-11-04T15:00:00Z" },
      location: { directory: base },
      agent: { transform: () => Effect.succeed({ dispose: Effect.void }), reload: () => Effect.void },
      shell: { hook: () => Effect.succeed({ dispose: Effect.void }) },
      session: {
        hook: () => Effect.succeed({ dispose: Effect.void }),
        get: () => Effect.succeed({ id: rootSession, location: { directory: base }, time: {} }),
        list: () => Effect.succeed({ data: [{ id: rootSession }], cursor: {} }),
        context: () => Effect.succeed([]),
        synthetic: () => Effect.void,
        update: () => Effect.void,
      },
      event: { subscribe: () => Stream.empty },
      storage: {
        get: (key: string) => Effect.sync(() => Option.fromUndefinedOr(storage.get(key))),
        set: (key: string, value: unknown) => Effect.sync(() => void storage.set(key, value)),
        scan: () => Effect.succeed({ entries: [] }),
      },
      tool: {
        hook: () => Effect.succeed({ dispose: Effect.void }),
        transform: (cb: (editor: unknown) => void) =>
          Effect.sync(() => {
            cb({
              add: (def: AddedTool) => void addedTools.set(def.name, def),
              update: () => {},
              remove: () => {},
            })
            return { dispose: Effect.void }
          }),
      },
      rpc: Object.assign(
        (def: { readonly id: string }) => {
          if (def.id === RIFT_RPC.id) return riftHandlers
          return new Proxy({}, { get: () => () => Effect.fail({ message: "unavailable" }) })
        },
        { register: () => Effect.succeed({ dispose: Effect.void, events: { emit: () => Effect.void } }) },
      ),
    } as unknown as Host

    const memory = MemoryLedgerStore.empty()
    const docs = RunDocsTest.empty()
    const plugin = makeOrchestrate(
      (_ctx, _options, start) =>
        Layer.mergeAll(
          CallLogTest.layer([]),
          SessionsTest.layer({}),
          ModelsTest.layer(undefined, [], [], {}),
          PoolPaceTest.layer({}),
          CodexAdmissionTest.layer(() => undefined),
          OpenCodeLatches.layer(() => Effect.succeed({ outcome: "refused", reason: "none" }), start),
          StepLogTest.layer({}),
          OpenCodeRuns.layer(() => Effect.succeed({ agents: [], runs: [], errors: [] })),
          Layer.succeed(RootHolds, { of: () => Effect.succeed(NO_HOLDS), held: () => Effect.succeed(NOTHING_HELD) }),
          OpenCodeSteer.layer(() => Effect.void),
          OpenCodeSteer.remindLayer(() => Effect.void),
          OpenCodeSteer.tellLayer(() => Effect.void),
          SkillTest.skill({ history: [] }),
          FleetTest.layer([]),
          GitMainLine.layer,
          WorkGitTest.layer(WorkGitTest.world()),
        ),
      undefined,
      memoryRecord,
      () => Layer.mergeAll(MemoryLedgerStore.layerOn(memory), Layer.succeed(LedgerPlace, LedgerPlace.of({ repo: "fixture", host: "test" })), RunDocsTest.layer(docs)),
      noDocuments,
    )

    yield* plugin.effect(host)
    const tool = addedTools.get("orchestrate")
    if (!tool) return yield* Effect.die("orchestrate tool not registered")

    let callSeq = 0
    return {
      lane: (unit: string, purpose = "Test lane base") =>
        Effect.gen(function* () {
          callSeq += 1
          const decoded = yield* Schema.decodeUnknownEffect(tool.input)({ action: "lane", unit, purpose })
          return yield* tool.execute(decoded, { sessionID: rootSession, messageID: `msg_${callSeq}`, id: `call_${callSeq}` }).pipe(
            Effect.map((res) => ({ error: false, output: res.content.map((c) => c.text ?? "").join("") })),
            Effect.catch((err) => Effect.succeed({ error: true, output: String(err?.message ?? err) })),
          )
        }),
    }
  })

/** Creates a bare origin remote + base checkout + pusher checkout at a shared root commit. */
const setupRepo = (rootDir: string, name: string) => {
  const origin = `${rootDir}/${name}-origin.git`
  const pusher = `${rootDir}/${name}-pusher`
  const base = `${rootDir}/${name}-base`
  const lanesRoot = `${rootDir}/${name}-lanes`
  gitInit(origin, ["-q", "--bare", "-b", "main"], GIT_ENV)
  gitClone(origin, pusher, ["-q"], GIT_ENV)
  git(pusher, ["checkout", "-q", "-b", "main"])
  const rootSha = commitFile(pusher, "README.md", "root\n", "root commit")
  git(pusher, ["push", "-q", "-u", "origin", "main"])
  git(origin, ["symbolic-ref", "HEAD", "refs/heads/main"])
  gitClone(origin, base, ["-q"], GIT_ENV)
  return { origin, pusher, base, lanesRoot, rootSha }
}

describe("Lane base sync with origin (Law 3)", () => {
  it.scopedLive("behind: fetches origin and makes the lane at origin/main when local base is clean of its own commits", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => scratchDir("lane-base-behind-")),
        (d) => Effect.sync(() => d[Symbol.dispose]()),
      )
      const { pusher, base, lanesRoot, rootSha } = setupRepo(dir.path, "behind")
      let originHead = rootSha
      for (let i = 1; i <= 4; i += 1) {
        originHead = commitFile(pusher, `f${i}.txt`, `v${i}\n`, `origin commit ${i}`)
      }
      git(pusher, ["push", "-q", "origin", "main"])

      // Local base is still 4 commits behind origin/main and has not fetched yet.
      expect(git(base, ["rev-parse", "HEAD"])).toBe(rootSha)

      const env = yield* bootInBase(base, lanesRoot)
      const res = yield* env.lane("behind-unit", "Start at fresh origin main")
      expect(res.error).toBe(false)

      const lanePath = `${lanesRoot}/behind-unit`
      // New lane MUST be at origin/main (not stale local base), and base checkout stays untouched.
      expect(git(lanePath, ["rev-parse", "HEAD"])).toBe(originHead)
      expect(git(base, ["rev-parse", "HEAD"])).toBe(rootSha)
      expect(res.output).toContain(originHead.slice(0, 7))
      expect(res.output).toMatch(/4 behind/)
      expect(res.output).toContain("origin/main")
    }).pipe(Effect.provide(BunServices.layer)),
  )

  it.scopedLive("ahead: keeps local base commits and says how far base is ahead of origin", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => scratchDir("lane-base-ahead-")),
        (d) => Effect.sync(() => d[Symbol.dispose]()),
      )
      const { base, lanesRoot } = setupRepo(dir.path, "ahead")
      commitFile(base, "local1.txt", "a\n", "local 1")
      const localHead = commitFile(base, "local2.txt", "b\n", "local 2")

      const env = yield* bootInBase(base, lanesRoot)
      const res = yield* env.lane("ahead-unit", "Keep unpushed local commits")
      expect(res.error).toBe(false)

      const lanePath = `${lanesRoot}/ahead-unit`
      expect(git(lanePath, ["rev-parse", "HEAD"])).toBe(localHead)
      expect(res.output).toContain("2 ahead")
      expect(res.output).toContain("origin/main")
    }).pipe(Effect.provide(BunServices.layer)),
  )

  it.scopedLive("diverged: keeps local base commits and says how far base is behind and ahead of origin", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => scratchDir("lane-base-diverged-")),
        (d) => Effect.sync(() => d[Symbol.dispose]()),
      )
      const { pusher, base, lanesRoot } = setupRepo(dir.path, "diverged")
      for (let i = 1; i <= 3; i += 1) {
        commitFile(pusher, `remote${i}.txt`, `r${i}\n`, `remote ${i}`)
      }
      git(pusher, ["push", "-q", "origin", "main"])
      commitFile(base, "local1.txt", "l1\n", "local 1")
      const localHead = commitFile(base, "local2.txt", "l2\n", "local 2")

      const env = yield* bootInBase(base, lanesRoot)
      const res = yield* env.lane("diverged-unit", "Report diverged base")
      expect(res.error).toBe(false)

      const lanePath = `${lanesRoot}/diverged-unit`
      expect(git(lanePath, ["rev-parse", "HEAD"])).toBe(localHead)
      expect(res.output).toContain("3 behind")
      expect(res.output).toContain("2 ahead")
      expect(res.output).toContain("origin/main")
    }).pipe(Effect.provide(BunServices.layer)),
  )

  it.scopedLive("offline: bounded fetch failure does not fail lane and reports origin unreachable", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => scratchDir("lane-base-noreach-")),
        (d) => Effect.sync(() => d[Symbol.dispose]()),
      )
      const { base, lanesRoot, rootSha } = setupRepo(dir.path, "noreach")
      git(base, ["remote", "set-url", "origin", `file://${dir.path}/does-not-exist.git`])

      const env = yield* bootInBase(base, lanesRoot)
      const res = yield* env.lane("remote-gone", "Proceed cleanly without network")
      expect(res.error).toBe(false)

      const lanePath = `${lanesRoot}/remote-gone`
      expect(git(lanePath, ["rev-parse", "HEAD"])).toBe(rootSha)
      const firstLine = res.output.split("\n")[0] ?? ""
      expect(firstLine).toMatch(/offline|unreachable/i)
    }).pipe(Effect.provide(BunServices.layer)),
  )

  it.scopedLive("up-to-date: stays clean with no behind/ahead warning", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => scratchDir("lane-base-current-")),
        (d) => Effect.sync(() => d[Symbol.dispose]()),
      )
      const { base, lanesRoot, rootSha } = setupRepo(dir.path, "current")

      const env = yield* bootInBase(base, lanesRoot)
      const res = yield* env.lane("current-unit", "Already at origin main")
      expect(res.error).toBe(false)

      const lanePath = `${lanesRoot}/current-unit`
      expect(git(lanePath, ["rev-parse", "HEAD"])).toBe(rootSha)
      expect(res.output).toContain("; made now.")
      expect(res.output).not.toMatch(/behind|ahead|offline/i)
    }).pipe(Effect.provide(BunServices.layer)),
  )
})
