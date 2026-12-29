// @reads all
// @reads-reason nonliteral subprocess arguments at mods/orchestrate/git/land-truthful.test.ts: spawnSync(["git", "-C", repo, ...args], { env: ENV, stdin: "ignore", stdout: "pipe", stderr: "ignore" })
// A land does what it reports and reports what stopped it, over real git in scratch repositories this test makes and
// removes and a scratch run-docs store: (A) a lane whose index.lock is empty and stale (no process holds it) when the
// land moves it to its candidate, and (B) a batch of two units passed once, then each landed alone.
import { env as processEnv, file, spawnSync, write } from "bun"
import { expect } from "bun:test"
import { Effect, Option, type Scope } from "effect"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { gitClone, gitInit } from "../../../tests/git-repo.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { scratch } from "../../../tests/scratch.ts"
import * as GitMainLine from "./main-line.ts"
import type { Run } from "../idle.ts"
import * as MemoryRunDocs from "../memory/run-docs.ts"
import * as Repos from "../repositories.ts"
import { MainLine, RunDocs } from "../service.ts"
import { type Lane, type OrchestrateInput, resolveLand, riftUnanswered } from "../tools.ts"

const ENV = {
  PATH: processEnv["PATH"] ?? "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t.invalid",
}
const RUN = "r1"

const git = (repo: string, args: ReadonlyArray<string>) =>
  spawnSync(["git", "-C", repo, ...args], { env: ENV, stdin: "ignore", stdout: "pipe", stderr: "ignore" }).stdout.toString().trim()
const gitSaid = (repo: string, args: ReadonlyArray<string>) => spawnSync(["git", "-C", repo, ...args], { env: ENV, stdin: "ignore", stdout: "ignore", stderr: "pipe" }).stderr.toString().trim()
const isAncestor = (repo: string, commit: string, of: string) => spawnSync(["git", "-C", repo, "merge-base", "--is-ancestor", commit, of], { env: ENV, stdin: "ignore" }).exitCode === 0

/** A repository, its workspaces (clones under `<dir>/.work/`), two units' lanes, and the batch of both verified and passed once. */
const verifiedBatch = (dir: string) =>
  Effect.gen(function* () {
    const source = `${dir}/A`
    gitInit(source, ["-q", "-b", "main"], ENV)
    yield* Effect.promise(() => write(`${source}/README`, "A\n", { createPath: true }))
    git(source, ["add", "README"])
    git(source, ["commit", "-q", "-m", "root"])
    const paths: Array<string> = []
    const workspace = (name: string) => {
      const path = `${dir}/.work/A/${name}`
      gitClone(source, path, ["-q"], ENV)
      paths.push(path)
      return path
    }
    const laneAt = (path: string): Lane => ({
      path,
      head: git(path, ["rev-parse", "HEAD"]),
      state: "clean",
      ...Option.match(Option.liftPredicate(git(path, ["branch", "--show-current"]), (branch) => branch !== ""), { onNone: () => ({}), onSome: (branch) => ({ branch }) }),
    })
    const lane = (unit: string) =>
      Effect.gen(function* () {
        const path = workspace(unit)
        git(path, ["checkout", "-q", "-b", `feat/${unit}`])
        yield* Effect.promise(() => write(`${path}/${unit}.txt`, `${unit}\n`, { createPath: true }))
        git(path, ["add", `${unit}.txt`])
        git(path, ["commit", "-q", "-m", `feat: ${unit}`])
        return path
      })
    const u1 = yield* lane("u1")
    const u2 = yield* lane("u2")
    const heads = { u1: git(u1, ["rev-parse", "HEAD"]), u2: git(u2, ["rev-parse", "HEAD"]) }
    const listing = (): Repos.Repositories => ({ home: { source, rifts: paths.map(laneAt), workrift: false }, others: [] })
    const runs: ReadonlyArray<Run> = [{ name: RUN, units: ["u1", "u2"].map((unit) => ({ unit, state: "verify" })) }]
    const ports: Repos.VerifyPorts<never, never> = {
      verifyLane: (_source, name, at) =>
        Effect.sync(() => {
          const path = workspace(`verify-${name}`)
          git(path, ["checkout", "-q", "--detach", at])
          return { lane: laneAt(path), made: true }
        }),
      batchUnit: (unit, at) => Effect.succeed({ unit, run: Option.some(RUN), round: 1, head: at.head, request: Option.none() }),
      fleetHeads: () => Effect.succeedNone,
    }
    const items = [
      { unit: "u1", lane: laneAt(u1) },
      { unit: "u2", lane: laneAt(u2) },
    ]
    const verified = yield* Repos.verifyIn(ports, { source, home: true, items }, source, Option.none(), Option.none())
    // The verifier's hand-back: `pass` on the batch, which the plugin records as accepted (unit-moves.ts VERDICT_OF).
    yield* (yield* RunDocs).decide({ run: RUN, id: verified.batch.name, verdict: "accepted", findings: `verifier ${verified.batch.name} r1: pass\n` })
    return { source, u1, u2, heads, candidate: verified.batch.head, base: verified.batch.base, listing, runs }
  })

