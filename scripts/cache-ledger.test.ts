import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DEFAULT_DIR, FILE_NAME, parse } from "../mods/cache/filestore/request-log.ts"
import { render, summarize } from "../mods/cache/summary.ts"
import { parseArgs } from "./cache-ledger.ts"

const NOW = Date.parse("2026-11-06T12:00:00Z")
const HOUR = 3_600_000

describe("cache-ledger's command line", () => {
  test("by default: the last 24 hours of this machine's ledger, every host, the top 10, as text", () => {
    expect(parseArgs([], NOW)).toEqual({ since: NOW - 24 * HOUR, top: 10, json: false, files: [join(DEFAULT_DIR, FILE_NAME)] })
  })

  test("a relative or ISO --since, a host, a top, JSON and several files", () => {
    expect(parseArgs(["--since", "7d", "--host", "bite-cristian", "--top", "3", "--json", "--file", "a.jsonl", "--file", "b.jsonl"], NOW)).toEqual({
      since: NOW - 7 * 24 * HOUR,
      host: "bite-cristian",
      top: 3,
      json: true,
      files: ["a.jsonl", "b.jsonl"],
    })
    expect(parseArgs(["--since", "2026-11-05T00:00:00Z"], NOW).since).toBe(Date.parse("2026-11-05T00:00:00Z"))
  })

  test("a malformed flag stops it with what to give", () => {
    expect(() => parseArgs(["--since", "yesterday"], NOW)).toThrow("--since yesterday: give 30m, 24h, 7d or an ISO time")
    expect(() => parseArgs(["--top", "-1"], NOW)).toThrow("--top takes a whole number")
    expect(() => parseArgs(["--host"], NOW)).toThrow("--host needs a value")
    expect(() => parseArgs(["--verbose"], NOW)).toThrow("unknown flag --verbose")
  })

  // Shaped like the daily riff's evidence, 2026-12-20: a 1-hour request whose gap was 45 minutes read only the
  // system/tools block (4,586 tokens) and wrote 318,733: the message breakpoints had a 5-minute lifetime.
  const mixed = {
    at: Date.parse("2026-12-20T03:30:00Z"),
    host: "workbox",
    sessionID: "ses_evidence",
    messageID: "msg_evidence",
    kind: "primary",
    agent: "implementor",
    model: "anthropic/claude-opus-5-5",
    ttlMs: HOUR,
    gapMs: 45 * 60_000,
    prompt: 323_319,
    read: 4_586,
    write: 318_733,
    missed: 318_733,
    cause: "mixed-ttl",
    breakpoints: [
      { scope: "tools", ttlMs: HOUR },
      { scope: "system", ttlMs: HOUR },
      { scope: "messages", ttlMs: 5 * 60_000 },
    ],
    previousBreakpoints: [
      { scope: "tools", ttlMs: HOUR },
      { scope: "system", ttlMs: HOUR },
      { scope: "messages", ttlMs: 5 * 60_000 },
    ],
  }

  test("a mixed-ttl row is reported as expired: mixed ttl, naming both lifetimes, with its token sum", () => {
    const lines = parse(`${JSON.stringify(mixed)}\n`)
    const summary = summarize(lines, mixed.at - HOUR)
    expect(summary.byCause).toEqual([["mixed-ttl", { write: 318_733, steps: 1 }]])
    expect(summary.sessionHours[0]?.byCause).toEqual({ "mixed-ttl": 318_733 })
    const text = render(summary, 10)
    expect(text).toContain("expired: mixed ttl (5m, 1h)")
    expect(text).toContain("319k")
    expect(text).toContain("1 steps")
  })

  test("the script prints that cause and its token sum for a ledger file", () => {
    const dir = mkdtempSync(join(tmpdir(), "cache-ledger-script-"))
    try {
      const file = join(dir, "ledger.jsonl")
      writeFileSync(file, `${JSON.stringify(mixed)}\n`)
      const result = Bun.spawnSync(["bun", "scripts/cache-ledger.ts", "--since", "24h", "--file", file], { cwd: join(import.meta.dir, "..") })
      expect(result.exitCode).toBe(0)
      const out = result.stdout.toString()
      expect(out).toContain("expired: mixed ttl (5m, 1h)")
      expect(out).toContain("319k")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
