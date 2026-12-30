// @reads all
// @reads-reason nonliteral subprocess arguments at mods/orchestrate/git/repositories.test.ts: spawnSync(["git", "-C", repo, ...args], { env: ENV, stdin: "ignore", stdout: "pipe", stderr: "ignore" })
// A session in repository A whose units' lanes were made in repository B (`orchestrate lane` with `source`): status,
// land and the commitment record follow each unit to the repository its lane is in, read from the lane path
// its lane move recorded (repositories.ts), over real git in scratch repositories this test makes and removes. The rift
// plugin is a world of workspaces laid out as work lays them (`<dir>/.work/<repository>/<name>`), each a clone; a batch's
// run has one part per repository, here a merge of its units' lanes into that repository's main.
import { env as processEnv, spawnSync, write } from "bun"
import { expect } from "bun:test"
import { Array as Arr, Effect, Layer, Option } from "effect"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { gitClone, gitInit } from "../../../tests/git-repo.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { scratch } from "../../../tests/scratch.ts"
import { answerOf, claimsRecorded, factsAcross, landClaimsOf } from "../commitments-tool.ts"
import * as GitMainLine from "./main-line.ts"
import type { Run } from "../idle.ts"
import * as MemoryRecord from "../memory/record.ts"
import { printable } from "../printable.ts"
import { type Actor, Command, type Snapshot } from "../record.ts"
import { noEvidence } from "../reasons.ts"
import * as Repos from "../repositories.ts"
import { CommitmentRecord, MainLine } from "../service.ts"
import { type Lane, type LandLane, type OrchestrateInput, resolveLand, statusAnswer } from "../tools.ts"

const ENV = {
  PATH: processEnv["PATH"] ?? "/usr/bin:/bin",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t.invalid",
}
const T0 = Date.parse("2026-12-11T10:00:00.000Z")
const ROOT: Actor = { id: "ses_root", role: "root" }
const RUN = "r1"

const git = (repo: string, args: ReadonlyArray<string>) =>
  spawnSync(["git", "-C", repo, ...args], { env: ENV, stdin: "ignore", stdout: "pipe", stderr: "ignore" }).stdout.toString().trim()
const isAncestor = (repo: string, commit: string, of: string) => spawnSync(["git", "-C", repo, "merge-base", "--is-ancestor", commit, of], { env: ENV, stdin: "ignore" }).exitCode === 0

/** Repositories A and B and work's workspaces of them: each a clone under `<dir>/.work/<repository>/`, as work lays them out. */
const worldIn = (dir: string) => {
  const repository = (name: string) =>
    Effect.gen(function* () {
      const path = `${dir}/${name}`
      gitInit(path, ["-q", "-b", "main"], ENV)
      yield* Effect.promise(() => write(`${path}/README`, `${name}\n`, { createPath: true }))
      git(path, ["add", "README"])
      git(path, ["commit", "-q", "-m", "root"])
      return path
    })
  const workspaces = new Map<string, Array<string>>()
  const placeOf = (source: string) => `${dir}/.work/${source.split("/").at(-1) ?? ""}`
  const laneAt = (path: string): Lane => {
    const lane: Lane = { path, head: git(path, ["rev-parse", "HEAD"]), state: "clean" }
    return Option.match(Option.liftPredicate(git(path, ["branch", "--show-current"]), (branch) => branch !== ""), { onNone: () => lane, onSome: (branch) => ({ ...lane, branch }) })
  }
  const listing = (source: string): Repos.Listing => ({ source, rifts: (workspaces.get(source) ?? []).map(laneAt), workrift: false })
  /** A workspace of `source` named `name`, a clone at its main. */
  const workspace = (source: string, name: string) => {
    const path = `${placeOf(source)}/${name}`
    gitClone(source, path, ["-q"], ENV)
    workspaces.set(source, [...(workspaces.get(source) ?? []), path])
    return path
  }
  /** A unit's lane in `source`: its branch `feat/<unit>` with one commit of its own. */
  const lane = (source: string, unit: string) =>
    Effect.gen(function* () {
      const path = workspace(source, unit)
      git(path, ["checkout", "-q", "-b", `feat/${unit}`])
      yield* Effect.promise(() => write(`${path}/${unit}.txt`, `${unit}\n`, { createPath: true }))
      git(path, ["add", `${unit}.txt`])
      git(path, ["commit", "-q", "-m", `feat: ${unit}`])
      return path
    })
  return { repository, workspace, lane, laneAt, listing, placeOf }
}

const LAND: OrchestrateInput = { action: "land" }