type World = Effect.Success<ReturnType<typeof verifiedBatch>>

/**
 * One land attempt as the plugin runs it (server.ts `land`): verdicts read, units resolved, lanes moved, then each
 * repository landed by the rift plugin's land, here a merge of each lane into main.
 */
const landOnce = (world: World, input: OrchestrateInput) =>
  Effect.gen(function* () {
    const repos = world.listing()
    const lanes = Repos.lanesIn(repos)
    const accepted = yield* Repos.acceptedOf(world.runs, lanes, false, input.units ?? [])
    const resolved = resolveLand(input, world.runs, lanes, false, accepted)
    if ("refused" in resolved) return { refused: resolved.refused }
    if ("unverified" in resolved) return { refused: "no accepted verdict" }
    if ("nothing" in resolved) return { refused: resolved.nothing }
    return yield* Repos.landAcross(repos, world.source, resolved.rifts, accepted, (group) =>
      Effect.sync(() => {
        for (const each of group.items) {
          git(group.source, ["fetch", "-q", each.path, "HEAD"])
          git(group.source, ["merge", "-q", "--no-edit", "FETCH_HEAD"])
        }
        return git(group.source, ["rev-parse", "main"])
      }),
    ).pipe(
      Effect.map((lands) => ({ lands })),
      Effect.catchTag("Refused", (refused) => Effect.succeed({ refused: refused.message })),
    )
  })

const runIn = <A, E>(body: (dir: string) => Effect.Effect<A, E, RunDocs | MainLine | Scope.Scope>) =>
  Effect.gen(function* () {
    const held = yield* Effect.acquireRelease(Effect.sync(() => scratch("land-truthful-")), (dir) => Effect.sync(() => dir[Symbol.dispose]()))
    return yield* body(held.path)
  }).pipe(Effect.scoped, Effect.provide(MemoryRunDocs.layer(MemoryRunDocs.empty())), Effect.provide(GitMainLine.layer))

effectTest(
  "A: a lane's stale empty index.lock stops the move: the refusal says git's own words, names the lock with the command that clears it, and the lane moved before it is reported and kept",
  runIn((dir) =>
    Effect.gen(function* () {
      const world = yield* verifiedBatch(dir)
      // A git that died holding u2's index: its lock is left, empty, and no process has it open.
      const lock = `${world.u2}/.git/index.lock`
      yield* Effect.promise(() => write(lock, ""))
      const first = yield* landOnce(world, { action: "land", units: ["u1", "u2"] })
      if (!("refused" in first)) return yield* Effect.die(first)
      // What git says to the same move, the candidate fetched in by the land.
      const said = gitSaid(world.u2, ["merge", "--ff-only", "--quiet", world.candidate])
      expect(said).toContain("index.lock': File exists.")
      // Git's own error, word for word, and the lock named as stale with its one clearing command.
      expect(first.refused).toContain(said)
      expect(first.refused).toContain(`rm '${lock}'`)
      expect(first.refused).toContain("stale")
      expect(first.refused).not.toContain("is in no verify checkout")
      // u1's lane moved before u2's stopped: reported as moved, and kept at the candidate.
      expect(git(world.u1, ["rev-parse", "HEAD"])).toBe(world.candidate)
      expect(first.refused).toContain(`u1's lane ${world.u1}`)
      expect(git(world.source, ["rev-parse", "main"])).toBe(world.base)
      // The lock cleared, the next land goes on from there: u1 is not moved again, u2 is, and main is the candidate.
      yield* Effect.promise(() => file(lock).delete())
      const second = yield* landOnce(world, { action: "land", units: ["u1", "u2"] })
      if (!("lands" in second)) return yield* Effect.die(second)
      expect(git(world.source, ["rev-parse", "main"])).toBe(world.candidate)
      expect(second.lands.flatMap((each) => each.moved.map((move) => move.unit))).toEqual(["u2"])
    }),
  ),
  hangGuard("process-fixture"),
)

