// A child whose worker ends while the background shell it started is still running, and whose resumed step the pool
// admits 0 for: sixteen other agy workers hold the login's width when the shell's result arrives (the host's 02:38Z hold
// had "the agy logins admit 0 now"). The fork delivers the shell's result as a synthetic message that resumes the
// session. agy was not given that result yet, so the child's turn of it runs on agy with the result as its prompt (as a
// regular session is woken with it), never with the task it already finished; that start waits on the pool like any
// other, and the worker's answer to the result is the one report its parent gets. Checks:
// - the shell's result reaches the child (so the order happened), with sixteen other agy workers running (the pool admits 0);
// - while the pool admits 0 the child's turn of the result is held, and its parent has no report of it yet;
// - the sixteen stop, the child runs agy on the result, and its parent gets a report carrying agy's answer to it;
// - the child ran two ACP turns (the plugin logs two "worker … ended"), the parent has exactly one report once the
//   server settled, and the child is settled, not running.
import { Clock, DateTime, Effect, FileSystem, Option } from "effect"
import { USAGE_SAMPLE } from "../../mods/acp-agent/memory/usage-sample.ts"
import { cell, context, onceSettled, plain, printed, quote, session, until } from "../runner/drive.ts"
import { gate } from "../runner/kit.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS } from "../runner/server.ts"
import { PROVIDER } from "../../mods/pool/antigravity/data.ts"
import { reportsOf } from "./handback-once.ts"

/** The base sixteen: the cold login's count while a start's worth is unknown, read from the provider's data. */
const BASE = PROVIDER.admission.unrated!

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** The sample with every reset time moved into the future (5h in 3 h, weekly in 5 d), as agy-width.ts moves it. */
const isoAt = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at)).replace(/\.\d+Z$/, "Z")
const usageAt = (now: number) => USAGE_SAMPLE
  .replaceAll("2026-12-01T22:44:39Z", isoAt(now + 3 * HOUR))
  .replaceAll("2026-12-08T17:44:39Z", isoAt(now + 5 * DAY))
  .replaceAll("2026-12-02T01:22:25Z", isoAt(now + 2 * DAY))

/** The cell the fake agy runs: one background shell that runs until the scenario opens `url` (kit.ts `gate`), once the width is full. */
const shells = (url: string) => `(async () => { const h = await tools.shell({ command: "curl -s ${url}", background: true, description: "background one" }); return "BG " + h.id })()`

/** Sixteen agy workers that hang, filling the login's width of 16 before the shell's result resumes the child. */
const HOLDERS = `(async () => { const out = []; for (let i = 1; i <= ${BASE}; i += 1) { const h = await tools.subagent({ agent: "agy", description: "holder " + i + " (lane: /nonexistent/loop-probe-x/holder" + i + ")", prompt: "HANG holder " + i }); out.push([h.sessionID, h.observation?.phase?._tag ?? "none"].join(" ")) } return out.join(" ||| ") })()`
const PHASE = (child: string) => `tools.subagent.handle(${quote(child)}).then((h) => (h.observation?.phase?._tag ?? "none") + " " + (h.observation?.state ?? ""))`
const STOP = (ids: ReadonlyArray<string>) => `Promise.all(${quote([...ids])}.map((id) => tools.subagent.handle(id).then((h) => h.stop()).then(() => "ok", (e) => "ERR " + e.message))).then((all) => all.join(","))`

