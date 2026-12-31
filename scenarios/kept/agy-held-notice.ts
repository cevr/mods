// The held notice on the built pair with the fake agy: a scratch server whose pool tracks one cold agy login (width 16,
// as agy-width.ts sets it up: the fake agy on the scratch PATH, its usage answer moved to the future). Seventeen HANG starts
// from one parent: sixteen run, the seventeenth is held on the width (re-latched each minute, its hold marked over and taken
// again). Asserts:
// - N1 the parent gets one held notice, past the bound (60 s), naming the seventeenth (its session id), the reason in the
//   holder's words without the login's label, an until-time, and the two choices (pool_available named);
// - N2 a further minute and a half later it has still one: a hold that re-latches is the same hold; none names the sixteen
//   that run;
// - N3 the seventeen stop, and no agy process is left.
import { Array as Arr, Clock, DateTime, Effect, FileSystem, Option, Schema } from "effect"
import { USAGE_SAMPLE } from "../../mods/acp-agent/memory/usage-sample.ts"
import { cell, context, plain, printed, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, type Server } from "../runner/server.ts"
import { sqlite } from "../runner/store.ts"
import { HELD_NOTICE } from "../../mods/orchestrate/held-notice.ts"
import { PROVIDER } from "../../mods/pool/antigravity/data.ts"
import { agyProcs } from "./agy-held.ts"

/** The base sixteen: the cold login's count while a start's worth is unknown, read from the provider's data. */
const BASE = PROVIDER.admission.unrated!

const HOUR = 3_600_000
const DAY = 24 * HOUR
const isoAt = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at)).replace(/\.\d+Z$/, "Z")
/** The sample with every reset time moved into the future (5h in 3 h, weekly in 5 d), as agy-width.ts moves it. */
const usageAt = (now: number) => USAGE_SAMPLE
  .replaceAll("2026-12-01T22:44:39Z", isoAt(now + 3 * HOUR))
  .replaceAll("2026-12-08T17:44:39Z", isoAt(now + 5 * DAY))
  .replaceAll("2026-12-02T01:22:25Z", isoAt(now + 2 * DAY))

const starts = (n: number, lane: string) => `(async () => { const out = []; for (let i = 1; i <= ${n}; i += 1) { const h = await tools.subagent({ agent: "agy", description: "notice w" + i + " (lane: ${lane})", prompt: "HANG notice " + i }); out.push([h.sessionID, h.observation?.phase?._tag ?? "none"].join(" ")) } return out.join(" ||| ") })()`
const stopAll = (ids: ReadonlyArray<string>) => `Promise.all(${quote([...ids])}.map((id) => tools.subagent.handle(id).then((h) => h.stop()).then(() => "ok", (e) => "ERR " + e.message))).then((all) => all.join(","))`

const decodeTimes = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ at: Schema.Number })))
/** When `child` was given its task, moments before it was held, and when its parent was told (the held notices' own stamp, mods/orchestrate/opencode/held-notices.ts); 0 for one not kept. */
const timesOf = (server: Server, child: string) =>
  sqlite("held times", `${server.home}/.local/share/opencode/opencode.db`, true, (db) => {
    const first = (sql: string, key: string) => Option.getOrElse(Option.map(Arr.head(decodeTimes(db.query(sql).all(key))), (row) => row.at), () => 0)
    return [
      first("SELECT time_created AS at FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY time_created LIMIT 1", child),
      first("SELECT json_extract(value, '$.at') AS at FROM kv WHERE key LIKE '%:held/' || ?", child),
    ] as const
  })

/** The held notices a parent's context holds: each `subagent-held` block's text. */
const noticesIn = (text: string) => plain(text).split('<background-result kind="subagent-held"').slice(1).map((block) => block.split("</background-result>")[0] ?? "")

