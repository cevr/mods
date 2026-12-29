// @reads cmd/*
// accept: deep (360.4 s alone on a quiet host: 1-minute load 6.5–10.9 on 12 cores; twelve runs of a fork service from source, each ended under a cell that runs on, most started again)
// What a cell set after its turn's end is there in the next cell with its latest value, or its lost letter names it as
// not saved, in a field and in its words; a value the letter does not name is never gone. One row per ending. Where the
// ending gives time (a restart, SIGTERM, a plugins reload) nothing is lost. The fork runs from source on a scripted
// model (cell-world.ts).
import { describe } from "bun:test"
import { Effect, FileSystem, Match, Option, Schema } from "effect"
import { expect, it } from "effect-bun-test"
import { HttpClient } from "effect/http"
import { Base64 } from "effect/encoding"
import { kernel, pidOf, readable, say, toJson, until, world } from "./cell-world.ts"
import { hangGuard } from "./hang-guard.ts"
import { Platform, run } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"

const WAIT_MS = 2_000
const NEXT = "Read them."
const BUSY = "BUSY."
/** What each name holds once line 7 ran. `rows` and `total` were set in the turn too, and changed after it by a function. */
const LATEST = { early: "e1", rows: [1, 2], total: 7, late: "l3", again: "a4" }
type Name = keyof typeof LATEST
const NAMES = ["early", "rows", "total", "late", "again"] as const satisfies ReadonlyArray<Name>
/** Waits, with no time of its own, until the test writes to its pipe; its mark says that the cell stands in line 7. */
const HELD = "mkfifo gate && echo at >> at-7 && cat gate"
const CELL = [
  "const early = 'e' + 1, rows = [1]; let total = 0, again = 'a0'",
  "const add = (n) => { rows.push(n); total += 7 }",
  'await tools.shell({ command: "sleep 4", description: "Past the turn" })',
  "const late = 'l' + 3",
  "add(2)",
  "again = 'a' + 4",
  `await tools.shell({ command: "${HELD}", description: "Held" })`,
  "console.log('after')",
].join("\n")
/** Each name as the next cell finds it: its JSON, or `gone`. */
const READ = `console.log("FOUND " + JSON.stringify({ ${NAMES.map((name) => `${name}: typeof ${name} === "undefined" ? "gone" : ${name}`).join(", ")} }) + " DNUOF")`
const Found = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))

const answer = (body: string) => {
  if (body.includes("You name conversations")) return say("Title")
  if (body.includes(BUSY)) return kernel("call_busy", 'await tools.shell({ command: "sleep 6", description: "Busy" })')
  if (!body.includes("call_cell")) return kernel("call_cell", CELL)
  if (body.includes(NEXT) && !body.includes("call_read")) return kernel("call_read", READ)
  return say("Noted.")
}

/** The names each lost handle of a letter carries as not saved. */
const Letters = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      metadata: Schema.optional(Schema.Struct({ source: Schema.optional(Schema.Json), handles: Schema.optional(Schema.Array(Schema.Struct({ disposition: Schema.String, unsaved: Schema.optional(Schema.Array(Schema.String)) }))) })),
    }),
  ),
})

const LOADING = "reload, a turn running, its shell ends as the new plugins load"
type Ending = "restart" | "SIGTERM" | "SIGKILL" | "worker SIGKILL" | "reload" | "reload, a turn running" | typeof LOADING
/** Each ending, whether it gives the kernel time to save, and what is owed after it. */
const SAVED = "each value is there, none lost"
const NAMED = "each value is there, or its letter names it as not saved"
const ENDINGS: ReadonlyArray<readonly [ending: Ending, saves: boolean, owed: string]> = [
  ["restart", true, SAVED],
  ["SIGTERM", true, SAVED],
  ["SIGKILL", false, NAMED],
  ["worker SIGKILL", false, NAMED],
  ["reload", true, SAVED],
  ["reload, a turn running", true, SAVED],
  [LOADING, true, SAVED],
]

