import { describe, expect, test } from "bun:test"
import { Array as Arr, Effect, Option } from "effect"
import { lineOf } from "@dotfiles/opencode-pool/weekly-pace"
import { type Login, place, Placement } from "../logins.ts"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { EvenPace } from "../service.ts"
import * as OpenCodePool from "./pool.ts"

/** Wednesday 2 December 2026, noon in Knowlton; a week that resets in six days. */
const NOW = Date.parse("2026-12-02T17:00:00Z")
const RESET = NOW + 6 * 86_400_000

/** The kinds of login the choice meets, each as a login labelled `label` on the pool's even line now. */
const KINDS = ["roomy", "room", "ahead", "unread", "failed", "stale", "signedOut", "exhausted"] as const
type Kind = (typeof KINDS)[number]
const LINE = lineOf(RESET, NOW)
const login = (label: string, change: Partial<Login> = {}): Login => ({ label, signedOut: false, unavailable: Option.none(), reading: Option.none(), notRead: Option.none(), exhaustedUntil: Option.none(), running: 0, ...change })
const FIVE_HOURS_FULL = { group: "Gemini Models", span: "5h" as const, used: 1, resetAt: NOW + 3_600_000 }
const loginOf = (kind: Kind, label: string): Login => {
  const at = (used: number) => ({ at: NOW, windows: [{ group: "Gemini Models", span: "weekly" as const, used, resetAt: RESET }] })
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

describe("the agy logins on the pool's even weekly line", () => {
  test("a worker goes to a freshly read login with room, the one furthest under its even pace; to one not read only when no read login has room; never to a signed-out or exhausted one", () => {
    for (const kinds of SETS) {
      const logins = kinds.map((kind, index) => loginOf(kind, `${kind}-${index}`))
      const rooms = kinds.flatMap((kind) => Option.toArray(Option.fromUndefinedOr(ROOM[kind])))
      const most = Math.max(...rooms)
      const allowed = kinds.flatMap((kind, index) => {
        if (rooms.length > 0) return Option.toArray(Option.filter(Option.fromUndefinedOr(ROOM[kind]), (room) => room === most)).map(() => `${kind}-${index}`)
        return Arr.filter([`${kind}-${index}`], () => ["unread", "failed", "stale"].includes(kind))
      })
      const placed = place(logins, NOW, OpenCodePool.evenPace)
      const label = Placement.match(placed, { Placed: (one) => one.label, Held: () => "held" })
      const chosen = allowed.includes(label) || (allowed.length === 0 && label === "held")
      expect({ set: kinds.join(","), label, chosen }).toEqual({ set: kinds.join(","), label, chosen: true })
    }
  })


  effectTest(
    "six days before its reset, a week 60% used is ahead of the line and back on it later; 10% is on it",
    Effect.gen(function* () {
      const even = yield* EvenPace
      const paced = even.pace(
        [
          { credentialID: "ahead", used: 0.6, resetAt: RESET },
          { credentialID: "behind", used: 0.1, resetAt: RESET },
        ],
        NOW,
      )
      expect(paced.eligible).toEqual(["behind"])
      const alone = even.pace([{ credentialID: "ahead", used: 0.6, resetAt: RESET }], NOW)
      expect(alone.eligible).toEqual([])
      expect(Option.getOrThrow(alone.retryAt)).toBeGreaterThan(NOW)
    }).pipe(Effect.provide(OpenCodePool.paceLayer)),
    hangGuard("in-memory"),
  )
})