export const agyHeldNotice: Scenario = {
  name: "agy-held-notice",
  covers: ["mods/orchestrate/held-notice.ts", "mods/orchestrate/opencode/held-notices.ts", "cmd/orchestrate/", "mods/acp-agent/", "scenarios/fake-agy.ts"],
  always: false,
  server: true,
  limitMinutes: 8,
  run: Effect.gen(function* () {
    const scratch = yield* Scratch
    const server = yield* scratch.server
    const fs = yield* FileSystem.FileSystem
    const root = server.home.replace(/\/home$/, "")
    const logins = root + "/agy-logins"
    const parentDir = server.home + "/.local/state/opencode-agy"
    const bun = process.execPath
    const now0 = yield* Clock.currentTimeMillis
    const notes: Array<string> = []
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
    const mine = agyProcs(scratch.root)
    const parent = yield* session(server)
    let reads = 0
    const width = Effect.suspend(() => {
      const mark = `ST_${++reads}`
      return Effect.map(cell(server, parent, printed(mark, 'tools.pool_push({ action: "status" })'), mark, 60_000), (said) => plain(Option.getOrElse(said, () => "")))
    })
    const read = yield* until(width, (text) => /antigravity · width [1-9]/.test(text), 90_000)
    notes.push("note: status read: " + (/antigravity · width[^\n]*/.exec(read.value) ?? [""])[0].slice(0, 200))
    const said = Option.getOrElse(yield* cell(server, parent, printed("N5", starts(BASE + 1, "/nonexistent/loop-probe-x/notice")), "N5", 240_000), () => "")
    const rows = said.split(" ||| ").map((row) => row.split(" "))
    const ids = rows.map((row) => row[0] ?? "")
    const past = rows[BASE]?.[0] ?? ""
    notes.push("note: starts: " + said.slice(0, 600))
    const first = yield* until(context(server, parent), (text) => noticesIn(text).length > 0, 180_000)
    // Both times are the server's own, whatever kept the starts' cell or this scenario waiting: the child's task as the
    // host recorded it (its hold can only come later), and the notice as its plugin stamped it.
    const [givenAt, toldAt] = yield* timesOf(server, past)
    const boundMs = toldAt - givenAt
    // A second notice would come within the next re-latches (one a minute): none may.
    const later = noticesIn((yield* until(context(server, parent), (text) => noticesIn(text).length > 1, 90_000)).value)
    notes.push(`note: first notice after ${Math.round(boundMs / 1000)} s: ${(noticesIn(first.value)[0] ?? "").slice(0, 900)}`)
    const notice = later[0] ?? ""
    const stopped = yield* cell(server, parent, printed("STOPS", stopAll(ids)), "STOPS", 90_000)
    const left = (yield* until(mine, (procs) => procs.length === 0, 20_000)).value
    return outcomeOf([
      [rows.length === BASE + 1 && rows.slice(0, BASE).every((row) => row[1] !== "Held") && rows[BASE]?.[1] === "Held", `sixteen run and the seventeenth is held on the width (${said.slice(0, 300)})`],
      [first.held && givenAt > 0 && boundMs >= HELD_NOTICE.afterMs, `N1 a held notice comes, past the bound (${boundMs} ms after the held start's task, bound ${HELD_NOTICE.afterMs} ms)`],
      [notice.includes(past) && /held on antigravity\/\S+/.test(notice) && /Held until /.test(notice) && notice.includes("pool_available") && notice.includes("resumes by itself"), "N1 it names the seventeenth, its provider and model, until when, and the choices"],
      [!/\bmain\b/.test(notice), "N1 the login's label is not in it"],
      [later.length === 1, `N2 one notice still, a minute and a half on (${later.length})`],
      [ids.slice(0, BASE).every((id) => !notice.includes(id)), "N2 none names the sixteen that run"],
      [!Option.getOrElse(stopped, () => "ERR").includes("ERR"), `N3 the seventeen stop (${Option.getOrElse(stopped, () => "no answer").slice(0, 200)})`],
      [left.length === 0, `N3 no agy process is left (${left.join("; ") || "none"})`],
    ], notes)
  }),
}
