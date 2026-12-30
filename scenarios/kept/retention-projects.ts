// Retention across projects, the verifier's failures 1 to 3 (batch-mods-1a935b9): who can vouch for a tree no longer
// depends on which plugin copy holds the pass, because orchestrate's protections are an index in the host's storage.
// Set up with the project (A) open: 201 quiet roots in A and one holding an open commitment, 40 days old; ten roots in
// a second project (B), 90 days old, never opened; one more root in B, new. Then:
// 1. The server starts cold (no client, its one location the scratch home) with passes of five trees: A's 201 go,
//    five a pass at most, though ten older B trees (kept: B never indexed) come first in age, and A's commitment root
//    stays. A is opened after the start, as a client would.
// 2. B, opened once A's passes are done, has its ten go without a restart.
// 3. B closed (a cold start that never opens it), its newer root, aged meanwhile, goes too: B's entry outlives its copy.
import { Array as Arr, Clock, Effect, Exit, FileSystem, Option, Path, Schema } from "effect"
import { cell, printed, session, until } from "../runner/drive.ts"
import { firePass, publishIndex, TRIGGERED } from "../runner/kit.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, type Server } from "../runner/server.ts"
import { otherProject, projectOrigin } from "./project-origin.ts"
import { age, DAY_MS, exists, linesOf, storeOf } from "./session-retention.ts"

const A_TREES = 201
const B_TREES = 10
const PER_PASS = 5
// Retention's timers held off: every pass is fired in the home's copy (the only location at the start), which holds the
// lease, as the verifier's service did; A is opened before the first pass.
const KNOBS = { ...DEFAULT_KNOBS, retention: true, ...TRIGGERED, retentionTrees: PER_PASS, cold: true }

/** Passes fired in the home's copy, one after another, until `done` holds of what is left (at most `most`): their lines. */
const passesUntil = (server: Server, most: number, done: Effect.Effect<boolean, ScenarioFailed>) =>
  Effect.gen(function* () {
    const lines: Array<string> = []
    const step = (n: number): Effect.Effect<void, ScenarioFailed> =>
      Effect.flatMap(done, (finished) =>
        Effect.suspend(() => Effect.when(Effect.flatMap(firePass(server, server.home), (line) => Effect.andThen(Effect.sync(() => lines.push(line)), step(n + 1))), Effect.succeed(!finished && n < most))).pipe(Effect.asVoid),
      )
    yield* step(0)
    return lines.filter((line) => line !== "")
  })
const COMMIT = 'tools.commitments({ action: "add", source_kind: "bug", source_ref: "plan.md:1", parts: [{ id: "keep-projects-1", title: "retention projects probe commitment" }] }).then((r) => JSON.stringify(r).slice(0, 200), (e) => "ERR " + e.message)'
const Created = Schema.fromJsonString(Schema.Struct({ data: Schema.Struct({ id: Schema.String }) }))

/** A root in `directory`, made as a client makes one (no location opened for it). */
const rootIn = (server: Server, directory: string) =>
  server.post("/api/session", { agent: "orchestrator", location: { directory } }).pipe(
    Effect.flatMap((text) => Schema.decodeUnknownEffect(Created)(text)),
    Effect.map((created) => created.data.id),
    Effect.mapError((cause) => new ScenarioFailed({ step: "root", reason: String(cause) })),
  )

/** How many of `ids` the host still has. */
const left = (server: Server, ids: ReadonlyArray<string>) => Effect.map(Effect.forEach(ids, (id) => exists(server, id), { concurrency: 8 }), (found) => found.filter(Boolean).length)

