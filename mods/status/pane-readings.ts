// Six made-up pool readings the pane's tests draw (pane.test.ts) and the
// simulated TUI opens the panel on (cmd/status/pool-panel.sim.test.tsx). No
// real account: the names are invented.

export const NOW = Date.parse("2026-11-04T15:00:00Z")
const HOUR = 3_600_000
const DAY = 24 * HOUR

const fleet = { host: "mac.local", starts: 0, settleMinutes: 10, peers: [{ name: "workbox", starts: 1 }] }

export const READINGS = {
  /** Two accounts at an even pace, the fleet, no Antigravity reading. */
  even: {
    readAt: NOW,
    pools: {
      anthropic: {
        accounts: [
          { credentialID: "store:a1", reading: { windows: [{ name: "5h", utilization: 0.1, resetAt: NOW + 2 * HOUR }, { name: "7d", utilization: 0.46, resetAt: NOW + 3 * DAY + 7 * HOUR }] } },
          { credentialID: "store:a2", reading: { windows: [{ name: "7d", utilization: 0.09, resetAt: NOW + 6 * DAY + 9 * HOUR }] } },
        ],
      },
    },
    fleet,
    antigravity: { lines: [] },
  },
  /** One account far ahead of an even pace, one ahead, and Antigravity with a group limited. */
  ahead: {
    readAt: NOW,
    pools: {
      anthropic: {
        accounts: [
          { credentialID: "store:a1", reading: { windows: [{ name: "7d", utilization: 0.8, resetAt: NOW + 5 * DAY }] } },
          { credentialID: "store:a2", reading: { windows: [{ name: "7d", utilization: 0.45, resetAt: NOW + 5 * DAY }] } },
        ],
      },
    },
    antigravity: { lines: ["antigravity / Gemini · limited until Dec 3", "  5h 0% used of 100% · no reset given", "antigravity / Claude & GPT · open"] },
  },
  /** One account needs a sign-in, one is limited for three hours, one is open; its newest claim failed. */
  held: {
    readAt: NOW,
    pools: {
      anthropic: {
        accounts: [
          { credentialID: "store:a1", reading: { windows: [{ name: "7d", utilization: 0.3, resetAt: NOW + 4 * DAY }] } },
          { credentialID: "store:a7", hold: { kind: "signin", until: NOW + DAY } },
          { credentialID: "store:a8", hold: { kind: "usage-limit", until: NOW + 3 * HOUR } },
        ],
      },
    },
    resets: {
      resets: [],
      claims: [
        { provider: "claude", label: "a1", at: NOW - HOUR, outcome: "failed", weekly: "unread", message: "the account could not be read just before the claim" },
        { provider: "claude", label: "a1", at: NOW - 2 * DAY, outcome: "reset", weekly: "moved" },
      ],
    },
  },
  /** Fable resets held on one account (one being asked about), a Codex reset on the Codex account. */
  fable: {
    readAt: NOW,
    pools: {
      anthropic: {
        accounts: [
          {
            credentialID: "store:a1",
            reading: {
              windows: [{ name: "7d", utilization: 0.5, resetAt: NOW + 3 * DAY }, { name: "7d:Fable", utilization: 0.21, resetAt: NOW + 3 * DAY }],
              resets: { available: 2, credits: [{ count: 2, usable: true, kind: "fable", expiresAt: NOW + 98 * DAY }] },
            },
          },
        ],
      },
      openai: {
        accounts: [
          { credentialID: "cred_codex", reading: { windows: [{ name: "7d", utilization: 0.9, resetAt: NOW + DAY + 2 * HOUR }], resets: { available: 1, credits: [{ count: 1, usable: true, expiresAt: NOW + 26 * DAY }] } } },
        ],
      },
    },
    resets: { resets: [{ provider: "claude", label: "a1", stage: "asked", why: "expiring", at: NOW, kind: "fable" }], claims: [] },
    fleet,
  },
  /** The 5-hour window binds: 85% used of it, the week at 40%. */
  binding: {
    readAt: NOW,
    pools: {
      anthropic: {
        accounts: [
          { credentialID: "store:a1", reading: { windows: [{ name: "5h", utilization: 0.85, resetAt: NOW + HOUR }, { name: "7d", utilization: 0.4, resetAt: NOW + 4 * DAY }] } },
        ],
      },
    },
  },
  /** An account the pool has no reading of yet, and the last read failed. */
  unread: {
    readAt: NOW - 14_000,
    stale: true,
    pools: { anthropic: { accounts: [{ credentialID: "store:a1" }] } },
  },
}
