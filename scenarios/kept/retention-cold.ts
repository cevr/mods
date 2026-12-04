// Retention on a server nobody opened the project on, the verifier's run 5dabd94e (batch-mods-0f13b7b): a root in the
// project that holds an open commitment (orchestrate's record, keyed by the project's repository) and a quiet root in
// the scratch home, both 40 days old. Ten times the server starts cold (its one location the home, no request to the
// project), passes run after the quiet, and it stops; between starts the store is read. The commitment root stays
// through all ten, kept as protected: the project's orchestrate copy indexed it in the host's storage when the
// commitment was added (mods/orchestrate/retention-index.ts), and a pass reads that index whichever copy holds it.
// A quiet root of the project goes, so passes ran and removed what the index and the other sources cover; the home's,
// in no ledger project (a step there would not be recorded), stays, counted no-project.
import { Database } from "bun:sqlite"
import { Array as Arr, Clock, Effect, FileSystem, Option, Path, Ref, Schema } from "effect"
import { cell, printed, session } from "../runner/drive.ts"
import { firePass, TRIGGERED } from "../runner/kit.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS } from "../runner/server.ts"
import { projectOrigin } from "./project-origin.ts"
import { age, DAY_MS, linesOf, storeOf } from "./session-retention.ts"

const RESTARTS = 10
// Retention's timer held off (kit.ts `TRIGGERED`): each round fires its passes in the home's copy, the cold server's one location.
const KNOBS = { ...DEFAULT_KNOBS, retention: true, ...TRIGGERED, cold: true }
const COMMIT = 'tools.commitments({ action: "add", source_kind: "bug", source_ref: "plan.md:1", parts: [{ id: "keep-cold-1", title: "retention cold-start probe commitment" }] }).then((r) => JSON.stringify(r).slice(0, 200), (e) => "ERR " + e.message)'
const Created = Schema.fromJsonString(Schema.Struct({ data: Schema.Struct({ id: Schema.String }) }))

/** Which of `ids` the stopped server's store holds. */
const held = (file: string, ids: ReadonlyArray<string>) =>
  Effect.acquireUseRelease(
    Effect.try({ try: () => new Database(file, { readonly: true }), catch: (cause) => new ScenarioFailed({ step: "store", reason: String(cause) }) }),
    (db) => Effect.sync(() => ids.map((id) => Option.isSome(Option.fromNullishOr(db.query("SELECT 1 AS one FROM session_v2 WHERE id = ?").get(id))))),
    (db) => Effect.sync(() => db.close()),
  )

export const retentionCold: Scenario = {
  name: "retention-cold",
  covers: ["mods/memory/", "cmd/memory/", "cmd/orchestrate/", "mods/orchestrate/retention-index.ts", "scenarios/runner/server.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const local = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) => effect.pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path))
    const now = yield* Clock.currentTimeMillis

    // The project is in a ledger project, as the owner's checkouts are; the scratch home is in none.
    yield* projectOrigin(server)
    const root = yield* session(server)
    const plain = yield* session(server)
    const promised = Option.getOrElse(yield* cell(server, root, printed("COMMIT", COMMIT), "COMMIT"), () => "none")
    const quiet = yield* server.post("/api/session", { agent: "orchestrator", location: { directory: server.home } }).pipe(
      Effect.flatMap((text) => Schema.decodeUnknownEffect(Created)(text)),
      Effect.map((created) => created.data.id),
      Effect.mapError((cause) => new ScenarioFailed({ step: "home session", reason: String(cause) })),
    )
    const file = yield* local(storeOf(server.home))
    yield* server.restart({ ...DEFAULT_KNOBS, retention: false }, local(age(file, [root, quiet, plain], now - 40 * DAY_MS)))

    // Each round: a cold start, three passes fired in the home (no request opens the project), each answered with its
    // line, a stop, and the store read while stopped.
    const seen = yield* Ref.make<ReadonlyArray<ReadonlyArray<boolean>>>([])
    yield* Effect.forEach(Arr.range(1, RESTARTS), (round) =>
      Effect.gen(function* () {
        yield* server.restart(KNOBS, held(file, [root, quiet, plain]).pipe(Effect.flatMap((found) => Ref.update(seen, (all) => [...all, found]))))
        yield* Effect.forEach(Arr.range(1, 3), () => firePass(server, server.home), { discard: true })
        return round
      }), { discard: true })
    yield* server.restart({ ...DEFAULT_KNOBS, retention: false }, held(file, [root, quiet, plain]).pipe(Effect.flatMap((found) => Ref.update(seen, (all) => [...all, found]))))
    // The first read is before any cold start; each later one after a cold start's passes.
    const after = (yield* Ref.get(seen)).slice(1)
    const logs = yield* server.logs
    return outcomeOf([
      [promised.includes("added keep-cold-1"), `the project's root holds an open commitment (${promised.slice(0, 160)})`],
      [after.length === RESTARTS && after.every((found) => found[0] === true), `the 40-day-old commitment root stayed through ${after.filter((found) => found[0] === true).length} of ${RESTARTS} cold starts`],
      [after.some((found) => found[2] === false), `the project's own quiet root went, so passes removed what their answers cover (${linesOf(logs).length} pass lines)`],
      [after.every((found) => found[1] === true) && linesOf(logs).some((row) => (row[6] ?? 0) > 0), `the home's quiet root, in no ledger project, stayed, counted no-project (${after.filter((found) => found[1] === true).length} of ${after.length} starts)`],
      [linesOf(logs).some((row) => (row[2] ?? 0) > 0), `the pass lines count the commitment tree as kept protected, by the project's index entry (${linesOf(logs).filter((row) => (row[2] ?? 0) > 0).length} lines)`],
    ])
  }),
}