effectTest(
  "a land whose rift RPC answer does not read says why, not only that it did not answer",
  Effect.sync(() => {
    expect(riftUnanswered({ message: 'Expected "answered" | "refused", got "stopped"' })).toContain('got "stopped"')
  }),
  hangGuard("process-fixture"),
)

effectTest(
  "a candidate whose unit's commit cannot be fetched says git's own fetch error",
  runIn((dir) =>
    Effect.gen(function* () {
      const verify = `${dir}/verify`
      gitInit(verify, ["-q", "-b", "main"], ENV)
      yield* Effect.promise(() => write(`${verify}/README`, "v\n", { createPath: true }))
      git(verify, ["add", "README"])
      git(verify, ["commit", "-q", "-m", "root"])
      const gone = `${dir}/gone-lane`
      const head = "1".repeat(40)
      const said = gitSaid(verify, ["fetch", "--no-tags", gone, "HEAD"])
      expect(said).not.toBe("")
      const conflict = yield* Effect.flip((yield* MainLine).mergeCandidate(verify, git(verify, ["rev-parse", "HEAD"]), [{ unit: "u1", path: gone, head }]))
      expect(conflict.message).toContain(said)
    }),
  ),
  hangGuard("process-fixture"),
)

effectTest(
  "B: a pass on a two-unit batch is a verdict for each unit landed alone at the commit the batch verified, and lands nothing else",
  runIn((dir) =>
    Effect.gen(function* () {
      const world = yield* verifiedBatch(dir)
      // u1 alone: main takes u1's verified commit and not u2's.
      const first = yield* landOnce(world, { action: "land", units: ["u1"] })
      if (!("lands" in first)) return yield* Effect.die(first)
      const afterFirst = git(world.source, ["rev-parse", "main"])
      expect(isAncestor(world.source, world.heads.u1, afterFirst)).toBe(true)
      expect(isAncestor(world.source, world.heads.u2, afterFirst)).toBe(false)
      expect(git(world.u1, ["rev-parse", "HEAD"])).toBe(world.heads.u1)
      // u2 alone after it, on a main that only took the batch's own commits: the same pass lands it, no second verify.
      const second = yield* landOnce(world, { action: "land", units: ["u2"] })
      if (!("lands" in second)) return yield* Effect.die(second)
      const afterSecond = git(world.source, ["rev-parse", "main"])
      expect(isAncestor(world.source, world.heads.u2, afterSecond)).toBe(true)
      // What main holds is what the batch verified: its tree is the candidate's.
      expect(git(world.source, ["rev-parse", `${afterSecond}^{tree}`])).toBe(git(world.source, ["rev-parse", `${world.candidate}^{tree}`]))
    }),
  ),
  hangGuard("process-fixture"),
)

effectTest(
  "B: a pass on a batch is no verdict for a unit landed alone on a main that took anything else since",
  runIn((dir) =>
    Effect.gen(function* () {
      const world = yield* verifiedBatch(dir)
      // Someone else's commit lands on main after the verify.
      yield* Effect.promise(() => write(`${world.source}/other.txt`, "other\n"))
      git(world.source, ["add", "other.txt"])
      git(world.source, ["commit", "-q", "-m", "other"])
      const before = git(world.source, ["rev-parse", "main"])
      const answer = yield* landOnce(world, { action: "land", units: ["u1"] })
      if (!("refused" in answer)) return yield* Effect.die(answer)
      expect(answer.refused).toContain("main moved since")
      expect(git(world.source, ["rev-parse", "main"])).toBe(before)
    }),
  ),
  hangGuard("process-fixture"),
)
