// OpenCode Go as a paced pool on the compiled scratch server, against the fake Go beside the scripted model
// (Server.go: its usage endpoint, its Flash turns, a 429 asked of it): nothing reaches opencode.ai. The key is the
// test's own (SYNTHETIC_KEY) and must appear in no log line and no status text. Kept from the publish verifier's run.
// A limited window stays limited until the scenario opens it (fake-go.ts `limitedUntilSet`): nothing here has to be
// done before a window ends.
// go-meters: three windows and their resets in pool_push and orchestrate status, pool_push naming the pool with no push
//   active; no start and no status reads the usage within 60 s of the last answer, 30 Flash starts at once read it
//   together and all 30 turns reach the model.
// go-hold-reopen: 30 starts at a rate-limited rolling window are held (none an error, no model turn); at the reopening
//   each runs once, admitted at least 500 ms apart by the pool's own records.
// go-model-429: the Flash model answers 429 after a tool call; the turn is held and resumed, the child hands back.
// go-meter-unreadable: usage 500, junk and a hanging read behave the same: with no good reading a start is held (never
//   an error) and runs once the meter reads; a good reading under 10 minutes old lets a start go while the meter
//   fails; status says the meter cannot be read, why, the last good reading and the recheck.
// go-pace: weekly 60% early in its week holds by the even line; month ahead of its line holds though the week is not;
//   pool_push status says the pool has no resets and a push lifts only the weekly line.
// go-push: plan, start, status and end each say opencode-go has no resets; a push asking resets on opencode-go alone
//   is refused with that sentence, one naming another pool too is not.
// go-others-restart: an anthropic start runs while Go is limited; three SIGTERM stops inside the server's own 10 s
//   deadline, one with 5 Go starts held; after the restart each held start runs exactly once when the window reopens.
import { Array as Arr, Clock, Effect, Match, Option, Order, Schema } from "effect"
import { FRESH_MS } from "../../mods/pool/go/usage.ts"
import { MIN_GAP_MS } from "../../mods/pool/launch-queue.ts"
import { type FakeGoAccount, type FakeGoMode, type FakeGoWindow, limitedUntilSet, meter, SYNTHETIC_KEY } from "../../tests/fake-go.ts"
import { cell, context, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { termStop } from "../runner/kit.ts"
import { DEFAULT_KNOBS, GO_FLASH, type GoTurn, type Server } from "../runner/server.ts"
import { sqlite } from "../runner/store.ts"
import { reportsOf } from "./handback-once.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
type Check = readonly [boolean, string]
type Row = ReadonlyArray<string>

/** A row's column, empty when it has none. */
const col = (row: Row, index: number) => Option.getOrElse(Arr.get(row, index), () => "")
/** The first row, empty when none. */
const first = (rows: ReadonlyArray<Row>): Row => Option.getOrElse(Arr.head(rows), (): Row => [])
/** The first match of `pattern` in `text`; empty when none. */
const found = (pattern: RegExp, text: string) => Option.getOrElse(Option.map(Option.fromNullishOr(pattern.exec(text)), (match) => match[0]), () => "")
const sec = (ms: number) => `${(ms / 1000).toFixed(1)}s`

/** Waits until the clock reads `at`. */
const waitUntil = (at: number) =>
  Effect.flatMap(Clock.currentTimeMillis, (now) => until(Clock.currentTimeMillis, (time) => time >= at, Math.max(0, at - now) + 1_000))

/** The meters open: a little used, each resetting later. */
const open = (now: number): FakeGoAccount => ({ rolling: meter(10, now + 3 * HOUR), weekly: meter(10, now + 4 * DAY), monthly: meter(5, now + 20 * DAY) })

/** Restarts the server pacing opencode-go on the fake, which answers `account` as `mode` says, and signs the key in. */
const setup = (server: Server, account: FakeGoWindow, mode: FakeGoMode = "ok") =>
  Effect.gen(function* () {
    yield* server.go.set(account)
    yield* server.go.mode(mode)
    yield* server.restart({ ...DEFAULT_KNOBS, goUsage: server.go.url })
    return yield* server.post("/api/credential", { integrationID: "opencode-go", activate: true, value: { type: "key", key: SYNTHETIC_KEY } }).pipe(
      Effect.map(() => "ok"),
      Effect.catch((failure) => Effect.succeed(`ERR ${failure.reason}`)),
    )
  })

/** The server as the other scenarios have it: the fake answering again, Go not paced. */
const restore = (server: Server) => server.go.mode("ok").pipe(Effect.andThen(server.restart(DEFAULT_KNOBS)))

/** Starts one Flash subagent per tag at once; each: tag, child, phase, reason. */
const starts = (server: Server, parent: string, tags: ReadonlyArray<string>, mark: string, ms = 120_000) =>
  Effect.map(
    cell(server, parent, printed(mark, `Promise.all(${quote([...tags])}.map((t) => tools.subagent({ agent: "worker", model: "opencode-go/${GO_FLASH}", description: "go " + t + " (lane: ${server.project})", prompt: "verify: say " + t + "_RAN" }).then((h) => [t, h.sessionID, h.observation?.phase?._tag ?? "none", (h.observation?.phase?.reason ?? "").replace(/\\s+/g, "_")].join(" "), (e) => [t, "ERR", String(e?.message ?? e).replace(/\\s+/g, "_")].join(" ")))).then((all) => all.join(" ||| "))`), mark, ms),
    (said) => Option.getOrElse(said, () => "").split(" ||| ").filter((row) => row !== "").map((row): Row => row.split(" ")),
  )

/** The children's phases now: child, state, phase, reason. */
const phases = (server: Server, parent: string, ids: ReadonlyArray<string>, mark: string) =>
  Effect.map(
    cell(server, parent, printed(mark, `Promise.all(${quote([...ids])}.map((id) => tools.subagent.handle(id).then((h) => h.refresh()).then((h) => [id, h.state, h.observation?.phase?._tag ?? "none", (h.observation?.phase?.reason ?? "").replace(/\\s+/g, "_")].join(" "), (e) => id + " ERR " + String(e?.message ?? e)))).then((all) => all.join(" ||| "))`), mark),
    (said) => Option.getOrElse(said, () => ""),
  )

/** A tool's answer as text: pool_push or orchestrate, with `input`. */
const toolText = (server: Server, parent: string, mark: string, tool: "pool_push" | "orchestrate", input: Schema.Json) =>
  Effect.map(
    cell(server, parent, printed(mark, `tools.${tool}(${quote(input)}).then((r) => typeof r === "string" ? r : JSON.stringify(r))`), mark),
    (said) => Option.getOrElse(said, () => "(no answer)"),
  )
const statusText = (server: Server, parent: string, mark: string, tool: "pool_push" | "orchestrate") => toolText(server, parent, mark, tool, { action: "status" })

/** The gaps between times, in order. */
const gapsOf = (times: ReadonlyArray<number>) => times.slice(1).map((at, i) => at - Option.getOrElse(Arr.get(times, i), () => at))

/** Whether the pool reads the usage again from here on: while the window is limited, past an end it was told. */
const readAgain = (server: Server) =>
  Effect.gen(function* () {
    const sofar = (yield* server.go.reads).length
    return (yield* until(server.go.reads, (reads) => reads.length > sofar, 90_000)).held
  })

/** Opens the rolling window, barely used from now on; when. */
const reopen = (server: Server, later: Pick<FakeGoAccount, "weekly" | "monthly">) =>
  Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis
    yield* server.go.set({ rolling: meter(1, at + 5 * HOUR), ...later })
    return at
  })