export const agyBackground: Scenario = {
  name: "agy-background",
  covers: ["mods/acp-agent/", "cmd/acp-agent/", "mods/kernel/", "cmd/kernel/", "mods/wake/", "cmd/wake/", "scenarios/fake-agy.ts"],
  always: false,
  server: true,
  limitMinutes: 6,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const fs = yield* FileSystem.FileSystem
    const root = server.home.replace(/\/home$/, "")
    const logins = root + "/agy-logins"
    const parentDir = server.home + "/.local/state/opencode-agy"
    const bun = process.execPath
    const now0 = yield* Clock.currentTimeMillis
    const page = yield* gate
    // The pool tracks one cold agy login (width 16, as agy-width.ts sets it up): the child's first turn is paced.
    const wire = Effect.gen(function* () {
      yield* fs.makeDirectory(root + "/bin", { recursive: true })
      yield* fs.writeFileString(root + "/usage.json", usageAt(now0) + "\n")
      yield* fs.writeFileString(root + "/bin/agy", `#!/bin/sh\nif [ "$1" = usage ]; then if [ -e "$HOME/.gemini/antigravity-cli/fake-agy-signed-in" ]; then cat '${root}/usage.json'; exit 0; fi; echo "Error: Please sign in to view account usage." >&2; exit 1; fi\nexec '${bun}' '${server.tree}/opencode/scenarios/fake-agy.ts' "$@"\n`)
      yield* fs.chmod(root + "/bin/agy", 0o755)
      yield* fs.makeDirectory(server.home + "/.local/state", { recursive: true })
      yield* fs.remove(parentDir, { recursive: true, force: true })
      yield* fs.symlink(logins, parentDir)
      yield* fs.makeDirectory(`${logins}/main/.gemini/antigravity-cli`, { recursive: true })
      yield* fs.writeFileString(`${logins}/main/.gemini/antigravity-cli/fake-agy-signed-in`, "")
    }).pipe(Effect.orDie)
    yield* server.restart({ ...DEFAULT_KNOBS }, wire)
    const parent = yield* session(server)
    // The pool's first read of the login: a start before it is held (no reading yet), so read the width first.
    let reads = 0
    const width = Effect.suspend(() => {
      const mark = "ST_" + (reads += 1)
      return Effect.map(cell(server, parent, printed(mark, 'tools.pool_push({ action: "status" })'), mark, 60_000), (said) => plain(Option.getOrElse(said, () => "")))
    })
    yield* until(width, (text) => /antigravity · width [1-9]/.test(text), 90_000)
    const started = yield* cell(server, parent, printed("START", `tools.subagent({ agent: "agy", description: "background shells (lane: ${server.project})", prompt: ${quote(shells(page.url("shell")))} }).then((h) => h.sessionID)`), "START", 60_000)
    const child = Option.getOrElse(started, () => "")
    const turns = (logs: string) => logs.split("worker " + child + " ended").length - 1
    // Its turn ends while the shell runs; then sixteen workers fill the login's width (16) before the shell's result.
    yield* until(server.logs, (logs) => turns(logs) > 0, 60_000)
    const holders = Option.getOrElse(yield* cell(server, parent, printed("HOLD", HOLDERS), "HOLD", 120_000), () => "")
    const rows = holders.split(" ||| ").map((row) => row.split(" "))
    const ids = rows.map((row) => row[0] ?? "")
    const full = rows.length === BASE && rows.every((row) => row[1] === "Running")
    // The width is full: the shell ends now, however long filling it took; its result goes to the child and resumes it, with the pool admitting 0.
    yield* page.open("shell")
    const arrived = yield* until(context(server, child), (text) => plain(text).includes('<background-result kind="shell"'), 90_000)
    // The result is the worker's to react to: its turn waits on the pool like any start, and the parent hears nothing yet.
    const waiting = yield* until(cell(server, parent, printed("PHASE1", PHASE(child)), "PHASE1", 60_000), (said) => plain(Option.getOrElse(said, () => "")).includes("Held"), 60_000)
    const before = yield* context(server, parent)
    const stopped = yield* cell(server, parent, printed("STOPS", STOP(ids)), "STOPS", 90_000)
    // The width opens: agy is given the result on the child's own conversation, and its answer is the one report.
    const answered = yield* until(context(server, parent), (text) => reportsOf(text, child) > 0 && plain(text).includes("notice said"), 90_000)
    const watched = yield* onceSettled(server, context(server, parent), (text) => reportsOf(text, child) === 1)
    const logs = yield* server.logs
    const phase = yield* cell(server, parent, printed("PHASE", PHASE(child)), "PHASE", 60_000)
    const said = plain(Option.getOrElse(phase, () => ""))
    return outcomeOf([
      [child.startsWith("ses_") && answered.held, `the agy worker reacts to its shell's result and its parent has a report of it (${child || "no child"})`],
      [arrived.held, `the shell's result reached the child (so the order happened)`],
      [full, `sixteen other agy workers run, so the pool admitted 0 for the resume (${holders.slice(0, 300) || "none"})`],
      [waiting.held && reportsOf(before, child) === 0, `while the pool admits 0 the child's turn of the result is held and its parent has no report yet (${plain(Option.getOrElse(waiting.value, () => "")).slice(0, 200)}; ${reportsOf(before, child)} reports)`],
      [turns(logs) === 2, `the child ran two ACP turns, its task and its shell's result (${turns(logs)})`],
      [watched.held, `the parent has exactly one report of the child, once the server settled (${reportsOf(watched.value, child)})`],
      [said.includes("Settled") && !said.includes("Running") && !said.includes("Held"), `the child is settled, not running or held (${said.slice(0, 200) || "no answer"})`],
      [!Option.getOrElse(stopped, () => "ERR").includes("ERR"), `the sixteen stop (${Option.getOrElse(stopped, () => "no answer").slice(0, 200)})`],
    ], [
      "note: the child's log lines: " + (logs.split("\n").filter((line) => line.includes(child)).join(" | ").slice(0, 600)),
    ])
  }),
}
