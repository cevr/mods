// @reads all
// @reads-reason live git fixture repositories verifying lane origin sync (behind, ahead, diverged, offline, up-to-date)
// Law 3 (The Base): `orchestrate({ action: "lane" })` fetches origin (bounded, offline continues cleanly)
// and makes the lane at origin's default branch when the local base is behind and clean of its own commits;
// otherwise reports in its result line how far the base is behind or ahead of origin (or offline).
import { describe, expect } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Plugin } from "@opencode/plugin/effect"
import { env as processEnv, spawnSync } from "bun"
import { Array as Arr, Effect, FileSystem, Layer, Option, Schema } from "effect"
import { it } from "effect-bun-test"
import * as CallLogTest from "@dotfiles/opencode-orchestrate/memory/call-log"
import * as FleetTest from "@dotfiles/opencode-orchestrate/memory/fleet"
import * as HostKeepTest from "@dotfiles/opencode-orchestrate/memory/host-keep"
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
import { FailedOpen } from "@dotfiles/opencode-orchestrate/pace"
import { CodexAdmission, HeavyHost, LedgerPlace, RootHolds } from "@dotfiles/opencode-orchestrate/service"
import { type Created, type Lane, type Listed, RIFT_RPC } from "@dotfiles/opencode-work/rpc"
import { contextFor, isContext } from "../../sim/context.ts"
import { makeHost } from "../../sim/host.ts"
import { makeRuntime } from "../../sim/runtime.ts"
import * as World from "../../sim/world.ts"
import { gitClone, gitInit } from "../../tests/git-repo.ts"
import { scratch as scratchDir } from "../../tests/scratch.ts"
import { make as makeOrchestrate, memoryRecord, noDocuments } from "./server.ts"

const T0 = Date.parse("2026-11-04T15:00:00Z")

const GIT_ENV = {
  PATH: Option.getOrElse(Option.fromUndefinedOr(processEnv["PATH"]), () => "/usr/bin:/bin"),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t.invalid",
}

const gitRun = (repo: string, args: ReadonlyArray<string>) =>
  spawnSync(["git", "-C", repo, ...args], { env: GIT_ENV, stdin: "ignore", stdout: "pipe", stderr: "pipe" })

const git = (repo: string, args: ReadonlyArray<string>): string => {
  const ran = gitRun(repo, args)
  expect(ran.exitCode).toBe(0)
  return ran.stdout.toString().trim()
}

const commitFile = (repo: string, filePath: string, content: string, message: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFileString(`${repo}/${filePath}`, content)
    git(repo, ["add", filePath])
    git(repo, ["commit", "-q", "-m", message])
    return git(repo, ["rev-parse", "HEAD"])
  })

const CreateAsk = Schema.Struct({
  branch: Schema.String,
  name: Schema.optional(Schema.String),
  purpose: Schema.optional(Schema.String),
})
const InspectAsk = Schema.Struct({ path: Schema.String })
const DescribeAsk = Schema.Struct({ path: Schema.String, purpose: Schema.String })