const decodeStarts = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ at: Schema.Number })))
/** When the pool admitted each opencode-go start, oldest first, by the record it keeps of each (mods/pool/opencode/fleet.ts: one key a start in the plugin's storage). */
const admissions = (server: Server) =>
  Effect.map(
    sqlite("admissions", `${server.home}/.local/share/opencode/opencode.db`, true, (db) =>
      decodeStarts(db.query("SELECT json_extract(value, '$.at') AS at FROM kv WHERE key LIKE '%:fleet/start/%' AND json_extract(value, '$.providerID') = 'opencode-go'").all())),
    (starts) => Arr.sort(starts.map((start) => start.at), Order.Number),
  )

/** The tag a Flash turn was for (`GOTH_01`); empty when it names none. */
const tagOf = (turn: GoTurn) => found(/GOT[A-Z]*_[0-9]+/u, turn.body)
/** A turn that offers the tools and was answered: an agent's own turn, not a title or a summary. */
const answered = (turn: GoTurn) => turn.status === 200 && turn.body.includes('"tools":[{')
/** Each tag's answered tool-offering turns, oldest first. */
const firstTurns = (turns: ReadonlyArray<GoTurn>, tags: ReadonlyArray<string>) => tags.map((tag) => turns.filter((turn) => tagOf(turn) === tag && answered(turn)))
const allReported = (server: Server, parent: string, ids: ReadonlyArray<string>, ms: number) =>
  until(context(server, parent), (text) => ids.every((id) => reportsOf(text, id) > 0), ms)
