// the agy width on a scratch server whose POOL tracks agy logins.
// The pool reads its agy logins under $XDG_STATE_HOME/opencode-agy (acp-agent/filesystem/logins.ts defaultParent) by
// running `agy usage --json` on PATH in each login's home; here that folder is the agent's own logins folder (a link)
// and `agy` on the scratch PATH is the fake agy, whose usage answer is the recorded sample with its reset times moved
// into the future (Gemini 5h 8% used, weekly 3% used: a cold login, read and under its line, a start's worth unknown).
// Asserts:
// - E1 the pool status says the cold login "admits up to 16", never "held";
// - E2 one cold login: sixteen HANG starts run (not Held), the seventeenth is Held (never failed); after one is stopped from
//      their parent the seventeenth runs and its handle reads Running (its hold marked over), and an eighteenth start is held,
//      told the true count (16 running);
// - E3 two cold logins: thirty-two run, the thirty-third is Held;
// - E4 no agy login tracked by the pool: status says "not tracked" in words and a start runs unpaced;
// - L  with a seventeenth agy start held on the width and a Go start held by the pool (5h rate-limited), SIGTERM ends the
//      server within its 10 s shutdown deadline (measured to its exit, 12 s bound);
// - C  after completed agy turns and a Go turn, the host's spends.db (under the scratch state dir) holds agy spends with
//      ids agy-turn:<sessionID>:<at> and a go spend; the pool status carries a worth line.
import { Database } from "bun:sqlite"
import { Clock, DateTime, Duration, Effect, FileSystem, Option, Schema } from "effect"
import { SYNTHETIC_KEY } from "../../tests/fake-go.ts"
import { USAGE_SAMPLE } from "../../mods/acp-agent/memory/usage-sample.ts"
import { cell, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, GO_FLASH } from "../runner/server.ts"
import { PROVIDER } from "../../mods/pool/antigravity/data.ts"

/** The base sixteen: the cold login's count while a start's worth is unknown, read from the provider's data. */
const BASE = PROVIDER.admission.unrated!

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** How long the Go key's 5h window reads rate-limited from the start: past P1's end, so the pool's stored hold of it has ended before P3's Go turn. */
const GO_LIMITED_MS = 4 * 60_000
const meter = (percent: number, resetsAt: number) => ({ status: "ok" as const, percent, resetsAt })

/** The sample with every reset time moved into the future (5h in 3 h, weekly in 5 d). */
const isoAt = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at)).replace(/\.\d+Z$/, "Z")
const usageAt = (now: number) => USAGE_SAMPLE
  .replaceAll("2026-12-01T22:44:39Z", isoAt(now + 3 * HOUR))
  .replaceAll("2026-12-08T17:44:39Z", isoAt(now + 5 * DAY))
  .replaceAll("2026-12-02T01:22:25Z", isoAt(now + 2 * DAY))

/** What a scenario judges: each check and its words. */
type Verdicts = ReadonlyArray<readonly [boolean, string]>

/** One kept spend, as the host's spends.db holds it. */
const SpendRow = Schema.Struct({ id: Schema.String, provider: Schema.String, family: Schema.String, input: Schema.Finite, cache_write: Schema.Finite, cache_read: Schema.Finite, output: Schema.Finite })
type SpendRow = typeof SpendRow.Type
const decodeSpends = Schema.decodeUnknownEffect(Schema.Array(SpendRow))

/** The spends a spends.db file keeps, read only. */
const readSpends = (file: string) =>
  Effect.acquireUseRelease(
    Effect.try(() => new Database(file, { readonly: true })),
    (db) => Effect.flatMap(Effect.try(() => db.query("select id, provider, family, input, cache_write, cache_read, output from spends").all()), decodeSpends),
    (db) => Effect.sync(() => db.close()),
  )

