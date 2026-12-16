// What the /pool pane draws for six made-up readings, at 60 columns.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { panelLines, textOf } from "./pane.ts"
import { NOW, READINGS } from "./pane-readings.ts"

const drawn = (name: keyof typeof READINGS) => panelLines(READINGS[name], NOW, 60).map(textOf)

describe("panelLines", () => {
  test("OpenCode Go: its key's week, its 5-hour window when it binds and its month, under its short name; no credential id", () => {
    const go = { readAt: NOW, pools: { "opencode-go": { accounts: [{ credentialID: "cred_go", live: 3, load: 3, noRoom: false, reading: { at: NOW, windows: [
      { name: "5h", utilization: 0.92, resetAt: NOW + 2 * 3_600_000 },
      { name: "7d", utilization: 0.3, resetAt: NOW + 4 * 86_400_000 },
      { name: "1mo", utilization: 0.2, resetAt: NOW + 20 * 86_400_000 },
    ] } }] } } }
    const lines = panelLines(go, NOW, 80).map(textOf)
    expect(lines.join("\n")).not.toContain("cred_")
    expect(lines[1]).toStartWith("Go")
    expect(lines[2]).toContain("30%")
    expect(lines[2]).toContain("5h")
    expect(lines[2]).toContain("92%")
    expect(lines[2]).toContain("1mo")
    expect(lines[2]).toContain("20%")
  })

  test("a hold made by a failed usage read shows its cause, never a rate-limit word", () => {
    const pane = { readAt: NOW, pools: { "opencode-go": { accounts: [{ credentialID: "cred_go", live: 0, load: 0, noRoom: false, hold: { kind: "rate-limit", until: NOW + 3_600_000, cause: "the usage endpoint answered 500", causeOnly: true } }] } } }
    const lines = panelLines(pane, NOW, 80).map(textOf).join("\n")
    expect(lines).toContain("the usage endpoint answered 500")
    expect(lines).not.toContain("rate-limit")
    expect(lines).not.toContain("rate-limited")
  })

  test("an even pace: a bar per account with the pace's tick, the time to its reset, the fleet", () => {
    expect(drawn("even")).toEqual([
      "Account pool                                          0s ago",
      "Claude ██▌│░░░░░░ 28% used  on pace",
      " a1    ████▌│░░░░ 46%  resets 3d 7h",
      " a2    │░░░░░░░░░  9%  resets 6d 9h",
      "Fleet  new in 10m: mac 0 · workbox 1",
    ])
  })

  test("ahead of pace, and Antigravity on one line", () => {
    expect(drawn("ahead")).toEqual([
      "Account pool                                          0s ago",
      "Claude      ██│███░░░░ 63% used  ahead of pace",
      " a1         ██│█████░░ 80%  resets 5d",
      " a2         ██│█▌░░░░░ 45%  resets 5d",
      "Antigravity Gemini limited · Claude & GPT open",
    ])
  })

  test("a held account shows its reason in place of its bars; a failed claim one line under its account", () => {
    expect(drawn("held")).toEqual([
      "Account pool                                          0s ago",
      "Claude ███░│░░░░░ 30% used  under pace",
      " a1    ███░│░░░░░ 30%  resets 4d",
      "  ↳ claim failed: the account could not be read just before…",
      " a7    needs sign-in",
      " a8    limited · back in 3h",
    ])
  })

  test("Fable resets held: the Fable bar, the question waiting, the resets on one line; a Codex login by a plain name, never its id", () => {
    expect(drawn("fable").join("\n")).not.toContain("cred_")
    expect(drawn("fable")).toEqual([
      "Account pool                                          0s ago",
      "Claude   █████│░░░░ 50% used  on pace",
      " a1      █████│░░░░ 50%  resets    3d  fable █░│░░ 21%",
      "  ↳ Fable reset: waiting on you",
      "Codex    ████████│░ 90% used  on pace",
      " codex 1 ████████│░ 90%  resets 1d 2h",
      "Resets   2 Fable 98d · 1 Codex 26d",
      "Fleet    new in 10m: mac 0 · workbox 1",
    ])
  })

  test("the 5-hour window shows when it binds", () => {
    expect(drawn("binding")).toEqual([
      "Account pool                                          0s ago",
      "Claude ████│░░░░░ 40% used  on pace",
      " a1    ████│░░░░░ 40%  resets 4d  5h ████│ 85%",
    ])
  })

  test("no reading yet, after a failed read", () => {
    expect(drawn("unread")).toEqual(["Account pool                                 stale · 14s ago", "Claude not read", " a1    not read"])
  })

  test("a bar's tone follows the pace, not the share: ahead warns or alarms, even is fine", () => {
    const tones = (name: keyof typeof READINGS) => panelLines(READINGS[name], NOW, 60).map((line) => line.find((span) => span.text.includes("│"))?.tone)
    expect(tones("even").slice(1, 4)).toEqual(["ok", "ok", "ok"])
    expect(tones("ahead").slice(1, 4)).toEqual(["danger", "danger", "warn"])
  })

  test("a grid, as gofmt aligns fields: every bar, percent, reset and Fable column starts where the others do", () => {
    for (const name of ["fable", "held", "ahead"] as const) {
      const lines = drawn(name)
      const column = (pattern: RegExp) => new Set(lines.flatMap((line) => Option.toArray(Option.fromNullishOr(pattern.exec(line)?.index))))
      expect(column(/[█▌░│]{10}/).size).toBe(1)
      expect(column(/\d+%/).size).toBe(1)
      expect(column(/resets /).size).toBeLessThanOrEqual(1)
      // A held account's reason starts at the bar column; the Resets and Fleet values do too.
      expect(column(/(?<= )(needs sign-in|limited · back|\d+ Fable \d|new in \d)/).size).toBeLessThanOrEqual(1)
      expect([...column(/(?<= )(needs sign-in|limited · back|\d+ Fable \d|new in \d)/)].every((at) => column(/[█▌░│]{10}/).has(at))).toBe(true)
    }
    const fable = drawn("fable")
    // Durations right-aligned: each ends in the same column.
    const ends = fable.flatMap((line) => Option.toArray(Option.fromNullishOr(/resets +\d+d( \d+h)?/.exec(line))).map((match) => match.index + match[0].length))
    expect(ends.length).toBe(2)
    expect(new Set(ends).size).toBe(1)
  })

  test("nothing wraps: every line fits a narrow panel", () => {
    for (const reading of Object.values(READINGS)) {
      for (const line of panelLines(reading, NOW, 30).map(textOf)) expect(line.length).toBeLessThanOrEqual(30)
    }
  })
})
