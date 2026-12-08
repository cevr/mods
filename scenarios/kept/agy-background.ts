// A child whose worker ends while the background shell it started is still running, and whose resumed step the pool
// admits 0 for: four other agy workers hold the login's width when the shell's result arrives (the host's 02:38Z hold
// had "the agy logins admit 0 now"). The fork delivers the shell's result as a synthetic message that resumes the
// session; a child the host resumes for it must END, never start agy again for the harness's own notice nor wait on
// the pool: its worker's answer is the one report its parent gets. Checks:
// - the agy worker answers and its parent has one report of it;
// - the shell's result reaches the child (so the order happened);
// - four other agy workers run, so the pool admitted 0 when the result came (none was held);
// - the child runs one ACP turn only (the plugin logs one "worker … ended");
// - the parent still has exactly one report of the child, carrying its answer, and the child is settled, not running;
// - no agy process of this scenario is left after the four stop.
import { Clock, DateTime, Effect, FileSystem, Option } from "effect"
import { USAGE_SAMPLE } from "../../mods/acp-agent/memory/usage-sample.ts"
import { cell, context, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS } from "../runner/server.ts"
import { reportsOf } from "./handback-once.ts"
import { agyProcs } from "./agy-held.ts"

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** The sample with every reset time moved into the future (5h in 3 h, weekly in 5 d), as agy-width.ts moves it. */
const isoAt = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at)).replace(/\.\d+Z$/, "Z")
const usageAt = (now: number) => USAGE_SAMPLE
  .replaceAll("2026-12-01T22:44:39Z", isoAt(now + 3 * HOUR))
  .replaceAll("2026-12-08T17:44:39Z", isoAt(now + 5 * DAY))
  .replaceAll("2026-12-02T01:22:25Z", isoAt(now + 2 * DAY))

/** The cell the fake agy runs: one background shell still running when the turn ends (long enough to fill the width). */
const SHELLS = `(async () => { const h = await tools.shell({ command: "sleep 15", background: true, description: "background one" }); return "BG " + h.id })()`

/** Four agy workers that hang, filling the login's width of 4 before the shell's result resumes the child. */
const HOLDERS = `(async () => { const out = []; for (let i = 1; i <= 4; i += 1) { const h = await tools.subagent({ agent: "agy", description: "holder " + i + " (lane: /nonexistent/loop-probe-x/holder" + i + ")", prompt: "HANG holder " + i }); out.push([h.sessionID, h.observation?.phase?._tag ?? "none"].join(" ")) } return out.join(" ||| ") })()`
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
    // The pool tracks one cold agy login (width 4, as agy-width.ts sets it up): the child's first turn is paced.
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
    const mine = agyProcs(root)
    const parent = yield* session(server)
    // The pool's first read of the login: a start before it is held (no reading yet), so read the width first.
    let reads = 0
    const width = Effect.suspend(() => {
      const mark = "ST_" + (reads += 1)
      return Effect.map(cell(server, parent, printed(mark, 'tools.pool_push({ action: "status" })'), mark, 60_000), (said) => plain(Option.getOrElse(said, () => "")))
    })
    yield* until(width, (text) => /antigravity · width [1-9]/.test(text), 90_000)
    const started = yield* cell(server, parent, printed("START", `tools.subagent({ agent: "agy", description: "background shells (lane: ${server.project})", prompt: ${quote(SHELLS)} }).then((h) => h.sessionID)`), "START", 60_000)
    const child = Option.getOrElse(started, () => "")
    const turns = (logs: string) => logs.split("worker " + child + " ended").length - 1
    // Its turn ends while the shell runs; then four workers fill the login's width (4) before the shell's result.
    yield* until(server.logs, (logs) => turns(logs) > 0, 60_000)
    const holders = Option.getOrElse(yield* cell(server, parent, printed("HOLD", HOLDERS), "HOLD", 120_000), () => "")
    const rows = holders.split(" ||| ").map((row) => row.split(" "))
    const ids = rows.map((row) => row[0] ?? "")
    const full = rows.length === 4 && rows.every((row) => row[1] === "Running")
    // The shell ends a few seconds later; its result goes to the child and resumes it, with the pool admitting 0.
    const arrived = yield* until(context(server, child), (text) => plain(text).includes('<background-result kind="shell"'), 90_000)
    // Bounded: a child re-opened for the notice runs agy again within the time its shell took to end.
    yield* until(server.logs, (logs) => turns(logs) > 1, 15_000)
    const logs = yield* server.logs
    const after = yield* context(server, parent)
    const answered = yield* until(context(server, parent), (text) => reportsOf(text, child) > 0 && plain(text).includes("cell said"), 90_000)
    const phase = yield* cell(server, parent, printed("PHASE", `tools.subagent.handle(${quote(child)}).then((h) => (h.observation?.phase?._tag ?? "none") + " " + (h.observation?.state ?? ""))`), "PHASE", 60_000)
    const said = plain(Option.getOrElse(phase, () => ""))
    const stopped = yield* cell(server, parent, printed("STOPS", STOP(ids)), "STOPS", 90_000)
    const left = (yield* until(mine, (procs) => procs.length === 0, 30_000)).value
    return outcomeOf([
      [child.startsWith("ses_") && answered.held, `the agy worker answers and its parent has one report of it (${child || "no child"})`],
      [arrived.held, `the shell's result reached the child (so the order happened)`],
      [full, `four other agy workers run, so the pool admitted 0 for the resume (${holders.slice(0, 300) || "none"})`],
      [turns(logs) === 1, `the child ran one ACP turn only (${turns(logs)})`],
      [reportsOf(after, child) === 1, `the parent still has one report of the child (${reportsOf(after, child)})`],
      [said.includes("Settled") && !said.includes("Running") && !said.includes("Held"), `the child is settled, not running or held (${said.slice(0, 200) || "no answer"})`],
      [!Option.getOrElse(stopped, () => "ERR").includes("ERR") && left.length === 0, `the four stop and no agy process of this scenario is left (${left.join("; ") || "none"})`],
    ], [
      "note: the child's log lines: " + (logs.split("\n").filter((line) => line.includes(child)).join(" | ").slice(0, 600)),
    ])
  }),
}
