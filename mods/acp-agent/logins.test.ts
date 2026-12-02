import { describe, expect, test } from "bun:test"
import { Array as Arr, Option } from "effect"
import { USAGE_SAMPLE as sample } from "./memory/usage-sample.ts"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import { type Login, type Pace, place, Placement, readUsage, reportLines } from "./logins.ts"
import { evenPace } from "./opencode/pool.ts"
import { lineOf } from "@dotfiles/opencode-pool/weekly-pace"

// The sample is agy 1.5.21's `agy -p /usage --output-format json`, as recorded on 2026-12-01 (it names no account).
const WEEK_RESET = Date.parse("2026-12-08T17:44:39Z")
const NOW = Date.parse("2026-12-02T17:44:39Z")

const login = (label: string, change: Partial<Login> = {}): Login => ({
  label,
  signedOut: false,
  unavailable: Option.none(),
  reading: Option.none(),
  notRead: Option.none(),
  exhaustedUntil: Option.none(),
  running: 0,
  ...change,
})

const week = (used: number) => Option.some({ at: NOW, windows: [{ group: "Gemini Models", span: "weekly" as const, used, resetAt: WEEK_RESET }] })

/** The kinds of login the choice meets, each as a login labelled `label` on the pool's even line now. */
const KINDS = ["roomy", "room", "ahead", "unread", "failed", "stale", "signedOut", "exhausted"] as const
type Kind = (typeof KINDS)[number]
const LINE = lineOf(WEEK_RESET, NOW)
const FIVE_HOURS_FULL = { group: "Gemini Models", span: "5h" as const, used: 1, resetAt: NOW + 3_600_000 }
const loginOf = (kind: Kind, label: string): Login => {
  const at = (used: number) => ({ at: NOW, windows: [{ group: "Gemini Models", span: "weekly" as const, used, resetAt: WEEK_RESET }] })
  switch (kind) {
    case "roomy":
      return login(label, { reading: Option.some(at(LINE * 0.2)) })
    case "room":
      return login(label, { reading: Option.some(at(LINE * 0.7)) })
    case "ahead":
      return login(label, { reading: Option.some(at(LINE + 0.05)) })
    case "unread":
      return login(label)
    case "failed":
      return login(label, { notRead: Option.some("agy usage --json failed") })
    // Read once with room, its last read failed since: what it says now is not known.
    case "stale":
      return login(label, { reading: Option.some(at(LINE * 0.1)), notRead: Option.some("agy usage --json failed") })
    case "signedOut":
      return login(label, { signedOut: true, notRead: Option.some("the login needs a sign-in") })
    case "exhausted":
      return login(label, { reading: Option.some({ at: NOW, windows: [...at(LINE * 0.1).windows, FIVE_HOURS_FULL] }) })
  }
}
/** Every set of one to three logins over the kinds, in every order. */
const SETS: ReadonlyArray<ReadonlyArray<Kind>> = [1, 2, 3].flatMap((size) =>
  Array.from({ length: KINDS.length ** size }, (_, index) => Array.from({ length: size }, (_, place) => KINDS[Math.floor(index / KINDS.length ** place) % KINDS.length] ?? "unread")),
)
/** The room a fresh reading leaves under the even line; none for a login that is not read with room. */
const ROOM: Partial<Record<Kind, number>> = { roomy: LINE * 0.8, room: LINE * 0.3 }

describe("agy logins", () => {
  test("a worker goes to a freshly read login with room, the one furthest under its even pace; to one not read only when no read login has room; never to a signed-out or exhausted one", () => {
    for (const kinds of SETS) {
      const logins = kinds.map((kind, index) => loginOf(kind, `${kind}-${index}`))
      const rooms = kinds.flatMap((kind) => Option.toArray(Option.fromUndefinedOr(ROOM[kind])))
      const most = Math.max(...rooms)
      const allowed = kinds.flatMap((kind, index) => {
        if (rooms.length > 0) return Option.toArray(Option.filter(Option.fromUndefinedOr(ROOM[kind]), (room) => room === most)).map(() => `${kind}-${index}`)
        return Arr.filter([`${kind}-${index}`], () => ["unread", "failed", "stale"].includes(kind))
      })
      const placed = place(logins, NOW, evenPace)
      const label = Placement.match(placed, { Placed: (one) => one.label, Held: () => "held" })
      const chosen = allowed.includes(label) || (allowed.length === 0 && label === "held")
      expect({ set: kinds.join(","), label, chosen }).toEqual({ set: kinds.join(","), label, chosen: true })
    }
  })

  test("/usage's answer reads as each group's weekly and 5-hour share used, a disabled window left out", () => {
    const windows = Option.getOrThrow(readUsage(sample))
    expect(windows.map((window) => [window.group, window.span, Math.round(window.used * 100), window.resetAt])).toEqual([
      ["Gemini Models", "weekly", 3, WEEK_RESET],
      ["Gemini Models", "5h", 8, Date.parse("2026-12-01T22:44:39Z")],
      ["Claude and GPT models", "weekly", 100, Date.parse("2026-12-02T01:22:25Z")],
    ])
  })

  test("an answer that does not read is not read, never 0%", () => {
    expect([readUsage("Error: authentication required"), readUsage('{"status":"ERROR","error":"authentication failed"}')]).toEqual([Option.none(), Option.none()])
  })

  test("a login over its even weekly line waits for it; one under it goes, and an unread week never blocks", () => {
    // A line at half the week: the pool's own is tested in opencode/pool.test.ts.
    const HOUR = 3_600_000
    const half: Pace = (weeks, now) => ({ eligible: weeks.filter((each) => each.used <= 0.5).map((each) => each.credentialID), retryAt: Option.some(now + HOUR) })
    expect(place([login("ahead", { reading: week(0.6) })], NOW, half)).toEqual(
      Placement.cases.Held.make({ hold: "pace", until: NOW + HOUR, reason: `every open agy login is ahead of its even weekly pace; one is back on it ${formatNotificationTime(NOW + HOUR)}.` }),
    )
    expect(place([login("ahead", { reading: week(0.6) }), login("behind", { reading: week(0.1) })], NOW, half)).toEqual(Placement.cases.Placed.make({ label: "behind" }))
    expect(place([login("ahead", { reading: week(0.6) }), login("unread")], NOW, half)).toEqual(Placement.cases.Placed.make({ label: "unread" }))
  })

  test("a login whose window is used up is held until that window refreshes", () => {
    const refresh = NOW + 7_200_000
    const full = Option.some({ at: NOW, windows: [{ group: "Gemini Models", span: "5h" as const, used: 1, resetAt: refresh }] })
    const none: Pace = (weeks) => ({ eligible: weeks.map((each) => each.credentialID), retryAt: Option.none() })
    expect(place([login("main", { reading: full })], NOW, none)).toEqual(
      Placement.cases.Held.make({ hold: "quota", until: refresh, reason: `every signed-in agy login has used its quota; the first refreshes ${formatNotificationTime(refresh)}.` }),
    )
  })

  test("a login that needs a sign-in is held with the command to sign it in, and its usage reads not read", () => {
    expect(reportLines([login("main", { signedOut: true, notRead: Option.some("the login needs a sign-in") })], NOW)).toEqual([
      "agy / main · held: needs a sign-in (bun cmd/pool/signin.ts agy:main)",
      "  usage not read: the login needs a sign-in",
    ])
  })
})
