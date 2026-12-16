// Pool quota rows appended to orchestrate status and land answers: Claude,
// OpenAI, and Antigravity per group (rows only, no prose).
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import { decodeAntigravity, decodePools, poolStatusRows } from "./pool-status.ts"

const NOW = Date.parse("2026-11-25T02:00:00Z")

describe("orchestrate pool status rows", () => {
  test("OpenCode Go reads its three meters, each with its reset, the month after the week", () => {
    const windows = [
      { name: "5h", utilization: 0.92, resetAt: NOW + 3_600_000 },
      { name: "7d", utilization: 0.3, resetAt: NOW + 72 * 3_600_000 },
      { name: "1mo", utilization: 0.2, resetAt: NOW + 400 * 3_600_000 },
    ]
    const pools = decodePools({ "opencode-go": { accounts: [{ credentialID: "cred_go", reading: { windows } }] } })
    const said = windows.map((window) => `${window.name} ${Math.round(window.utilization * 100)}%/100% used, reset ${formatNotificationTime(window.resetAt)}`)
    expect(poolStatusRows(pools, Option.none())).toEqual([`opencode-go / cred_go · available · ${said.join(" · ")}`])
  })

  test("a meter that cannot be read says so in the pool's words", () => {
    const meter = "meter cannot be read (the usage endpoint answered 500): no good reading yet, so starts are held; rechecks soon"
    const pools = decodePools({ "opencode-go": { accounts: [{ credentialID: "cred_go", hold: { kind: "rate-limit", until: NOW }, meter }] } })
    expect(poolStatusRows(pools, Option.none())[0]).toContain(`· ${meter} ·`)
  })

  test("a failed usage read's hold shows its cause alone; a provider refusal shows its kind and cause", () => {
    const cause = "the usage endpoint answered 500"
    const failed = decodePools({ "opencode-go": { accounts: [{ credentialID: "cred_go", hold: { kind: "rate-limit", until: NOW, cause, causeOnly: true } }] } })
    const failedRow = poolStatusRows(failed, Option.none())[0] ?? ""
    expect(failedRow).toContain(`held (${cause}) until`)
    expect(failedRow).not.toContain("rate-limit")
    const refused = decodePools({ "opencode-go": { accounts: [{ credentialID: "cred_go", hold: { kind: "rate-limit", until: NOW, cause: "the provider refused the request" } }] } })
    const refusedRow = poolStatusRows(refused, Option.none())[0] ?? ""
    expect(refusedRow).toContain("held (rate-limit) until")
  })

  test("shows Antigravity per group beside Claude and OpenAI, rows only", () => {
    const pools = decodePools({
      anthropic: {
        accounts: [
          {
            credentialID: "store:alpha",
            reading: {
              windows: [
                { name: "5h", utilization: 0.25, resetAt: NOW + 3_600_000 },
                { name: "7d", utilization: 0.42, resetAt: NOW + 48 * 3_600_000 },
              ],
            },
          },
        ],
      },
      openai: {
        accounts: [
          {
            credentialID: "chatgpt",
            hold: { kind: "usage-limit", until: NOW + 7_200_000 },
          },
        ],
      },
    })
    const antigravity = decodeAntigravity({
      lines: [
        "antigravity / Gemini · open",
        "  5h 12% used of 100% · reset Nov 25, 2026, 1:00:00 AM EST",
        "  7d 20% used of 100% · reset Nov 30, 2026, 8:00:00 PM EST",
        "antigravity / Claude & GPT (shared) · limited until Nov 24, 2026, 10:05:00 PM EST (a pane's limit)",
        "  5h 100% used of 100% · reset Nov 24, 2026, 10:05:00 PM EST",
        "  7d unknown: the weekly window is unknown",
        "  peer workbox · stale (5 min ago): ssh timed out",
      ],
    })
    const rows = poolStatusRows(pools, antigravity)
    expect(rows.some((row) => row.startsWith("anthropic / store:alpha"))).toBe(true)
    expect(rows.some((row) => row.startsWith("openai / chatgpt") && row.includes("held (usage-limit)"))).toBe(true)
    expect(rows.some((row) => row.startsWith("antigravity / Gemini"))).toBe(true)
    expect(rows.some((row) => row.startsWith("antigravity / Claude & GPT (shared)"))).toBe(true)
    expect(rows.some((row) => row.includes("peer workbox · stale"))).toBe(true)
  })

  test("a paced provider with no login on this host says in words that it is not tracked and starts on it run unpaced", () => {
    const pools = decodePools({ "some-provider": { accounts: [], untrackedRoutes: { "some-route": "not-tracked-no-pool-login" } } })
    expect(poolStatusRows(pools, Option.none())).toEqual([
      "some-route · not tracked: no key or login is signed in for it on this host, so starts on it run unpaced. To track it, sign in: opencode auth login",
    ])
  })

  test("a provider whose data names its own sign-in says that step, not the host's auth login", () => {
    const pools = decodePools({ agy: { accounts: [], untrackedRoutes: { antigravity: "not-tracked-no-pool-login" } } })
    const providers = [
      { id: "antigravity", integrations: ["antigravity"], signIn: { prefix: "agy" } },
      { id: "chatgpt", integrations: ["openai"] },
    ]
    expect(poolStatusRows(pools, Option.none(), providers)).toEqual([
      "antigravity · not tracked: no key or login is signed in for it on this host, so starts on it run unpaced. To track it, sign in: bun cmd/pool/signin.ts agy:<label>",
    ])
    const openai = decodePools({ openai: { accounts: [], untrackedRoutes: { openai: "not-tracked-no-pool-login" } } })
    expect(poolStatusRows(openai, Option.none(), providers)).toEqual([
      "openai · not tracked: no key or login is signed in for it on this host, so starts on it run unpaced. To track it, sign in: opencode auth login",
    ])
  })

  test("returns no rows when neither pools nor antigravity answered", () => {
    expect(poolStatusRows(Option.none(), Option.none())).toEqual([])
    expect(poolStatusRows(decodePools({}), decodeAntigravity({ lines: [] }))).toEqual([])
  })
})
