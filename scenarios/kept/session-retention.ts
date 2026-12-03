// Session retention on the built pair (mods/memory retention.ts, sweep.ts; cmd/memory/retention.ts). Old sessions are
// made by writing their times into the SCRATCH store while the scratch server is stopped (the runner's
// `restart(knobs, whileStopped)`): four trees quiet for 40 days (one a root with a child and a grandchild), a root
// active yesterday with a child quiet for 31 days, a root quiet for 40 days with an open question, and a new root.
// Switched off, nothing goes and no pass logs; the dry run counts what would go. Switched on (a pass every 2 s, one
// tree each), the old trees go by the host's remove, a restart after the first pass and the next server finishes
// the rest, the rest stay, every summary line matches, and a read of a removed session says retention removed it.
// A server that begins to shut down starts no pass. Last, keeping only seconds, a quiet root goes while the root of a
// working agy subagent and a root holding a monitor stay.
// Stopped again, it reports what the store holds: the removed sessions' search index rows, and the file's size, pages
// and free pages before and after (the fork never vacuums: auto_vacuum and the freed pages are reported, not changed).
import { Database } from "bun:sqlite"
import { Array as Arr, Clock, Effect, FileSystem, Option, Path, Ref, Schema } from "effect"
import { cell, context, holdsFor, printed, prompt, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, ScenarioFailed, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, RETENTION_EVERY_MS, type Server } from "../runner/server.ts"
import { projectOrigin } from "./project-origin.ts"

export const DAY_MS = 86_400_000
/** How long the live-work phase keeps a quiet tree, seconds. */
const SECONDS_KEPT = 15
/** About 60 KB of text per prompted root, under the index's 64 KB a column, so each one weighs on the file. */
const FILLER = Arr.makeBy(6000, (i) => `word${i % 997}`).join(" ")
const LINE = /memory retention: removed (\d+) trees \((\d+) sessions\), kept: protected (\d+), incomplete (\d+), project-not-indexed (\d+), ledger-unread (\d+), no-project (\d+), (\d+) failed, (\d+) waiting/g

const Created = Schema.fromJsonString(Schema.Struct({ data: Schema.Struct({ id: Schema.String }) }))

const failed = (step: string) => (cause: unknown) => new ScenarioFailed({ step, reason: String(cause) })

/** A child of `parentID`, as the host's create makes one. */
const child = (server: Server, parentID: string) =>
  server.post("/api/session", { parentID }).pipe(
    Effect.flatMap((text) => Schema.decodeUnknownEffect(Created)(text)),
    Effect.map((created) => created.data.id),
    Effect.mapError(failed("child")),
  )

/** A root whose one turn carries the filler, answered. */
const prompted = (server: Server, word: string) =>
  Effect.gen(function* () {
    const id = yield* session(server)
    yield* prompt(server, id, `${FILLER}\nverify: say ${word}`)
    yield* until(context(server, id), (text) => text.includes(word), 60_000)
    return id
  })

/** Whether the host still has the session. */
export const exists = (server: Server, id: string) => server.get(`/api/session/${id}`).pipe(Effect.as(true), Effect.orElseSucceed(() => false))

const sqlite = <A>(step: string, file: string, readonly: boolean, body: (db: Database) => A) =>
  Effect.acquireUseRelease(
    Effect.try({ try: () => new Database(file, { readonly }), catch: failed(step) }),
    (db) => Effect.try({ try: () => body(db), catch: failed(step) }),
    (db) => Effect.sync(() => db.close()),
  )

/** The scratch server's session store: the one `.db` under its home holding `session_v2`. */
export const storeOf = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const share = path.join(home, ".local/share")
    const files = (yield* fs.readDirectory(share, { recursive: true }).pipe(Effect.mapError(failed("store")))).filter((file) => file.endsWith(".db")).map((file) => path.join(share, file))
    const held = yield* Effect.filter(files, (file) =>
      sqlite("store", file, true, (db) => db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_v2'").all().length > 0).pipe(Effect.orElseSucceed(() => false)),
    )
    return yield* Option.match(Arr.head(held), { onNone: () => Effect.fail(new ScenarioFailed({ step: "store", reason: `no session store under ${share}` })), onSome: Effect.succeed })
  })

/** Sets every time of each session to `at` (busy just before idle: quiet, not running). */
export const age = (file: string, ids: ReadonlyArray<string>, at: number) =>
  sqlite("age", file, false, (db) => {
    const set = db.query("UPDATE session_v2 SET time_created = ?, time_updated = ?, time_busy = ?, time_idle = ?, time_viewed = NULL WHERE id = ?")
    for (const id of ids) set.run(at, at, at - 1000, at, id)
  })

interface Measure {
  readonly bytes: number
  readonly pages: number
  readonly free: number
  readonly vacuum: number
  readonly rows: ReadonlyMap<string, number>
}