effectTest(
  "units whose lanes are in another repository are listed, landed in one part of the run there, and their commitments close on it",
  Effect.gen(function* () {
    const held = yield* Effect.acquireRelease(
      Effect.sync(() => scratch("repositories-")),
      (dir) => Effect.sync(() => dir[Symbol.dispose]()),
    )
    const world = worldIn(held.path)
    const a = yield* world.repository("A")
    const b = yield* world.repository("B")
    const aMain = git(a, ["rev-parse", "main"])
    const u1 = yield* world.lane(b, "u1")
    const u2 = yield* world.lane(b, "u2")
    const a1 = yield* world.lane(a, "a1")
    const runs: ReadonlyArray<Run> = [{ name: RUN, units: ["u1", "u2", "a1"].map((unit) => ({ unit, state: "verify" })) }]
    // Each lane move records the unit's lane (the lane hook's `lane` command): what its repository is read from.
    const record = yield* CommitmentRecord
    const laned = (unit: string, path: string) =>
      record.run(Command.cases.lane.make({ run: "default", unit, startHead: Option.some(git(path, ["rev-parse", "HEAD~1"])), path: Option.some(path) }), { actor: ROOT, now: T0 })
    for (const [unit, path] of [["u1", u1], ["u2", u2], ["a1", a1]] as const) yield* laned(unit, path)
    const openLanes = Effect.map(record.read, (snapshot) => Repos.lanePathsOf(snapshot, false))
    // The rift plugin's list: the session's base (A), or the base a path is a workspace of, by work's layout.
    const list = (source: Option.Option<string>) =>
      Option.match(source, {
        onNone: () => Effect.succeed(world.listing(a)),
        onSome: (path) =>
          Option.match(Arr.findFirst([a, b], (each) => path.startsWith(`${world.placeOf(each)}/`)), {
            onNone: () => Effect.fail(`${path} is in no base`),
            onSome: (base) => Effect.succeed(world.listing(base)),
          }),
      })
    // 1. Status lists every unit with its lane, B's in B.
    const repos = yield* Repos.lanesAcross(list, yield* openLanes)
    expect(Repos.listings(repos).map((listing) => listing.source)).toEqual([a, b])
    const status = statusAnswer(runs, Repos.lanesIn(repos), false)
    expect(status).not.toContain("no lane")
    for (const path of [u1, u2, a1]) expect(status).toContain(path)

    // 2. A land queues every handed-back unit, and its run has one part for each repository.
    const landedOf = (tables: ReadonlyArray<Run>) =>
      Effect.gen(function* () {
        const now = yield* Repos.lanesAcross(list, yield* openLanes)
        const resolved = resolveLand(LAND, tables, Repos.lanesIn(now), false)
        if (!("units" in resolved)) return yield* Effect.die(resolved)
        expect(resolved.warnings).toEqual([])
        return Repos.byRepository(now, resolved.units, (each) => each.lane.path)
      })
    const merge = (group: Repos.Group<LandLane>) =>
      Effect.sync(() => {
        for (const each of group.items) {
          git(group.source, ["fetch", "-q", each.lane.path, "HEAD"])
          git(group.source, ["merge", "-q", "--no-edit", "FETCH_HEAD"])
        }
        return group.items.map((each) => ({ path: each.lane.path, head: each.lane.head }))
      })
    const parts = yield* landedOf(runs)
    expect(parts.map((group) => [group.source, group.home, group.items.map((each) => each.unit)])).toEqual([[a, true, ["a1"]], [b, false, ["u1", "u2"]]])

    // 3. B's part lands both on B's main; A's main is untouched.
    const inB = Option.getOrThrow(Arr.get(parts, 1))
    const landedB = yield* merge(inB)
    for (const path of [u1, u2]) expect(isAncestor(b, git(path, ["rev-parse", "HEAD"]), "main")).toBe(true)
    expect(git(a, ["rev-parse", "main"])).toBe(aMain)

    // 4. The commitments of B's units close on that land, read against B's main; one landed by hand in B reads landed.
    const u3 = yield* world.lane(b, "u3")
    yield* laned("u3", u3)
    const facts = (snapshot: Snapshot) =>
      Effect.gen(function* () {
        const across = yield* Repos.lanesAcross(list, Repos.lanePathsOf(snapshot, true))
        return yield* factsAcross(yield* MainLine, Repos.checkoutsOf(across, a), () => Effect.succeed(new Set<string>()), snapshot, T0)
      }).pipe(Effect.orDie, Effect.provide(GitMainLine.layer))
    const claims = landClaimsOf(yield* record.read, landedB)
    const after = yield* claimsRecorded(claims, "orchestrate-land", ROOT.id, { id: "orchestrate-land", role: "plugin" }, T0 + 1000, facts)
    expect(["u1", "u2"].map((unit) => after.commitments.get(unit)?.state)).toEqual(["landed", "landed"])
    const u3Head = git(u3, ["rev-parse", "HEAD"])
    git(b, ["fetch", "-q", u3, "HEAD"])
    git(b, ["merge", "-q", "--no-edit", "FETCH_HEAD"])
    const said = yield* answerOf({ action: "landed", id: "u3", head: u3Head }, ROOT, T0 + 2000, {
      facts,
      register: () => Effect.fail(printable("no register")),
      checkout: a,
      question: () => Effect.fail(printable("no questions")),
    })
    expect(String(said)).toContain("landed: ")
    expect((yield* record.read).commitments.get("u3")?.state).toBe("landed")

    // 5. A's unit lands on A's main in a run of A's alone; B's main stays where its land put it.
    const bLanded = git(b, ["rev-parse", "main"])
    const [inA, ...rest] = yield* landedOf([{ name: RUN, units: [{ unit: "u1", state: "merged" }, { unit: "u2", state: "merged" }, { unit: "a1", state: "verify" }] }])
    expect(rest).toEqual([])
    yield* merge(Option.getOrThrow(Option.fromUndefinedOr(inA)))
    expect(git(a, ["rev-parse", "main"])).toBe(git(a1, ["rev-parse", "HEAD"]))
    expect(git(b, ["rev-parse", "main"])).toBe(bLanded)
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(GitMainLine.layer, MemoryRecord.layer, noEvidence))),
  hangGuard("process-fixture"),
)
