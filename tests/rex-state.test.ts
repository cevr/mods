// accept: deep (15.5 s alone on a quiet host: measured alone at 1-minute load 7.2–8.9 on 12 cores, the quietest the host was that hour; it boots real OpenCode and three real TUIs in ptys one after another, and drives two turns through events that take seconds)
// Real OpenCode, the Rex mod's TUI plugin (cmd/rex), a scripted model and
// real terminals: scenarios/rex-state.ts drives TUIs that believe they run in
// a Rex pane and prints every OSC 7501 (program status) and OSC 7577
// (program resume) report their terminals received, untouched. This test
// parses each by the protocols' grammars and checks them:
// - status: a turn blocks on a question (kind=question), works with its shell
//   command as the message and goes idle under its title; every report is
//   the root record, names OpenCode, and the record is cleared on exit, last;
// - resume, with a made-up token: off a session the command is `opencode`,
//   on one `opencode -s <id>`, again on a switch to a new session; `/exit`
//   clears it; a TUI started as Rex resumes the first session reports that
//   session, and its SIGTERM clears nothing; every mac verifies against the
//   token and every time is this run's (within ten minutes of each other, past
//   November 2026: the test reads no clock); a terminal with no token gets no 7577 at all;
// - the token itself never shows: not in any terminal's bytes, nor the run's
//   output or log.
// Needs OPENCODE_DEV, a fork with ui.programStatus.claim.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Schema } from "effect"
import { owned } from "./owned.ts"
import { keptScratch } from "./scratch.ts"
import { hangGuard } from "./hang-guard.ts"

const fork = process.env.OPENCODE_DEV
if (!fork) console.warn("tests/rex-state.test.ts: skipped. Set OPENCODE_DEV to the fork.")

const Sent = Schema.Struct({ tui: Schema.Literals(["quit", "signal", "plain"]), osc: Schema.Literals(["7501", "7577"]), body: Schema.String })
const Heard = Schema.fromJsonString(Schema.Array(Sent))
const HEARD = /^rex heard: (.*)$/m

const PAIR = /^([a-z]+)=([A-Za-z0-9_.,+/=-]*)$/
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

/** Standard base64 of UTF-8 text with no control character, decoded; a failed expectation otherwise. */
const text = (value: string): string => {
  expect(value).toMatch(BASE64)
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(value, "base64"))
  expect(decoded).not.toMatch(CONTROL)
  return decoded
}

/** The pairs of a body by the grammar both protocols share (`key=value` joined by `:`); a failed expectation on a malformed pair. */
const pairsOf = (body: string): ReadonlyArray<readonly [string, string]> =>
  body.split(":").map((pair) => {
    const match = PAIR.exec(pair)
    expect(match, `a malformed pair ${pair} in ${body}`).not.toBeNull()
    return [match?.[1] ?? "", match?.[2] ?? ""] as const
  })

const STATES = ["idle", "working", "done", "blocked", "error", "clear"]
const ENCODED = new Set(["title", "msg"])

/** An OSC 7501 report by the Program Status grammar: known state, a kind only when blocked, base64 msg and title within limits; its fields decoded. */
const status = (body: string) => {
  expect(`\u001b]7501;${body}\u001b\\`.length).toBeLessThanOrEqual(4096)
  const fields = Object.fromEntries(pairsOf(body))
  expect(STATES).toContain(fields.state ?? "")
  if ("kind" in fields) expect({ state: fields.state, kind: ["permission", "question", "auth"].includes(fields.kind ?? "") }).toEqual({ state: "blocked", kind: true })
  if ("app" in fields) expect(fields.app).toMatch(/^[A-Za-z0-9_.+-]{1,32}$/)
  if ("title" in fields) expect((fields.title ?? "").length).toBeLessThanOrEqual(256)
  if ("msg" in fields) expect((fields.msg ?? "").length).toBeLessThanOrEqual(2732)
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => {
      if (ENCODED.has(key)) return [key, text(value)]
      return [key, value]
    }),
  )
}

/**
 * An OSC 7577 report by the Program Resume grammar: pid, time and exactly one
 * of argv and clear, no key twice, the mac last and the SHA-256 of the body
 * before it, one `:` and `token`; its pid and its command, argv decoded and
 * joined by spaces or `clear`.
 */
const resume = (body: string, token: string, times: Array<number>) => {
  const at = body.lastIndexOf(":mac=")
  expect(at).toBeGreaterThan(0)
  const signed = body.slice(0, at)
  const mac = body.slice(at + ":mac=".length)
  expect(mac).toMatch(/^[0-9a-f]{64}$/)
  expect(mac).toBe(new Bun.CryptoHasher("sha256").update(`${signed}:${token}`).digest("hex"))
  const pairs = pairsOf(signed)
  const keys = pairs.map(([key]) => key)
  expect(new Set(keys).size).toBe(keys.length)
  const fields = Object.fromEntries(pairs)
  expect(fields.pid).toMatch(/^[1-9][0-9]*$/)
  expect(fields.time).toMatch(/^[1-9][0-9]*$/)
  times.push(Number(fields.time))
  expect("argv" in fields, body).not.toBe("clear" in fields)
  if ("clear" in fields) {
    expect(fields.clear).toBe("1")
    return { pid: fields.pid, command: "clear" }
  }
  const argv = (fields.argv ?? "").split(",").map(text)
  expect(argv[0]).toBe("opencode")
  return { pid: fields.pid, command: argv.join(" ") }
}