export const retentionProjects: Scenario = {
  name: "retention-projects",
  covers: ["mods/memory/", "cmd/memory/", "cmd/orchestrate/", "mods/orchestrate/retention-index.ts", "mods/orchestrate/filestore/record-file.ts", "scenarios/runner/server.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const local = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) => effect.pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path))
    const projectB = path.join(path.dirname(server.project), "project-b")
    yield* fs.makeDirectory(projectB, { recursive: true }).pipe(Effect.mapError((cause) => new ScenarioFailed({ step: "project b", reason: String(cause) })))
    // Both are in ledger projects, as the owner's checkouts are: one in none keeps every tree (no-project).
    yield* projectOrigin(server)
    yield* otherProject(server, projectB, "project-b")
    const now = yield* Clock.currentTimeMillis

    // A open (the runner's start): its commitment root, its quiet roots; B's roots made from A, B never opened.
    const promisedRoot = yield* session(server)
    const promised = Option.getOrElse(yield* cell(server, promisedRoot, printed("COMMIT", COMMIT), "COMMIT"), () => "none")
    const quietA = yield* Effect.forEach(Arr.range(1, A_TREES), () => rootIn(server, server.project), { concurrency: 8 })
    const quietB = yield* Effect.forEach(Arr.range(1, B_TREES), () => rootIn(server, projectB), { concurrency: 4 })
    const laterB = yield* rootIn(server, projectB)
    // The owner's newest root is in A, never aged: a notice to the owner goes to the newest root (cmd/pool/server.ts
    // `signInOwner`: this server has no login), and a notice opens the project it goes to. B is opened by step 2 alone.
    yield* rootIn(server, server.project)
    const file = yield* local(storeOf(server.home))
    yield* server.restart(
      { ...DEFAULT_KNOBS, retention: false },
      local(
        Effect.gen(function* () {
          yield* age(file, [promisedRoot, ...quietA], now - 40 * DAY_MS)
          yield* age(file, quietB, now - 90 * DAY_MS)
        }),
      ),
    )

    // 1. A cold start with retention on; A opened after it, as a client does, and kept open.
    yield* server.restart(KNOBS)
    yield* server.getIn("/api/plugin", server.project)
    const linesA = yield* passesUntil(server, 2 * Math.ceil(A_TREES / PER_PASS), Effect.map(left(server, quietA), (count) => count === 0))
    const aGone = (yield* left(server, quietA)) === 0
    const phase1 = linesOf(linesA.join("\n"))
    const aLeft = yield* left(server, quietA)
    const promisedKept = yield* exists(server, promisedRoot)
    const bKeptEarly = yield* left(server, quietB)

    // 2. B opened only once A's passes are done (the home's copy holding the lease all along): its ten go, no restart.
    const bBeforeOpen = yield* left(server, quietB)
    yield* server.getIn("/api/plugin", projectB)
    // B's copy writes its index entry on its start; written again on request, so the next pass reads it.
    // B's copy answers once its plugins have loaded: asked again on each change until then.
    yield* until(Effect.exit(publishIndex(server, projectB)), Exit.isSuccess, 60_000)
    const linesB = yield* passesUntil(server, 2 * Math.ceil(B_TREES / PER_PASS) + 2, Effect.map(left(server, quietB), (count) => count === 0))
    const bLeft = yield* left(server, quietB)
    const bGone = bLeft === 0
    const phase2 = linesOf(linesB.join("\n"))

    // 3. B closed: a cold start that never opens B, its newer root aged meanwhile.
    yield* server.restart(KNOBS, local(age(file, [laterB], now - 40 * DAY_MS)))
    yield* passesUntil(server, 4, Effect.map(exists(server, laterB), (found) => !found))
    const laterGone = !(yield* exists(server, laterB))
    const laterKept = yield* exists(server, laterB)
    const promisedStill = yield* exists(server, promisedRoot)

    const removedRows = phase1.filter((row) => (row[0] ?? 0) > 0)
    // A pass that removed nothing while removable trees still waited behind it: kept trees used up its looks.
    const stalled = phase1.slice(0, phase1.findLastIndex((row) => (row[0] ?? 0) > 0)).filter((row) => (row[0] ?? 0) === 0).length
    return outcomeOf([
      [promised.includes("added keep-projects-1"), `A's root holds an open commitment (${promised.slice(0, 160)})`],
      [aGone && aLeft === 0, `a cold start removed A's old trees: ${A_TREES - aLeft} of ${A_TREES} in ${removedRows.length} passes`],
      [removedRows.length > 0 && stalled === 0, `no pass stalled behind kept trees while A's waited (${stalled} passes removed nothing before the last removal)`],
      [phase1.every((row) => (row[0] ?? 0) <= PER_PASS), `no pass removed more than ${PER_PASS} trees (most: ${Math.max(0, ...phase1.map((row) => row[0] ?? 0))})`],
      [bKeptEarly === B_TREES && phase1.some((row) => (row[4] ?? 0) === B_TREES), `B's ten older trees were kept as project-not-indexed while A's went (${bKeptEarly} left)`],
      [promisedKept && promisedStill, "A's commitment root stayed through both cold starts"],
      [bBeforeOpen === B_TREES && bGone && bLeft === 0, `B, opened after A's passes, had its ten go without a restart (${bBeforeOpen} there when it opened, ${B_TREES - bLeft} of ${B_TREES} gone, ${phase2.length} pass lines read after)`],
      [laterGone && !laterKept, "B closed, its later-aged root went: B's index entry outlived its copy"],
    ])
  }),
}