const tagsOf = (prefix: string, n: number) => Arr.range(1, n).map((i) => `${prefix}_${String(i).padStart(2, "0")}`)
const noKey = (logs: string, texts: ReadonlyArray<string>): Check =>
  [!logs.includes(SYNTHETIC_KEY) && texts.every((text) => !text.includes(SYNTHETIC_KEY)), "the key is in no log line and no status text"]
/** A start held or latched: its phase, or, when the cell's bound cut the call, the tool's own answer. */
const held = (row: Row) => /Latched|Held|"status":"latched"/u.test(row.join(" "))
const isSession = (row: Row) => col(row, 1).startsWith("ses_")

export const goMeters: Scenario = {
  name: "go-meters", covers: ["mods/pool/", "cmd/pool/", "mods/orchestrate/pool-status.ts"], always: false, server: true, limitMinutes: 8,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const now = yield* Clock.currentTimeMillis
    const readsBefore = (yield* server.go.reads).length
    const unknownBefore = yield* server.go.unknown
    const signed = yield* setup(server, { rolling: meter(20, now + 3 * HOUR), weekly: meter(10, now + 4 * DAY), monthly: meter(5, now + 20 * DAY) })
    const parent = yield* session(server)
    const one = yield* starts(server, parent, ["GOTM_00"], "GM0")
    const oneRan = yield* allReported(server, parent, [col(first(one), 1)], 90_000)
    const readsOf = Effect.map(server.go.reads, (reads) => reads.slice(readsBefore))
    const readsAfterOne = (yield* readsOf).length
    const push1 = yield* statusText(server, parent, "GMP1", "pool_push")
    const orch1 = yield* statusText(server, parent, "GMO1", "orchestrate")
    const push2 = yield* statusText(server, parent, "GMP2", "pool_push")
    const orch2 = yield* statusText(server, parent, "GMO2", "orchestrate")
    const reads = yield* readsOf
    // Let the reading go stale, then 30 starts at once.
    yield* waitUntil(Option.getOrElse(Arr.last(reads), () => now) + 62_000)
    const tags = tagsOf("GOTM", 30)
    const burstAt = yield* Clock.currentTimeMillis
    const rows = yield* starts(server, parent, tags, "GM30")
    const ids = rows.map((row) => col(row, 1))
    const ran = yield* allReported(server, parent, ids, 150_000)
    // However long the steps took, the endpoint is read again only once the last answer is FRESH_MS old: a second start, a
    // status, or one of thirty starts at once that read it on its own would come sooner.
    const all = yield* readsOf
    const gaps = gapsOf(all)
    const apart = `reads apart by ${gaps.map(sec).join(", ")}`
    const burstReads = all.filter((at) => at >= burstAt).length
    const turns = firstTurns(yield* server.go.turns, tags)
    const unknown = (yield* server.go.unknown) - unknownBefore
    const logs = yield* server.logs
    yield* restore(server)
    const hasWindows = (text: string) => /opencode-go/iu.test(text) && /5h/u.test(text) && /7d/u.test(text) && /1mo/u.test(text)
    return outcomeOf([
      [signed === "ok", `the fake key signs in (${signed.slice(0, 160)})`],
      [oneRan.held, "one Flash start runs and hands back"],
      [readsAfterOne >= 1 && gaps.every((gap) => gap >= FRESH_MS), `no start and no status reads the usage within 60 s of the last answer (${readsAfterOne} after one start; ${apart})`],
      [hasWindows(push1) && /No push is active/u.test(push1), "pool_push status with no push active shows opencode-go with 5h, 7d and 1mo"],
      [hasWindows(orch1), "orchestrate status shows opencode-go with 5h, 7d and 1mo"],
      [/reset/iu.test(push1) && /reset/iu.test(orch1), "both name reset times"],
      [ids.length === 30 && ids.every((id) => id.startsWith("ses_")), `30 Flash starts at once answer with sessions (${rows.filter((row) => !isSession(row)).map((row) => row.join(" ")).join("; ").slice(0, 300)})`],
      [burstReads >= 1, `the 30 starts read the stale meter again, together (${burstReads} reads since; ${apart})`],
      [ran.held && turns.every((each) => each.length >= 1), `all 30 turns reach the fake model and hand back (${turns.filter((each) => each.length >= 1).length}/30 reached, all reported: ${ran.held})`],
      [unknown === 0, `no usage read without the key (${unknown})`],
      noKey(logs, [push1, orch1, push2, orch2]),
    ], [`note: pool_push status: ${plain(push1).slice(0, 2500)}`, `note: orchestrate status: ${plain(orch1).slice(0, 2500)}`])
  }),
}