/** Starts the real orchestrate plugin on a live sim host wired to a real scratch git repo + GitMainLine. */
const bootInBase = (base: string, lanesRoot: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const lanes = new Map<string, Lane>()
    const inspectPath = (path: string): Lane => {
      const branch = git(path, ["branch", "--show-current"])
      const head = git(path, ["rev-parse", "--short", "HEAD"])
      const descRan = gitRun(path, ["config", "--get", `branch.${branch}.description`])
      const purpose = Option.filter(Option.some(descRan.stdout.toString().trim()), (text) => descRan.exitCode === 0 && text !== "")
      const branchOpt = Option.liftPredicate(branch, (b) => b !== "")
      return {
        path,
        ...Option.match(branchOpt, { onNone: () => ({}), onSome: (b) => ({ branch: b, madeOn: b }) }),
        head,
        state: "clean",
        ...Option.match(purpose, { onNone: () => ({}), onSome: (p) => ({ purpose: p }) }),
      }
    }

    const riftPlugin = Plugin.define({
      id: "test.rift",
      effect: (ctx) =>
        ctx.rpc
          .register(RIFT_RPC, {
          list: () =>
            Effect.sync((): Listed => ({
              outcome: "answered",
              text: "",
              source: base,
              workrift: false,
              rifts: [...lanes.values()],
            })),
          create: (raw) =>
            Effect.gen(function* () {
              const input = yield* Schema.decodeUnknownEffect(CreateAsk)(raw).pipe(Effect.orDie)
              const fallback = Option.getOrElse(Arr.last(input.branch.split("/")), () => "lane")
              const name = Option.getOrElse(Option.fromUndefinedOr(input.name), () => fallback)
              const dest = `${lanesRoot}/${name}`
              yield* fs.makeDirectory(lanesRoot, { recursive: true }).pipe(Effect.orDie)
              // Copy local base checkout as work new does, then switch to the new branch at local base HEAD.
              yield* fs.copy(base, dest).pipe(Effect.orDie)
              git(dest, ["checkout", "-q", "-b", input.branch])
              Option.map(Option.fromUndefinedOr(input.purpose), (p) => git(dest, ["config", `branch.${input.branch}.description`, p]))
              git(dest, ["config", `branch.${input.branch}.orchestrate-lane`, dest])
              const lane = inspectPath(dest)
              lanes.set(dest, lane)
              return { outcome: "answered", text: `Created ${dest}`, rift: lane } satisfies Created
            }),
          inspect: (raw) =>
            Effect.gen(function* () {
              const input = yield* Schema.decodeUnknownEffect(InspectAsk)(raw).pipe(Effect.orDie)
              const lane = inspectPath(input.path)
              lanes.set(input.path, lane)
              return { outcome: "answered", text: "", rift: lane }
            }),
          describe: (raw) =>
            Effect.gen(function* () {
              const input = yield* Schema.decodeUnknownEffect(DescribeAsk)(raw).pipe(Effect.orDie)
              const branch = git(input.path, ["branch", "--show-current"])
              git(input.path, ["config", `branch.${branch}.description`, input.purpose])
              const lane = inspectPath(input.path)
              lanes.set(input.path, lane)
              return { outcome: "answered", text: "", rift: lane }
            }),
          land: () => Effect.succeed({ outcome: "failed", message: "unused" }),
          })
          .pipe(Effect.asVoid, Effect.orDie),
    })

    const memory = MemoryLedgerStore.empty()
    const docs = RunDocsTest.empty()
    const plugin = makeOrchestrate(
      (_ctx, _options, start) =>
        Layer.mergeAll(
          CallLogTest.layer([]),
          SessionsTest.layer({}),
          ModelsTest.layer({ providerID: "test", id: "model" }, [], [], {}),
          PoolPaceTest.layer({}),
          Layer.succeed(CodexAdmission, CodexAdmission.of({ admit: () => Effect.succeed(FailedOpen.make({ why: "test" })) })),
          OpenCodeLatches.layer(() => Effect.succeed({ outcome: "refused", reason: "none" }), start),
          StepLogTest.layer({}),
          OpenCodeRuns.layer(() => Effect.succeed({ agents: [], runs: [], errors: [] })),
          Layer.succeed(RootHolds, RootHolds.of({ of: () => Effect.succeed(NO_HOLDS), held: () => Effect.succeed(NOTHING_HELD) })),
          OpenCodeSteer.layer(() => Effect.void),
          OpenCodeSteer.remindLayer(() => Effect.void),
          OpenCodeSteer.tellLayer(() => Effect.void),
          SkillTest.skill({ history: [] }),
          FleetTest.layer([]),
          HostKeepTest.layer(),
          GitMainLine.layer,
          WorkGitTest.layer(WorkGitTest.world()),
        ),
      () => Layer.succeed(HeavyHost, HeavyHost.of({ cores: Effect.succeed(4), read: () => Effect.succeed({ host: { load: 0, cores: 4 }, working: 0 }) })),
      memoryRecord,
      () => Layer.mergeAll(MemoryLedgerStore.layerOn(memory), Layer.succeed(LedgerPlace, LedgerPlace.of({ repo: "fixture", host: "test" })), RunDocsTest.layer(docs)),
      noDocuments,
    )

    const rt = makeRuntime({ seed: 1, start: T0, log: () => {}, fired: () => {} })
    const host = makeHost({ seed: 1, start: T0, script: () => World.say("ok") }, rt, T0)
    const riftCtx = contextFor(host, { plugin: riftPlugin, directory: base, options: {} }, 1, riftPlugin.id)
    if (!isContext(riftCtx)) return yield* Effect.die("rift context incomplete")
    host.directories.set(1, base)
    yield* riftPlugin.effect(riftCtx)

    const orchCtx = contextFor(host, { plugin, directory: base, options: { now: "2026-11-04T15:00:00Z" } }, 2, plugin.id)
    if (!isContext(orchCtx)) return yield* Effect.die("orchestrate context incomplete")
    host.directories.set(2, base)
    yield* plugin.effect(orchCtx)

    const session = yield* host.createSession({ directory: base, title: "root" })
    let callSeq = 0
    return {
      lane: (unit: string, purpose = "Test lane base") =>
        Effect.suspend(() => {
          callSeq += 1
          return host.runTool(session, `msg_${callSeq}`, { id: `call_${callSeq}`, name: "orchestrate", input: { action: "lane", unit, purpose } })
        }),
    }
  })

