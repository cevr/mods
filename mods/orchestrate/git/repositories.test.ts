// @reads all
// @reads-reason nonliteral subprocess arguments at mods/orchestrate/git/repositories.test.ts: spawnSync(["git", "-C", repo, ...args], { env: ENV, stdin: "ignore", stdout: "pipe", stderr: "ignore" })
// A session in repository A whose units' lanes were made in repository B (`orchestrate lane` with `source`): status,
// verify, land and the commitment record follow each unit to the repository its lane is in, read from the lane path
// its lane move recorded (repositories.ts), over real git in scratch repositories this test makes and removes. The rift
// plugin is a world of workspaces laid out as work lays them (`<dir>/.work/<repository>/<name>`), each a clone; a land
// is one land per repository, its one merge check fast-forwarding that repository's main to what the units' lanes hold.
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
import * as MemoryRunDocs from "../memory/run-docs.ts"
import { printable } from "../printable.ts"
import { type Actor, Command, type Snapshot } from "../record.ts"
import { noEvidence } from "../reasons.ts"
import * as Repos from "../repositories.ts"
import { CommitmentRecord, MainLine, RunDocs } from "../service.ts"
import { type Lane, type OrchestrateInput, resolveLand, resolveVerify, statusAnswer } from "../tools.ts"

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

const batchesStore = MemoryRunDocs.empty()
const VERIFY: OrchestrateInput = { action: "verify" }
const LAND: OrchestrateInput = { action: "land" }

effectTest(
  "units whose lanes are in another repository are listed, verified in one batch, landed in one land there, and their commitments close on it",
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
    const ports: Repos.VerifyPorts<never, never> = {
      verifyLane: (source, name, at) =>
        Effect.sync(() => {
          const path = world.workspace(Option.getOrElse(source, () => a), `verify-${name}`)
          git(path, ["checkout", "-q", "--detach", at])
          return { lane: world.laneAt(path), made: true }
        }),
      batchUnit: (unit, lane) => Effect.succeed({ unit, run: Option.some(RUN), round: 1, head: lane.head, request: Option.none() }),
      fleetHeads: () => Effect.succeedNone,
    }

    // 1. Status lists every unit with its lane, B's in B.
    const repos = yield* Repos.lanesAcross(list, yield* openLanes)
    expect(Repos.listings(repos).map((listing) => listing.source)).toEqual([a, b])
    const status = statusAnswer(runs, Repos.lanesIn(repos), false)
    expect(status).not.toContain("no lane")
    for (const path of [u1, u2, a1]) expect(status).toContain(path)

    // 2. Verify: one candidate in B from B's main and both lane heads, one batch naming both; A's unit in its own, on A's main.
    const resolved = resolveVerify(VERIFY, runs, Repos.lanesIn(repos), false, yield* Repos.acceptedOf(runs, Repos.lanesIn(repos), false))
    if (!("units" in resolved)) return yield* Effect.die(resolved)
    const groups = Repos.byRepository(repos, resolved.units, (each) => each.lane.path)
    expect(groups.map((group) => [group.source, group.items.map((each) => each.unit)])).toEqual([[a, ["a1"]], [b, ["u1", "u2"]]])
    const verified = yield* Effect.forEach(groups, (group) => Repos.verifyIn(ports, group, Repos.checkoutOf(group, a), Option.none(), Option.none()))
    const [inA, inB] = [Option.getOrThrow(Arr.get(verified, 0)), Option.getOrThrow(Arr.get(verified, 1))]
    const bMain = git(b, ["rev-parse", "main"])
    expect(inB.batch.base).toBe(bMain)
    expect(inB.lane.path.startsWith(world.placeOf(b))).toBe(true)
    for (const path of [u1, u2]) expect(isAncestor(inB.lane.path, git(path, ["rev-parse", "HEAD"]), inB.batch.head)).toBe(true)
    expect(inA.batch.base).toBe(aMain)
    expect([...batchesStore.batches.values()].map((batch) => [batch.id, batch.heads.map((each) => each.unit)])).toEqual([[inA.batch.name, ["a1"]], [inB.batch.name, ["u1", "u2"]]])

    // 3. B's batch accepted: one land lands both on B's main, its one merge check on the candidate; A's main is untouched.
    yield* (yield* RunDocs).decide({ run: RUN, id: inB.batch.name, verdict: "accepted", findings: `verifier ${inB.batch.name} r1: accepted` })
    const lands: Array<{ readonly source: string; readonly units: ReadonlyArray<string> }> = []
    const land = (group: Repos.Group<{ readonly path: string; readonly unit: string }>) =>
      Effect.sync(() => {
        lands.push({ source: group.source, units: group.items.map((each) => each.unit) })
        // The land's one merge check: the repository's main merged with every lane, which holds the candidate now.
        for (const each of group.items) {
          git(group.source, ["fetch", "-q", each.path, "HEAD"])
          git(group.source, ["merge", "-q", "--ff-only", "FETCH_HEAD"])
        }
        return group.items.map((each) => ({ path: each.path, head: git(each.path, ["rev-parse", "HEAD"]) }))
      })
    const landOnce = (runs: ReadonlyArray<Run>) => Effect.gen(function* () {
      const now = yield* Repos.lanesAcross(list, yield* openLanes)
      const accepted = yield* Repos.acceptedOf(runs, Repos.lanesIn(now), false)
      const resolvedLand = resolveLand(LAND, runs, Repos.lanesIn(now), false, accepted)
      if (!("rifts" in resolvedLand)) return yield* Effect.die(resolvedLand)
      return yield* Repos.landAcross(now, a, resolvedLand.rifts, accepted, land)
    })
    const landedB = yield* landOnce(runs)
    expect(lands).toEqual([{ source: b, units: ["u1", "u2"] }])
    expect(git(b, ["rev-parse", "main"])).toBe(inB.batch.head)
    expect(git(a, ["rev-parse", "main"])).toBe(aMain)

    // 4. The commitments of B's units close on that land, read against B's main; one landed by hand in B reads landed.
    const u3 = yield* world.lane(b, "u3")
    yield* laned("u3", u3)
    const facts = (snapshot: Snapshot) =>
      Effect.gen(function* () {
        const across = yield* Repos.lanesAcross(list, Repos.lanePathsOf(snapshot, true))
        return yield* factsAcross(yield* MainLine, Repos.checkoutsOf(across, a), () => Effect.succeed(new Set<string>()), snapshot, T0)
      }).pipe(Effect.orDie, Effect.provide(GitMainLine.layer))
    const claims = landClaimsOf(yield* record.read, landedB.flatMap((each) => each.answer))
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

    // 5. A's unit, its own batch accepted, lands on A's main in a land of A's alone; B's main stays where its land put it.
    const bLanded = git(b, ["rev-parse", "main"])
    yield* (yield* RunDocs).decide({ run: RUN, id: inA.batch.name, verdict: "accepted", findings: `verifier ${inA.batch.name} r1: accepted` })
    yield* landOnce([{ name: RUN, units: [{ unit: "u1", state: "merged" }, { unit: "u2", state: "merged" }, { unit: "a1", state: "verify" }] }])
    expect(lands).toEqual([{ source: b, units: ["u1", "u2"] }, { source: a, units: ["a1"] }])
    expect(git(a, ["rev-parse", "main"])).toBe(inA.batch.head)
    expect(git(b, ["rev-parse", "main"])).toBe(bLanded)
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(GitMainLine.layer, MemoryRunDocs.layer(batchesStore), MemoryRecord.layer, noEvidence))),
  hangGuard("process-fixture"),
)