export const goHoldReopen: Scenario = {
  name: "go-hold-reopen", covers: ["mods/pool/", "cmd/pool/", "mods/orchestrate/"], always: false, server: true, limitMinutes: 8,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const now = yield* Clock.currentTimeMillis
    const later = { weekly: meter(10, now + 4 * DAY), monthly: meter(5, now + 20 * DAY) }
    const signed = yield* setup(server, limitedUntilSet(later))
    const parent = yield* session(server)
    const tags = tagsOf("GOTH", 30)
    const rows = yield* starts(server, parent, tags, "GH30")
    const ids = rows.map((row) => col(row, 1))
    const during = yield* phases(server, parent, ids, "GHP")
    const heldOn = yield* readAgain(server)
    const contextEarly = plain(yield* context(server, parent))
    const early = (yield* server.go.turns).filter((turn) => tags.includes(tagOf(turn))).length
    const openedAt = yield* reopen(server, later)
    const ran = yield* allReported(server, parent, ids, 180_000)
    const turns = yield* server.go.turns
    const firsts = firstTurns(turns, tags)
    // When the pool admitted each start, as its own record of the start says: a turn's arrival is later by whatever the
    // host made it wait, so two arrivals can come closer together than their admissions were.
    const admitted = yield* admissions(server)
    const gaps = gapsOf(admitted)
    const logs = yield* server.logs
    const contextAfter = plain(yield* context(server, parent))
    const counts = ids.map((id) => reportsOf(contextAfter, id))
    yield* restore(server)
    const since = (at: Option.Option<number>) => Option.match(at, { onNone: () => "-", onSome: (time) => sec(time - openedAt) })
    return outcomeOf([
      [signed === "ok", `the fake key signs in (${signed.slice(0, 160)})`],
      [rows.length === 30 && rows.every((row) => isSession(row) && col(row, 2) !== "ERR"), `30 starts answer, none an error (${[...new Set(rows.map((row) => `${col(row, 2)} ${col(row, 3).slice(0, 80)}`))].join("; ")})`],
      [rows.every(held), `every start is held (phases: ${[...new Set(rows.map((row) => col(row, 2)))].join(",")})`],
      [!/\bfailed\b|\berror\b/iu.test(during.replace(/Latched|Held|_/gu, " ").replace(/usage-limit/gu, "")), `while held no child is failed (${during.slice(0, 300)})`],
      [heldOn && early === 0 && [...turns.map((turn) => turn.at), ...admitted].every((at) => at >= openedAt), `no start is admitted and no model request comes before the reopening, a told end passed and read again (${early} before it)`],
      [!/Error:|\berror\b.*GOTH/iu.test(contextEarly), "no error reaches the parent session while held"],
      [ran.held, "every held start runs after the reopening without anyone asking again and hands back"],
      [firsts.every((turns) => turns.length === 1), `each child is admitted exactly once (first turns per child: ${firsts.map((turns) => turns.length).join(",")})`],
      [counts.every((count) => count === 1), `each child hands back exactly once (${counts.join(",")})`],
      [gaps.length === 29 && gaps.every((gap) => gap >= MIN_GAP_MS), `the pool admits them at least ${MIN_GAP_MS} ms apart (gaps ms: ${gaps.join(",")}; first admission ${since(Arr.head(admitted))} after the reopening, last ${since(Arr.last(admitted))})`],
      noKey(logs, []),
    ], [`note: phases while held: ${during.slice(0, 800)}`])
  }),
}