/** The store's size on disk (with its WAL), its pages, free pages and auto_vacuum mode, and each session's index rows. */
const measure = (file: string, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const size = (name: string) => Effect.map(fs.stat(name), (info) => Number(info.size)).pipe(Effect.orElseSucceed(() => 0))
    const bytes = (yield* size(file)) + (yield* size(`${file}-wal`))
    return yield* sqlite("measure", file, true, (db): Measure => {
      const one = (sql: string) => Number(Object.values(db.query(sql).get() ?? {})[0] ?? 0)
      const count = db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM session_search_document WHERE session_id = ?")
      return {
        bytes,
        pages: one("PRAGMA page_count"),
        free: one("PRAGMA freelist_count"),
        vacuum: one("PRAGMA auto_vacuum"),
        rows: new Map(ids.map((id) => [id, count.get(id)?.n ?? 0])),
      }
    })
  })

const sum = (rows: ReadonlyArray<ReadonlyArray<number>>, column: number) => rows.reduce((total, row) => total + (row[column] ?? 0), 0)
/** The most pass lines one server run logged after its shutdown started: a stop ends a running pass without its line, and none starts. */
export const afterShutdown = (logs: string) => {
  const events = [...logs.matchAll(/run=(\w+) message="(shutdown started|memory retention: [^"]*)"/g)].map((match) => ({ run: match[1] ?? "", what: match[2] ?? "" }))
  const stopped = new Set<string>()
  const late: Array<string> = []
  for (const event of events) {
    if (event.what === "shutdown started") stopped.add(event.run)
    else if (stopped.has(event.run)) late.push(event.run)
  }
  return Math.max(0, ...[...new Set(late)].map((run) => late.filter((each) => each === run).length))
}
/** Each pass line's counts: removed trees, removed sessions, kept protected, kept incomplete, kept project-not-indexed, kept ledger-unread, kept no-project, failed, waiting. */
export const linesOf = (logs: string) => [...logs.matchAll(LINE)].map((match) => match.slice(1, 10).map(Number))