describe.skipIf(!forkRuns)("what a cell set after its turn, when it is lost", () => {
  const kept = keptScratch(forkRuns, "cell-names-lost-")
  for (const engine of ["bun", "psychoscript"] as const)
    for (const [ending, saves, owed] of ENDINGS)
      it.scopedLive.layer(Platform)(
        `law (${engine}, ${ending}): ${owed}`,
        () =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem
            const { work, opencode, client, service, taken, ended } = yield* world(kept.dir(`${engine}-${ending.replace(/\W+/g, "-")}`), { answer, kernel: { engine, waitMs: WAIT_MS } })
            const session = yield* Effect.promise(() => client.session.create({ location: { directory: work }, title: "Names lost" }))
            yield* Effect.promise(() => client.session.prompt({ sessionID: session.id, text: "run the cell" }))
            yield* until(Effect.orDie(fs.exists(`${work}/at-7`)), Boolean, "the cell never reached line 7", 60_000)
            const busy = Effect.gen(function* () {
              const other = yield* Effect.promise(() => client.session.create({ location: { directory: work }, title: "Busy" }))
              yield* Effect.promise(() => client.session.prompt({ sessionID: other.id, text: BUSY }))
              yield* until(Effect.sync(() => taken.some(({ body }) => body.includes(BUSY) && !body.includes("You name conversations"))), Boolean, "the other turn never began", 30_000)
            })
            const reload = Effect.promise(() => client.location.reload())
            const signal = (name: "SIGTERM" | "SIGKILL") =>
              Effect.gen(function* () {
                const pid = yield* pidOf(service)
                process.kill(pid, name)
                yield* until(Effect.map(run(["/bin/ps", "-p", String(pid), "-o", "pid="], work, {}), (ran) => ran.out.trim()), (left) => left === "", "the server never went", 30_000)
                expect(yield* opencode("service", "start")).toMatchObject({ code: 0 })
              })
            const killWorker = Effect.gen(function* () {
              const server = yield* pidOf(service)
              const { out } = yield* run(["/bin/ps", "-axww", "-o", "pid=,ppid=,command="], work, {})
              const workers = out.split("\n").map((line) => line.trim().split(/\s+/)).filter(([, parent, ...command]) => Number(parent) === server && command.join(" ").includes("kernel/worker"))
              expect(workers).toHaveLength(1)
              for (const [pid] of workers) process.kill(Number(pid), "SIGKILL")
            })
            yield* Match.value(ending).pipe(
              Match.when("restart", () => Effect.map(opencode("service", "restart"), (ran) => void expect(ran).toMatchObject({ code: 0 }))),
              Match.when("SIGTERM", () => signal("SIGTERM")),
              Match.when("SIGKILL", () => signal("SIGKILL")),
              Match.when("worker SIGKILL", () => killWorker),
              Match.when("reload", () => reload),
              Match.when("reload, a turn running", () => Effect.andThen(busy, reload).pipe(Effect.andThen(ended(session.id)))),
              Match.when(LOADING, () => Effect.andThen(busy, reload)),
              Match.exhaustive,
            )
            const told = Effect.sync(() => readable(taken.map(({ body }) => body).filter((body) => body.includes("call_cell") && !body.includes("You name conversations")).at(-1) ?? ""))
            // Ended as the plugins load, the shell may answer the old ones' cell first: stopped there, it tells its own end.
            const { ends, dispositions } = Option.match(Option.liftPredicate(ending, (each) => each === LOADING), {
              onNone: () => ({ ends: ["lost at "], dispositions: ["lost"] }),
              onSome: () => ({ ends: ["lost at ", "could not be stored"], dispositions: ["lost", "failed"] }),
            })
            yield* run(["/bin/sh", "-c", "echo go 1<>gate"], work, {})
            // The letter waits for the shell its cell awaited, then for the session's next turn.
            yield* until(Effect.map(run(["/bin/ps", "-axww", "-o", "command="], work, { LC_ALL: "C" }), (ran) => ran.out), (all) => !all.includes(HELD), "the awaited shell never ended", 60_000)
            yield* Effect.promise(() => client.session.prompt({ sessionID: session.id, text: NEXT }))
            yield* until(told, (text) => ends.some((words) => text.includes(words)), "the session was not told its cell is lost", 60_000)
            yield* until(told, (text) => /FOUND \{.*?\} DNUOF/.test(text), "the next cell never answered", 60_000)
            const found = yield* Schema.decodeUnknownEffect(Found)((yield* told).match(/FOUND (\{.*?\}) DNUOF/)?.[1] ?? "")
            const { data } = yield* HttpClient.get(new URL(`/api/session/${session.id}/context`, service.url), { headers: { authorization: `Basic ${Base64.encode(`opencode:${service.password}`)}` } }).pipe(
              Effect.flatMap((response) => response.json),
              Effect.flatMap(Schema.decodeUnknownEffect(Letters)),
            )
            const lost = data.flatMap(({ metadata }) => metadata?.handles ?? []).filter((each) => dispositions.includes(each.disposition))
            expect(lost).toHaveLength(1)
            const unsaved = lost.flatMap((each) => each.unsaved ?? [])
            const stale = NAMES.filter((name) => toJson(found[name]) !== toJson(LATEST[name]))
            // Nothing is gone that the letter does not name, and what was saved in the turn alone is not named.
            expect({ unnamed: stale.filter((name) => !unsaved.includes(name)), early: unsaved.includes("early") }, toJson({ found, unsaved })).toEqual({ unnamed: [], early: false })
            if (saves) expect(stale).toEqual([])
            if (!ending.startsWith("reload, a turn running") && saves) expect(unsaved).toEqual([])
            const letter = (yield* told).split(/lost at |could not be stored/)[1]?.slice(0, 1_200) ?? ""
            for (const name of unsaved) expect(letter).toMatch(new RegExp(`not saved when it stopped[^:]*:[^;]*\\b${name}\\b`))
          }).pipe(Effect.scoped, Effect.orDie),
        hangGuard("fork-session"),
      )
})