export const goModel429: Scenario = {
  name: "go-model-429", covers: ["mods/pool/", "cmd/pool/"], always: false, server: true, limitMinutes: 6,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const signed = yield* setup(server, open(yield* Clock.currentTimeMillis))
    const parent = yield* session(server)
    const tag = "GOTQ_01"
    // The turn after the child's tool call is refused once, as Go refuses past a limit.
    yield* server.go.refuseOnce((body) => body.includes(tag) && body.includes('"role":"tool"') && body.includes('"tools":[{'))
    const code = 'console.log("Q" + "429_TOOL_OK")'
    const said = Option.getOrElse(yield* cell(server, parent, printed("GQ", `tools.subagent({ agent: "worker", model: "opencode-go/${GO_FLASH}", description: "go 429 (lane: ${server.project})", prompt: ${quote(`verify: call kernel ${quote({ code })}\nverify: say ${tag}_RAN`)} }).then((h) => h.sessionID + " " + (h.observation?.phase?._tag ?? "none"))`), "GQ"), () => "")
    const child = found(/ses_[A-Za-z0-9]+/u, said)
    const refusedOf = Effect.map(server.go.turns, (turns) => Arr.findFirst(turns, (turn) => turn.status === 429 && tagOf(turn) === tag))
    const hit = yield* until(refusedOf, Option.isSome, 90_000)
    const hitAt = Option.getOrElse(Option.map(hit.value, (turn) => turn.at), () => 0)
    const midPhase = yield* phases(server, parent, [child], "GQP")
    const ran = yield* allReported(server, parent, [child], 180_000)
    const after = (yield* server.go.turns).filter((turn) => tagOf(turn) === tag && turn.status === 200 && turn.at > hitAt)
    const childContext = plain(yield* context(server, child))
    const logs = yield* server.logs
    yield* restore(server)
    return outcomeOf([
      [signed === "ok", "the fake key signs in"],
      [child !== "", `the start answers with a session (${said.slice(0, 200)})`],
      [hit.held, "the model answered 429 after the child's tool call (mid-turn)"],
      [!/\bfailed\b/iu.test(midPhase.split(" ").slice(1, 3).join(" ")), `after the 429 the child is not failed (${midPhase.slice(0, 300)})`],
      [ran.held && childContext.includes(`${tag}_RAN`), `the turn resumes and the child hands back (${after.length} model turns after the 429)`],
      noKey(logs, []),
    ], [`note: phase after the 429: ${midPhase.slice(0, 400)}`])
  }),
}

/** What the status says for a meter that cannot be read, by how the fake answers. */
const CAUSES: ReadonlyArray<readonly [FakeGoMode, string]> = [
  ["500", "the usage endpoint answered 500"],
  ["junk", "the usage answer did not read"],
  ["hang", "no answer from the usage endpoint in 10 s"],
]