describe.skipIf(!fork)("OpenCode's status and resume in a Rex pane (OPENCODE_DEV)", () => {
  const kept = keptScratch(Boolean(fork), "rex-state-")

  test(
    "status for a question, the work and idle; resume per session, cleared on a quit and kept on a signal; none without a token",
    kept.test(async () => {
      const dir = kept.dir("rex-state-")
      const token = `${crypto.randomUUID()}-${crypto.randomUUID()}`.replaceAll("-", "_").slice(0, 48)
      const terminalLog = join(dir, "terminal.log")
      const run = owned(["bunx", "opencode-drive", "run", "scenarios/rex-state.ts"], {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env: { ...process.env, OPENCODE_DRIVE_MEDIA_DIR: join(dir, "media"), REX_STATE_LOG: terminalLog, REX_RESUME_TOKEN: token },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
      const output = await new Response(run.stdout).text()
      const errors = await new Response(run.stderr).text()
      const code = await run.exited
      const log = HEARD.exec(output)?.[1] ?? "[]"
      expect({ code }, `${output}${errors}`.slice(-5000)).toEqual({ code: 0 })
      const heard = Schema.decodeUnknownSync(Heard)(log)

      // The token never shows, only its hash: not in any terminal's bytes, nor the run's output.
      const bytes = readFileSync(terminalLog, "utf8")
      expect(bytes.length).toBeGreaterThan(0)
      expect([bytes, output, errors].filter((where) => where.includes(token))).toEqual([])

      // Status: the renderer's capability query (`OSC 7501 ; ?`) is no report.
      const statusOf = (tui: string) => heard.filter((sent) => sent.osc === "7501" && sent.tui === tui && sent.body !== "?").map((sent) => status(sent.body))
      for (const tui of ["quit", "signal", "plain"]) {
        const reports = statusOf(tui)
        // The root record only: the host's per-session records never show, and every report but the clears names OpenCode.
        expect(reports.filter((report) => "id" in report), log).toEqual([])
        for (const report of reports.filter((entry) => entry.state !== "clear")) expect(report.app, log).toBe("opencode")
        // Exit clears, and nothing is written after the last clear.
        expect(reports.at(-1)?.state, `${tui}: ${log}`).toBe("clear")
      }
      const quit = statusOf("quit")
      const blocked = quit.findIndex((report) => report.state === "blocked" && report.kind === "question")
      expect(blocked, log).toBeGreaterThanOrEqual(0)
      const working = quit.findIndex((report, at) => at > blocked && report.state === "working" && report.msg === "shell: sleep 2 && echo checked")
      expect(working, log).toBeGreaterThan(blocked)
      const idle = quit.findIndex((report, at) => at > working && report.state === "idle")
      expect(idle, log).toBeGreaterThan(working)
      expect(quit[idle]?.title, log).toBe("rex check")

      // Resume. Every report's time, to judge against the others once all are read.
      const times: Array<number> = []
      const resumeOf = (tui: string) => heard.filter((sent) => sent.osc === "7577" && sent.tui === tui).map((sent) => resume(sent.body, token, times))
      const asked = resumeOf("quit")
      const commands = asked.map((report) => report.command)
      const sessions = commands.filter((command) => command.startsWith("opencode -s ses"))
      expect(commands[0], log).toBe("opencode")
      expect(sessions.length, log).toBe(2)
      expect(sessions[0], log).not.toBe(sessions[1])
      expect(commands.indexOf(sessions[1] ?? ""), log).toBeGreaterThan(commands.lastIndexOf("opencode"))
      expect(commands.at(-1), log).toBe("clear")
      expect(commands.filter((command) => command === "clear").length, log).toBe(1)
      expect(new Set(asked.map((report) => report.pid)).size, log).toBe(1)

      const signalled = resumeOf("signal").map((report) => report.command)
      expect(signalled, log).toEqual([sessions[0] ?? ""])

      expect(resumeOf("plain"), log).toEqual([])
      expect(heard.filter((sent) => sent.tui === "plain" && sent.osc === "7577"), log).toEqual([])
      // Every time is this run's: past November 2026 (2026-11-01T00:00:00Z), all within ten minutes of each other.
      expect(times.length, log).toBeGreaterThan(0)
      expect(Math.min(...times), log).toBeGreaterThanOrEqual(1_793_491_200)
      expect(Math.max(...times) - Math.min(...times), log).toBeLessThanOrEqual(600)
    }),
    hangGuard("fork-turn"),
  )
})