/** Creates a bare origin remote + base checkout + pusher checkout at a shared root commit. */
const setupRepo = (rootDir: string, name: string) =>
  Effect.gen(function* () {
    const origin = `${rootDir}/${name}-origin.git`
    const pusher = `${rootDir}/${name}-pusher`
    const base = `${rootDir}/${name}-base`
    const lanesRoot = `${rootDir}/${name}-lanes`
    gitInit(origin, ["-q", "--bare", "-b", "main"], GIT_ENV)
    gitClone(origin, pusher, ["-q"], GIT_ENV)
    git(pusher, ["checkout", "-q", "-b", "main"])
    const rootSha = yield* commitFile(pusher, "README.md", "root\n", "root commit")
    git(pusher, ["push", "-q", "-u", "origin", "main"])
    git(origin, ["symbolic-ref", "HEAD", "refs/heads/main"])
    gitClone(origin, base, ["-q"], GIT_ENV)
    return { origin, pusher, base, lanesRoot, rootSha }
  })

describe("Lane base sync with origin (Law 3)", () => {
  it.scopedLive("behind: fetches origin and makes the lane at origin/main when local base is clean of its own commits", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => scratchDir("lane-base-behind-")),
        (d) => Effect.sync(() => d[Symbol.dispose]()),
      )
      const { pusher, base, lanesRoot, rootSha } = yield* setupRepo(dir.path, "behind")
      let originHead = rootSha
      for (let i = 1; i <= 4; i += 1) {
        originHead = yield* commitFile(pusher, `f${i}.txt`, `v${i}\n`, `origin commit ${i}`)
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
      const { base, lanesRoot } = yield* setupRepo(dir.path, "ahead")
      yield* commitFile(base, "local1.txt", "a\n", "local 1")
      const localHead = yield* commitFile(base, "local2.txt", "b\n", "local 2")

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
      const { pusher, base, lanesRoot } = yield* setupRepo(dir.path, "diverged")
      for (let i = 1; i <= 3; i += 1) {
        yield* commitFile(pusher, `remote${i}.txt`, `r${i}\n`, `remote ${i}`)
      }
      git(pusher, ["push", "-q", "origin", "main"])
      yield* commitFile(base, "local1.txt", "l1\n", "local 1")
      const localHead = yield* commitFile(base, "local2.txt", "l2\n", "local 2")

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
      const { base, lanesRoot, rootSha } = yield* setupRepo(dir.path, "noreach")
      git(base, ["remote", "set-url", "origin", `file://${dir.path}/does-not-exist.git`])

      const env = yield* bootInBase(base, lanesRoot)
      const res = yield* env.lane("remote-gone", "Proceed cleanly without network")
      expect(res.error).toBe(false)

      const lanePath = `${lanesRoot}/remote-gone`
      expect(git(lanePath, ["rev-parse", "HEAD"])).toBe(rootSha)
      const firstLine = Option.getOrElse(Arr.head(res.output.split("\n")), () => "")
      expect(firstLine).toMatch(/offline|unreachable/i)
    }).pipe(Effect.provide(BunServices.layer)),
  )

  it.scopedLive("up-to-date: stays clean with no behind/ahead warning", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => scratchDir("lane-base-current-")),
        (d) => Effect.sync(() => d[Symbol.dispose]()),
      )
      const { base, lanesRoot, rootSha } = yield* setupRepo(dir.path, "current")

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