export const goMeterUnreadable: Scenario = {
  name: "go-meter-unreadable", covers: ["mods/pool/", "cmd/pool/", "mods/orchestrate/pool-status.ts"], always: false, server: true, limitMinutes: 14,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const results = yield* Effect.forEach(CAUSES, ([mode, cause]) => Effect.gen(function* () {
      const letter = mode.slice(0, 1).toUpperCase()
      // No good reading yet: the start is held, never an error, and runs once the meter reads.
      const signed = yield* setup(server, open(yield* Clock.currentTimeMillis), mode)
      const parent = yield* session(server)
      const heldTag = `GOTU${letter}_01`
      const row = first(yield* starts(server, parent, [heldTag], `GU${letter}`, 200_000))
      const id = found(/ses_[A-Za-z0-9]+/u, row.join(" "))
      const phase = yield* phases(server, parent, [id], `GUP${letter}`)
      const pushHeld = yield* statusText(server, parent, `GUS${letter}`, "pool_push")
      const orchHeld = yield* statusText(server, parent, `GUO${letter}`, "orchestrate")
      const early = (yield* server.go.turns).some((turn) => tagOf(turn) === heldTag)
      yield* server.go.mode("ok")
      const released = yield* allReported(server, parent, [id], 150_000)
      // A good reading under ten minutes old decides a start while the meter fails again.
      yield* server.go.mode(mode)
      yield* waitUntil(Option.getOrElse(Arr.last(yield* server.go.reads), () => 0) + 62_000)
      const standTag = `GOTV${letter}_01`
      const standRow = first(yield* starts(server, parent, [standTag], `GV${letter}`, 200_000))
      const standID = found(/ses_[A-Za-z0-9]+/u, standRow.join(" "))
      const stood = yield* allReported(server, parent, [standID], 150_000)
      const pushStand = yield* statusText(server, parent, `GVS${letter}`, "pool_push")
      const orchStand = yield* statusText(server, parent, `GVO${letter}`, "orchestrate")
      const logs = yield* server.logs
      yield* server.go.mode("ok")
      const unreadable = `meter cannot be read (${cause})`
      const checks: ReadonlyArray<Check> = [
        [signed === "ok" && id.startsWith("ses_") && !row.includes("ERR"), `usage ${mode}: the start answers a session, not an error (${row.join(" ").slice(0, 240)})`],
        [held(row) && !early && !/ failed /iu.test(` ${phase} `), `usage ${mode} with no good reading: the start is held, not failed, no model turn (${phase.slice(0, 240)})`],
        [[pushHeld, orchHeld].every((text) => text.includes(unreadable) && /no good reading yet, so starts are held; rechecks /u.test(text)), `usage ${mode}: pool_push and orchestrate status say "${unreadable}", no good reading yet and when it rechecks`],
        [released.held, `usage ${mode}: the held child runs and hands back once the meter reads`],
        [stood.held, `usage ${mode} with a good reading under 10 minutes old: a start runs on it and hands back`],
        [[pushStand, orchStand].every((text) => text.includes(unreadable) && /the last good reading, [0-9]+ (s|min) old, decides starts until it is 10 min old; rechecks /u.test(text)), `usage ${mode}: status says the meter cannot be read and the last good reading decides starts`],
        noKey(logs, [pushHeld, orchHeld, pushStand, orchStand]),
      ]
      const notes = [
        `note: usage ${mode}: held start ${row.join(" ").slice(0, 300)}`,
        `note: usage ${mode}: orchestrate status while held: ${plain(orchHeld).split("\n").filter((line) => line.includes("opencode-go")).join(" / ").slice(0, 800)}`,
        `note: usage ${mode}: pool_push status while the last reading stands: ${plain(pushStand).slice(0, 1200)}`,
      ]
      return { checks, notes }
    }))
    yield* restore(server)
    return outcomeOf(results.flatMap((result) => result.checks), results.flatMap((result) => result.notes))
  }),
}