export const sessionRetention: Scenario = {
  name: "session-retention",
  covers: ["mods/memory/", "cmd/memory/", "scenarios/runner/server.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const local = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) => effect.pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path))
    const now = yield* Clock.currentTimeMillis

    // The project is in a ledger project, as the owner's checkouts are: one in none keeps every tree (no-project).
    yield* projectOrigin(server)
    const old = yield* prompted(server, "OLD_SAID")
    const oldKid = yield* child(server, old)
    const oldGrandkid = yield* child(server, oldKid)
    const others = yield* Effect.forEach(["OLD2_SAID", "OLD3_SAID", "OLD4_SAID"], (word) => prompted(server, word))
    const live = yield* prompted(server, "LIVE_SAID")
    const liveKid = yield* child(server, live)
    const asked = yield* prompted(server, "ASKED_SAID")
    const question = yield* cell(server, asked, printed("ASK", 'tools.ask_user_async({ questions: [{ question: "Keep the retention test tree?", assume: "keep it" }] }).then((r) => JSON.stringify(r))'), "ASK")
    const fresh = yield* prompted(server, "FRESH_SAID")
    const removed = [old, oldKid, oldGrandkid, ...others]
    const kept = [live, liveKid, asked, fresh]

    // Stopped: the old sessions' times written into the scratch store, the store measured.
    const file = yield* local(storeOf(server.home))
    const measured = yield* Ref.make(Option.none<Measure>())
    yield* server.restart(
      DEFAULT_KNOBS,
      local(
        Effect.gen(function* () {
          yield* age(file, [old, oldKid, oldGrandkid, ...others, asked], now - 40 * DAY_MS)
          yield* age(file, [live], now - DAY_MS)
          yield* age(file, [liveKid], now - 31 * DAY_MS)
          yield* Ref.set(measured, Option.some(yield* measure(file, [...removed, ...kept])))
        }),
      ),
    )
    const before = yield* Ref.get(measured)

    // Off: nothing goes for three pass periods, no pass logs, and the dry run counts what would go.
    const everyone = Effect.map(Effect.forEach([...removed, ...kept], (id) => exists(server, id)), (found) => found.every(Boolean))
    const quiet = yield* holdsFor(
      Effect.all([everyone, server.logs]),
      ([all, logs]) => all && !logs.includes("memory retention:"),
      3 * RETENTION_EVERY_MS,
    )
    const dry = Option.getOrElse(yield* cell(server, fresh, printed("DRY", "tools.sessions_retention({}).then((r) => JSON.stringify(r))"), "DRY"), () => "none")

    // On: the first pass removes one tree; a restart then, and the next server finishes the rest.
    yield* server.restart({ ...DEFAULT_KNOBS, retention: true })
    const first = yield* until(server.logs, (logs) => linesOf(logs).some((row) => (row[0] ?? 0) > 0), 60_000)
    const beforeRestart = sum(linesOf(first.value), 0)
    yield* server.restart({ ...DEFAULT_KNOBS, retention: true })
    const gone = yield* until(
      Effect.forEach(removed, (id) => exists(server, id)),
      (found) => found.every((each) => !each),
      90_000,
    )
    const stayed = yield* Effect.forEach(kept, (id) => exists(server, id))
    // A pass logs its line after its last remove: read the log once the line of the last tree is written.
    const logged = yield* until(server.logs, (logs) => sum(linesOf(logs), 0) >= 4, 15_000)
    const rows = linesOf(logged.value)
    const allLines = [...logged.value.matchAll(/memory retention: [^\n"]*/g)].map((match) => match[0])
    const recalled = Option.getOrElse(
      yield* cell(server, fresh, printed("GONE", `tools.sessions_read({ sessionID: "${old}" }).then(() => "READ", (e) => "ERR " + e.message)`), "GONE"),
      () => "none",
    )

    // Stopped again: the store after.
    yield* server.restart(
      DEFAULT_KNOBS,
      local(Effect.flatMap(measure(file, [...removed, ...kept]), (seen) => Ref.set(measured, Option.some(seen)))),
    )
    const after = yield* Ref.get(measured)

    // Live work keeps a tree whatever its age: retention keeping seconds, a root whose agy subagent still works and a
    // root holding a monitor stay while a quiet root made beside them goes.
    yield* server.restart({ ...DEFAULT_KNOBS, retention: true, retentionDays: SECONDS_KEPT / 86_400 })
    const watched = yield* session(server)
    const monitor = yield* cell(server, watched, printed("MON", 'tools.monitor({ command: "false", intervalSeconds: 600, timeoutSeconds: 3600, note: "never done" }).then((r) => JSON.stringify(r))'), "MON")
    const external = yield* session(server)
    const started = yield* cell(server, external, printed("AGY", `tools.subagent({ agent: "agy", description: "hang (lane: ${server.project})", prompt: "HANG 1" }).then((h) => h.sessionID)`), "AGY", 90_000)
    const worker = Option.getOrElse(started, () => "")
    const quietRoot = yield* prompted(server, "QUIET_SAID")
    const quietGone = yield* until(exists(server, quietRoot), (found) => !found, 120_000)
    const liveWork = yield* Effect.forEach([watched, external, worker], (id) => exists(server, id))
    yield* cell(server, external, printed("STOP", `tools.subagent.handle("${worker}").then((h) => h.stop()).then(() => "ok", (e) => "ERR " + e.message)`), "STOP", 60_000)
    const report = (label: string, seen: Option.Option<Measure>) =>
      Option.match(seen, {
        onNone: () => `${label}: not measured`,
        onSome: (m) => `${label}: ${m.bytes} bytes (with WAL), ${m.pages} pages, ${m.free} free pages, auto_vacuum ${m.vacuum}`,
      })
    const indexLeft = Option.match(after, { onNone: () => -1, onSome: (m) => removed.reduce((total, id) => total + (m.rows.get(id) ?? 0), 0) })
    const indexBefore = Option.match(before, { onNone: () => 0, onSome: (m) => removed.reduce((total, id) => total + (m.rows.get(id) ?? 0), 0) })
    const indexKept = Option.match(after, { onNone: () => 0, onSome: (m) => kept.reduce((total, id) => total + (m.rows.get(id) ?? 0), 0) })

    const late = afterShutdown(yield* server.logs)
    return outcomeOf(
      [
        [late === 0, `no server run logged a pass line after its "shutdown started" (the most in one run: ${late})`],
        [question.pipe(Option.exists((text) => text.includes("q1"))), `the asked root holds an open question (${Option.getOrElse(question, () => "none").slice(0, 120)})`],
        [quiet.held, "switched off, nothing is removed and no pass logs for three pass periods"],
        [dry.includes("Would remove now: 4 trees, 6 sessions") && dry.includes("Kept though old: 1 trees") && dry.includes("off"), `the dry run counts 4 trees, 6 sessions, 1 kept, and says retention is off (${dry.slice(0, 300)})`],
        [beforeRestart >= 1 && beforeRestart < 4, `switched on, the first passes removed ${beforeRestart} of 4 trees before the restart`],
        [gone.held, "after the restart the next server removed the rest: every old session is gone"],
        [stayed.every(Boolean), `a root active yesterday and its 31-day-old child, the root with an open question and the new root stay (${stayed.join(", ")})`],
        [
          rows.length > 0 && sum(rows, 0) === 4 && sum(rows, 1) === 6 && sum(rows, 7) === 0 && allLines.every((line) => new RegExp(LINE.source).test(line) || line.startsWith("memory retention: skipped")),
          `every pass logged one summary line of counts: 4 trees, 6 sessions, 0 failed over ${rows.length} passes (${allLines.slice(0, 3).join(" | ")})`,
        ],
        [recalled.startsWith("ERR") && recalled.includes("removed by retention on"), `a read of a removed session says retention removed it (${recalled.slice(0, 200)})`],
        [
          quietGone.held && worker.startsWith("ses_") && liveWork.every(Boolean),
          `kept for ${SECONDS_KEPT} s, a quiet root went while the root of a working agy subagent, that subagent and a root holding a monitor stayed (${liveWork.join(", ")}; ${Option.getOrElse(monitor, () => "no monitor").slice(0, 80)})`,
        ],
        [indexBefore > 0 && indexLeft === 0 && indexKept > 0, `the removed sessions' search index rows went with them (${indexBefore} before, ${indexLeft} after; kept sessions hold ${indexKept})`],
      ],
      [report("store before", before), report("store after", after)],
    )
  }),
}