const starts = (n: number, tag: string, lane: string) => `(async () => { const out = []; for (let i = 1; i <= ${n}; i += 1) { const h = await tools.subagent({ agent: "agy", description: "${tag} w" + i + " (lane: ${lane})", prompt: "HANG ${tag} " + i }); out.push([h.sessionID, h.observation?.phase?._tag ?? "none", (h.observation?.phase?.reason ?? "").replaceAll(" ", "_").slice(0, 160)].join(" ")) } return out.join(" ||| ") })()`
const phaseOf = (id: string) => `tools.subagent.handle(${quote(id)}).then((h) => h.refresh()).then((h) => [h.state, h.observation?.phase?._tag ?? "none"].join(" "))`
const stopAll = (ids: ReadonlyArray<string>) => `Promise.all(${quote([...ids])}.map((id) => tools.subagent.handle(id).then((h) => h.stop()).then(() => "ok", (e) => "ERR " + e.message))).then((all) => all.join(","))`
const rowsOf = (said: string) => said.split(" ||| ").map((row) => row.split(" "))

export const agyWidth: Scenario = {
  name: "agy-width",
  covers: ["mods/acp-agent/", "mods/pool/antigravity/", "cmd/pool/antigravity/"],
  always: false,
  server: true,
  limitMinutes: 15,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const fs = yield* FileSystem.FileSystem
    const root = server.home.replace(/\/home$/, "")
    const logins = root + "/agy-logins"
    const parent = server.home + "/.local/state/opencode-agy"
    const bun = process.execPath
    const now0 = yield* Clock.currentTimeMillis
    const notes: Array<string> = []
    // The fake agy on the scratch PATH: its usage answer moved to the future; anything else is the fake agy itself.
    const wire = Effect.gen(function* () {
      yield* fs.makeDirectory(root + "/bin", { recursive: true })
      yield* fs.writeFileString(root + "/usage.json", usageAt(now0) + "\n")
      yield* fs.writeFileString(root + "/bin/agy", `#!/bin/sh\nif [ "$1" = usage ]; then if [ -e "$HOME/.gemini/antigravity-cli/fake-agy-signed-in" ]; then cat '${root}/usage.json'; exit 0; fi; echo "Error: Please sign in to view account usage." >&2; exit 1; fi\nexec '${bun}' '${server.tree}/opencode/scenarios/fake-agy.ts' "$@"\n`)
      yield* fs.chmod(root + "/bin/agy", 0o755)
      yield* fs.makeDirectory(server.home + "/.local/state", { recursive: true })
      yield* fs.remove(parent, { recursive: true, force: true })
      yield* fs.symlink(logins, parent)
    }).pipe(Effect.orDie)
    const addLogin = (label: string) => Effect.gen(function* () {
      yield* fs.makeDirectory(`${logins}/${label}/.gemini/antigravity-cli`, { recursive: true })
      yield* fs.writeFileString(`${logins}/${label}/.gemini/antigravity-cli/fake-agy-signed-in`, "")
    }).pipe(Effect.orDie)
    // Each read is its own cell with its own mark: a repeated mark would read the first answer again.
    let reads = 0
    const status = (id: string, mark: string) => Effect.suspend(() => { const each = `${mark}_${++reads}`; return Effect.map(cell(server, id, printed(each, 'tools.pool_push({ action: "status" })'), each, 60_000), (said) => plain(Option.getOrElse(said, () => ""))) })
    const agyRows = (text: string) => text.split("\n").filter((line) => /agy|antigravity|gemini/i.test(line)).join(" / ").slice(0, 900)

    // ===== P1: one cold login, a Go key whose 5h window is rate-limited
    const phaseOne = Effect.gen(function* () {
      yield* server.restart({ ...DEFAULT_KNOBS, goUsage: server.go.url }, wire)
      yield* server.go.set({ rolling: { status: "rate-limited", percent: 100, resetsAt: now0 + GO_LIMITED_MS }, weekly: meter(10, now0 + 3 * DAY), monthly: meter(5, now0 + 20 * DAY) })
      yield* server.post("/api/credential", { integrationID: "opencode-go", activate: true, value: { type: "key", key: SYNTHETIC_KEY } }).pipe(Effect.ignore)
      const a = yield* session(server)
      // Status read until the login's row shows (its first read made).
      const s1 = yield* until(status(a, "ST1"), (text) => /width [1-9]/.test(agyRows(text)), 90_000)
      notes.push("note: P1 status agy rows: " + agyRows(s1.value))
      // the read login's row: "width 16 … main 16: 5h:gemini …" (or "admits up to 16" while a Worth hold still admits), never "held"
      const row1 = (/antigravity · width[^/]*/.exec(agyRows(s1.value)) ?? [""])[0]
      const e1 = s1.held && new RegExp(`width ${BASE}`).test(row1) && new RegExp(`main ${BASE}`).test(row1) && !/held/.test(row1)
      const p1 = Option.getOrElse(yield* cell(server, a, printed("P1", starts(BASE + 1, "p1", "/nonexistent/loop-probe-x/p1")), "P1", 180_000), () => "")
      const r1 = rowsOf(p1)
      notes.push("note: P1 starts: " + p1.slice(0, 900))
      const firstMany = r1.slice(0, BASE), past = r1[BASE] ?? []
      const e2a = r1.length === BASE + 1 && firstMany.every((row) => row[0]?.startsWith("ses_") && row[1] !== "Held") && past[0]?.startsWith("ses_") === true && past[1] === "Held"
      // Go start held by the pool (5h window rate-limited) while the seventeenth waits on the width.
      const b = yield* session(server)
      const go = Option.getOrElse(yield* cell(server, b, printed("GO1", `tools.subagent({ agent: "worker", model: "opencode-go/${GO_FLASH}", description: "go held (lane: /nonexistent/loop-probe-x/go)", prompt: "verify: say GO_HELD_RAN" }).then((h) => [h.sessionID, h.observation?.phase?._tag ?? "none"].join(" "))`), "GO1", 120_000), () => "")
      notes.push("note: Go start while rate-limited: " + go.slice(0, 300))
      // One of the sixteen is stopped: the seventeenth starts.
      const stopped = yield* cell(server, a, printed("STOP1", stopAll([firstMany[0]?.[0] ?? ""])), "STOP1", 60_000)
      let ph = 0
      const pastRuns = yield* until(Effect.suspend(() => Effect.map(cell(server, a, printed("PH5" + (++ph), phaseOf(past[0] ?? "")), "PH5" + ph, 60_000), (said) => Option.getOrElse(said, () => ""))), (said) => /Running/.test(said) && !/ERR|Held/.test(said), 90_000)
      notes.push("note: seventeenth after a stop: " + pastRuns.value + " (stop: " + Option.getOrElse(stopped, () => "") + ")")
      // An eighteenth start now waits on the width again; then SIGTERM with it and the Go start held.
      const p1b = Option.getOrElse(yield* cell(server, a, printed("P1B", starts(1, "p1b", "/nonexistent/loop-probe-x/p1b")), "P1B", 120_000), () => "")
      const nextHeld = rowsOf(p1b)[0]?.[1] === "Held" && new RegExp(`${BASE}_running`).test(p1b)
      notes.push("note: eighteenth start: " + p1b.slice(0, 300))
      const goPhase = Option.getOrElse(yield* cell(server, b, printed("GOPH", phaseOf(go.split(" ")[0] ?? "")), "GOPH", 60_000), () => "")
      notes.push("note: Go start phase at SIGTERM: " + goPhase)
      const pid = yield* server.pid
      const from = yield* Clock.currentTimeMillis
      yield* server.kill("TERM").pipe(Effect.timeoutOption(Duration.seconds(30)))
      const tookMs = (yield* Clock.currentTimeMillis) - from
      notes.push(`note: SIGTERM to pid ${pid}: exited after ${tookMs} ms`)
      const termLines = (yield* server.logs).split("\n").filter((line) => /shutdown|deadline|Still pending/i.test(line)).slice(-8)
      notes.push("note: shutdown lines: " + termLines.join(" | ").slice(0, 900))
      const verdicts: Verdicts = [
        [e1, "E1 the cold login's status says it admits up to 16, not held"],
        [e2a, "E2 one cold login: sixteen starts run, the seventeenth is Held (not failed)"],
        [pastRuns.held, "E2 the seventeenth starts once one of the sixteen is stopped, and its handle reads Running"],
        [nextHeld, "E2 a further start waits on the width again (Held), told the true count: 16 running"],
        [/Latched|Held|Queued|Waiting/i.test(go) || /Latched|Held/i.test(goPhase), "L a Go start is held by the pool when SIGTERM comes"],
        [tookMs <= 12_000, `L SIGTERM: the server exits within its 10 s deadline (${tookMs} ms)`],
      ]
      return verdicts
    })

    // ===== P2: two cold logins admit thirty-two
    const phaseTwo = Effect.gen(function* () {
      yield* server.restart({ ...DEFAULT_KNOBS }, wire)
      yield* addLogin("second")
      const c = yield* session(server)
      const s2 = yield* until(status(c, "ST2"), (text) => new RegExp(`width ${BASE * 2}`).test(agyRows(text)) && new RegExp(`main ${BASE}`).test(agyRows(text)) && new RegExp(`second ${BASE}`).test(agyRows(text)), 90_000)
      notes.push("note: P2 status agy rows: " + agyRows(s2.value))
      const p2 = Option.getOrElse(yield* cell(server, c, printed("P2", starts(BASE * 2 + 1, "p2", "/nonexistent/loop-probe-x/p2")), "P2", 300_000), () => "")
      const r2 = rowsOf(p2)
      notes.push("note: P2 starts: " + p2.slice(0, 1200))
      const e3 = r2.length === BASE * 2 + 1 && r2.slice(0, BASE * 2).every((row) => row[0]?.startsWith("ses_") && row[1] !== "Held") && r2[BASE * 2]?.[1] === "Held"
      const d = yield* session(server)
      yield* cell(server, c, printed("STOP2", stopAll(r2.map((row) => row[0] ?? ""))), "STOP2", 90_000)
      // Completed agy turns: their spends are kept as agy-turn:<sessionID>:<at>.
      const done = Option.getOrElse(yield* cell(server, d, printed("DONE", `Promise.all([1,2].map((i) => tools.subagent({ agent: "agy", description: "done " + i + " (lane: /nonexistent/loop-probe-x/done)", prompt: "say hi" }).then((h) => h.sessionID)))`), "DONE", 120_000), () => "")
      notes.push("note: completed agy starts: " + done)
      let st3 = 0
      const counted = yield* until(Effect.suspend(() => status(d, "ST3" + (++st3))), (text) => /agy \(Free\)\s+[1-9]\d* turns/.test(text), 90_000)
      const s3 = counted.value
      // one more start: the gate's width read pulls the counted turns into the SpendStore
      yield* cell(server, d, printed("PULL", `tools.subagent({ agent: "agy", description: "pull (lane: /nonexistent/loop-probe-x/pull)", prompt: "say hi" }).then((h) => h.sessionID)`), "PULL", 90_000)
      notes.push("note: status after completed turns (agy rows): " + agyRows(s3))
      const verdicts: Verdicts = [[s2.held && e3, "E3 two cold logins: status admits up to 16 each, thirty-two run, the thirty-third is Held"]]
      return verdicts
    })

    // ===== P3: a Go turn on an open window (Go spend), then no agy login tracked by the pool
    const phaseThree = Effect.gen(function* () {
      yield* server.restart({ ...DEFAULT_KNOBS, goUsage: server.go.url }, wire)
      const now3 = yield* Clock.currentTimeMillis
      yield* server.go.set({ rolling: meter(5, now3 + 4 * HOUR), weekly: meter(10, now3 + 3 * DAY), monthly: meter(5, now3 + 20 * DAY) })
      const e = yield* session(server)
      // The pool keeps P1's hold of the Go window until its own end (GO_LIMITED_MS): the start latches until then and runs.
      const goRun = Option.getOrElse(yield* cell(server, e, printed("GO2", `tools.subagent({ agent: "worker", model: "opencode-go/${GO_FLASH}", description: "go open (lane: /nonexistent/loop-probe-x/go2)", prompt: "verify: say GO_OPEN_RAN" }).then((h) => [h.sessionID, h.observation?.phase?._tag ?? "none"].join(" "))`), "GO2", 150_000), () => "")
      notes.push("note: Go start on an open window: " + goRun)
      const goTurned = yield* until(Effect.map(server.go.turns, (turns) => turns.length), (n) => n > 0, GO_LIMITED_MS + 180_000)
      // spends.db under the scratch state dir, read until the Go turn's spend is kept
      const stateDir = server.home + "/.local/state"
      const spends = Effect.gen(function* () {
        const found = (yield* fs.readDirectory(stateDir, { recursive: true }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))).filter((p) => p.endsWith("spends.db"))
        const rows = yield* Effect.forEach(found, (p) => readSpends(stateDir + "/" + p).pipe(Effect.tapError((err) => Effect.sync(() => notes.push("note: spends read failed: " + String(err)))), Effect.orElseSucceed((): ReadonlyArray<SpendRow> => [])))
        return { found, rows: rows.flat() }
      })
      const kept = yield* until(spends, ({ rows }) => rows.some((r) => r.provider === "go"), 30_000)
      const { found, rows } = kept.value
      notes.push("note: spends.db files: " + found.join(", ") + "; rows: " + rows.map((r) => [r.id.replace(/ses_[A-Za-z0-9]+/, "ses_*"), r.provider, r.family, r.input, r.cache_write, r.cache_read, r.output].join(" ")).join("; ").slice(0, 1500))
      const agyTurn = rows.filter((r) => /^agy-turn:ses_[A-Za-z0-9]+:\d+$/.test(r.id) && r.provider === "antigravity")
      const goSpend = rows.filter((r) => r.provider === "go")
      const limits = server.postAt(server.project, "/api/rpc/dotfiles-opencode.pool/limits", { input: {} }).pipe(Effect.orElseSucceed(() => ""))
      const s4 = yield* until(limits, (text) => /"worth":"/.test(text) && !/no spend kept yet/.test(text), 30_000)
      const worthLine = (s4.value.match(/"worth":"[^"]*"/g) ?? []).slice(0, 3)
      notes.push("note: status lines naming worth: " + worthLine.join(" / ").slice(0, 900))
      // No agy login tracked by the pool.
      yield* server.restart({ ...DEFAULT_KNOBS }, fs.remove(parent, { recursive: true, force: true }).pipe(Effect.ignore))
      const f = yield* session(server)
      const s5 = yield* until(status(f, "ST5"), (text) => /antigravity · not tracked/.test(text), 30_000)
      notes.push("note: no pool login status: " + agyRows(s5.value))
      const un = Option.getOrElse(yield* cell(server, f, printed("UN", `tools.subagent({ agent: "agy", description: "untracked (lane: /nonexistent/loop-probe-x/un)", prompt: "say hi" }).then((h) => [h.sessionID, h.observation?.phase?._tag ?? "none", h.note ?? ""].join(" | "))`), "UN", 90_000), () => "")
      notes.push("note: untracked start: " + un.slice(0, 400))
      const proxied = yield* server.proxied
      yield* server.restart(DEFAULT_KNOBS)
      const verdicts: Verdicts = [
        [agyTurn.length > 0, `C agy turns kept in spends.db as agy-turn:<sessionID>:<at> (${agyTurn.length})`],
        [goSpend.length > 0 && goTurned.held, `C a Go turn kept in spends.db (${goSpend.length})`],
        [worthLine.length > 0 && !/no spend kept yet/.test(worthLine.join("")), "C the limits answer's worth line names kept spends"],
        [s5.held && /not tracked/.test(s5.value), "E4 no agy login tracked: status says not tracked in words"],
        [/^ses_\S+ /.test(un) && !/Held/.test(un), "E4 an agy start runs unpaced there"],
        [proxied.length === 0, `no request reached the refusing proxy (${proxied.length})`],
      ]
      return verdicts
    })
    const p1 = yield* phaseOne
    const p2 = yield* phaseTwo
    const p3 = yield* phaseThree
    return outcomeOf([...p1, ...p2, ...p3], notes)
  }),
}