export const goPace: Scenario = {
  name: "go-pace", covers: ["mods/pool/", "cmd/pool/"], always: false, server: true, limitMinutes: 10,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const now = yield* Clock.currentTimeMillis
    const cases = [
      { name: "week", tag: "GOTW_01", account: { rolling: meter(5, now + 4 * HOUR), weekly: meter(60, now + 6.5 * DAY), monthly: meter(10, now + 25 * DAY) } },
      { name: "month", tag: "GOTN_01", account: { rolling: meter(5, now + 4 * HOUR), weekly: meter(5, now + 1.5 * DAY), monthly: meter(60, now + 27 * DAY) } },
    ]
    const results = yield* Effect.forEach(cases, (each) => Effect.gen(function* () {
      const letter = each.name.slice(0, 1)
      yield* setup(server, each.account)
      const parent = yield* session(server)
      const row = first(yield* starts(server, parent, [each.tag], `GPS${letter}`))
      const id = col(row, 1)
      yield* waitUntil((yield* Clock.currentTimeMillis) + 15_000)
      const phase = yield* phases(server, parent, [id], `GPP${letter}`)
      const reached = (yield* server.go.turns).some((turn) => tagOf(turn) === each.tag)
      const push = yield* statusText(server, parent, `GPT${letter}`, "pool_push")
      // Lift the meters: the held start then runs (no child left behind).
      yield* server.go.set({ rolling: meter(5, now + 4 * HOUR), weekly: meter(5, now + 1.5 * DAY), monthly: meter(5, now + 27 * DAY) })
      const ran = yield* allReported(server, parent, [id], 200_000)
      const logs = yield* server.logs
      const checks: ReadonlyArray<Check> = [
        [held(row) && !reached, `${each.name} ahead of its line (rolling open): the start is held, no model turn (${row.join(" ").slice(0, 300)}; reached ${reached})`],
        [!/ failed /iu.test(` ${phase} `), `${each.name}: the held start is not failed (${phase.slice(0, 200)})`],
        ...Match.value(each.name).pipe(
          Match.when("week", (): ReadonlyArray<Check> => [[/no resets/iu.test(push) && /only its weekly/iu.test(push), "pool_push status says opencode-go has no resets and a push lifts only the weekly line"]]),
          Match.orElse((): ReadonlyArray<Check> => []),
        ),
        noKey(logs, [push]),
      ]
      return { checks, notes: [`note: ${each.name}: after lifting the meters the child ${Match.value(ran.held).pipe(Match.when(true, () => "ran and handed back"), Match.orElse(() => "did not hand back within 200 s"))}`, `note: ${each.name}: pool_push status: ${plain(push).slice(0, 1500)}`] }
    }))
    yield* restore(server)
    return outcomeOf(results.flatMap((result) => result.checks), results.flatMap((result) => result.notes))
  }),
}

export const goOthersRestart: Scenario = {
  name: "go-others-restart", covers: ["mods/pool/", "cmd/pool/"], always: false, server: true, limitMinutes: 10,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const now = yield* Clock.currentTimeMillis
    const later = { weekly: meter(10, now + 4 * DAY), monthly: meter(5, now + 20 * DAY) }
    // Limited until the scenario opens it below. Each end told is later than the last, as a real window's never moves
    // earlier: the pool keeps a refusal's end across restarts.
    const signed = yield* setup(server, limitedUntilSet(later))
    const knobs = yield* server.knobs
    const plainStops = yield* Effect.forEach([1, 2], () => Effect.flatMap(termStop(server), (stop) => Effect.as(server.restart(knobs), { ...stop, held: false })))
    // The hold is on record before the meter changes, every time.
    yield* until(server.logs, (text) => text.includes("held acct:"), 30_000)
    const parent = yield* session(server)
    const anthropic = Option.getOrElse(yield* cell(server, parent, printed("GOA", `tools.subagent({ agent: "worker", model: "anthropic/claude-opus-sim", description: "anthropic while go limited (lane: ${server.project})", prompt: "verify: say ANTH_GO_RAN" }).then((h) => h.sessionID + " " + (h.observation?.phase?._tag ?? "none"))`), "GOA"), () => "")
    const anthropicRan = yield* allReported(server, parent, [found(/ses_[A-Za-z0-9]+/u, anthropic)], 90_000)
    const tags = tagsOf("GOTR", 5)
    const rows = yield* starts(server, parent, tags, "GOR5")
    const ids = rows.map((row) => col(row, 1))
    const heldStop = { ...(yield* termStop(server)), held: true }
    yield* server.restart(knobs)
    // The server that came back read the meter for itself, and once more past the end it was told: the 5 are held on it.
    const heldOn = (yield* readAgain(server)) && (yield* readAgain(server))
    const afterRestart = yield* phases(server, parent, ids, "GORP")
    const earlyTurns = (yield* server.go.turns).filter((turn) => tags.includes(tagOf(turn))).length
    const openedAt = yield* reopen(server, later)
    const ran = yield* allReported(server, parent, ids, 240_000)
    const contextAfter = plain(yield* context(server, parent))
    const counts = ids.map((id) => reportsOf(contextAfter, id))
    const turns = (yield* server.go.turns).filter((turn) => tags.includes(tagOf(turn)))
    const firsts = firstTurns(turns, tags).map((each) => each.length)
    const logs = yield* server.logs
    yield* restore(server)
    const stops = [...plainStops, heldStop]
    return outcomeOf([
      [signed === "ok", "the fake key signs in"],
      [anthropicRan.held, `an anthropic start runs and hands back while Go is limited (${anthropic.slice(0, 160)})`],
      [rows.length === 5 && rows.every(held), `5 Go starts are held (${rows.map((row) => col(row, 2)).join(",")})`],
      [stops.every((stop) => stop.began && stop.inTime), `3 SIGTERM stops end inside the server's own 10 s deadline (${stops.map((stop) => `${sec(stop.ms)}${Match.value(stop.held).pipe(Match.when(true, () => " with 5 Go starts held"), Match.orElse(() => ""))}`).join(", ")})`],
      [heldOn && earlyTurns === 0 && turns.every((turn) => turn.at >= openedAt) && !/ failed /u.test(` ${afterRestart} `), `after the restart the 5 are still held, none failed, none ran early (${earlyTurns} turns; ${afterRestart.slice(0, 400)})`],
      [ran.held && counts.every((count) => count === 1), `after the reopening each of the 5 hands back exactly once (${counts.join(",")})`],
      [firsts.every((count) => count === 1), `each of the 5 was admitted exactly once (${firsts.join(",")})`],
      noKey(logs, []),
    ])
  }),
}

/** pool_push over opencode-go: a plan, a push started, its status, and its end say the pool has no resets; resets asked there alone are refused. */
export const goPush: Scenario = {
  name: "go-push", covers: ["mods/pool/", "cmd/pool/"], always: false, server: true, limitMinutes: 5,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const now = yield* Clock.currentTimeMillis
    yield* setup(server, { rolling: meter(5, now + 4 * HOUR), weekly: meter(60, now + 6.5 * DAY), monthly: meter(10, now + 25 * DAY) })
    const parent = yield* session(server)
    yield* starts(server, parent, ["GOTP_01"], "GPP0")
    const ask = (mark: string, input: Schema.Json) => toolText(server, parent, mark, "pool_push", input)
    const plan = yield* ask("GPPL", { action: "plan", units: 2 })
    const goOnly = yield* ask("GPRS", { action: "start", goal: "verify go resets", hours: 1, resets: 2, kinds: ["weekly"], accounts: ["opencode-go"] })
    const started = yield* ask("GPST", { action: "start", goal: "verify go push", hours: 1 })
    const status = yield* ask("GPSS", { action: "status" })
    const ended = yield* ask("GPEN", { action: "end" })
    const mixed = yield* ask("GPMX", { action: "start", goal: "verify mixed resets", hours: 1, resets: 1, accounts: ["opencode-go", "anthropic"] })
    const endedMixed = yield* ask("GPEM", { action: "end" })
    const says = (text: string) => /opencode-go/u.test(text) && /no resets/iu.test(text) && /only its weekly/iu.test(text)
    const logs = yield* server.logs
    yield* restore(server)
    return outcomeOf([
      [says(plan), "pool_push plan names opencode-go: no resets, a push lifts only its weekly line"],
      [says(goOnly) && /Nothing started/u.test(goOnly), "a push asking resets on opencode-go alone is refused with its no-resets sentence"],
      [says(started) || says(status), "a started push (its answer or status) says the same for opencode-go"],
      [says(status), "pool_push status during the push says it for opencode-go"],
      [!/Nothing started/u.test(mixed), "a push asking resets on opencode-go and another pool is not refused for opencode-go"],
      noKey(logs, [plan, goOnly, started, status, ended, mixed, endedMixed]),
    ], [`note: resets asked on opencode-go only: ${plain(goOnly).slice(0, 800)}`, `note: status: ${plain(status).slice(0, 1500)}`, `note: mixed: ${plain(mixed).slice(0, 800)}`, `note: end: ${plain(ended).slice(0, 300)} / ${plain(endedMixed).slice(0, 300)}`])
  }),
}

export const GO_VERIFY: ReadonlyArray<Scenario> = [goPush, goMeters, goHoldReopen, goModel429, goMeterUnreadable, goPace, goOthersRestart]
