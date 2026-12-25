import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { KNOWLTON } from "@dotfiles/decider/sabbath"
import { formatNotificationTime } from "@dotfiles/decider/notification-time"
import { Admission, admit, type PoolWidth, type Seat, UNTRACKED, WIDTH_RECHECK_MS } from "./admission.ts"
import { poolLaw } from "./memory/doubles.ts"

/** Wednesday 2 December 2026, noon in Knowlton: no Sabbath holds; and the Saturday after it. */
const WEDNESDAY_NOON = Date.parse("2026-12-02T17:00:00Z")
const SATURDAY_NOON = Date.parse("2026-12-05T17:00:00Z")

const seat = (label: string, running: number, change: Partial<Seat> = {}): Seat => ({ label, running, signedOut: false, outUntil: Option.none(), unavailable: Option.none(), ...change })
const pool = (widths: Readonly<Record<string, number>>, allowed = true): Option.Option<PoolWidth> =>
  Option.some({ allowed, text: "gemini: the fleet's words", logins: Object.entries(widths).map(([label, width]) => ({ label, width, text: `${label} ${width}` })) })
const start = (logins: ReadonlyArray<Seat>, widths: Option.Option<PoolWidth>, now = WEDNESDAY_NOON) => admit({ now, logins, place: KNOWLTON, pool: widths, law: poolLaw })

describe("agy admission", () => {
  test("no count bounds the workers: a login runs as many as its width, and the start after that is held to look again, never failed", () => {
    expect(start([seat("main", 16)], pool({ main: 20 }))).toEqual(Admission.cases.Admitted.make({ label: "main" }))
    expect(start([seat("main", 19)], pool({ main: 20 }))).toEqual(Admission.cases.Admitted.make({ label: "main" }))
    expect(start([seat("main", 20)], pool({ main: 20 }))).toEqual(
      Admission.cases.Held.make({ hold: "width", until: WEDNESDAY_NOON + WIDTH_RECHECK_MS, reason: "agy: 20 running here, as many as the logins admit now (main 20); this one starts when one ends or a login widens." }),
    )
  })

  test("base sixteen: a cold login's width of sixteen runs sixteen at once; the seventeenth start is held to look again, never failed", () => {
    expect(start([seat("main", 15)], pool({ main: 16 }))).toEqual(Admission.cases.Admitted.make({ label: "main" }))
    const seventeenth = start([seat("main", 16)], pool({ main: 16 }))
    expect(seventeenth).toEqual(
      Admission.cases.Held.make({ hold: "width", until: WEDNESDAY_NOON + WIDTH_RECHECK_MS, reason: "agy: 16 running here, as many as the logins admit now (main 16); this one starts when one ends or a login widens." }),
    )
  })

  test("two logins: the width is their sum and no login runs past its own", () => {
    const widths = { a: 10, b: 6 }
    const running = { a: 0, b: 0 }
    let admitted = 0
    while (true) {
      const decision = start([seat("a", running.a), seat("b", running.b)], pool(widths))
      if (decision._tag === "Held") {
        expect(decision.reason).toContain("agy: 16 running here, as many as the logins admit now (a 10; b 6)")
        break
      }
      expect(["a", "b"]).toContain(decision.label)
      if (decision.label === "a") running.a += 1
      else running.b += 1
      admitted += 1
      expect(running.a).toBeLessThanOrEqual(widths.a)
      expect(running.b).toBeLessThanOrEqual(widths.b)
    }
    expect(admitted).toBe(widths.a + widths.b)
    expect(running).toEqual({ a: 10, b: 6 })
  })

  test("a start goes to the login with the most room under its width; a login the pool gives no width has none", () => {
    expect(start([seat("a", 2), seat("b", 1), seat("c", 0)], pool({ a: 3, b: 4 }))).toEqual(Admission.cases.Admitted.make({ label: "b" }))
    expect(start([seat("a", 0)], pool({ b: 4 }))._tag).toBe("Held")
  })

  test("while the pool's fleet answer holds Gemini starts, the start waits on it, in the pool's words", () => {
    expect(start([seat("main", 0)], pool({ main: 4 }, false))).toEqual(
      Admission.cases.Held.make({ hold: "width", until: WEDNESDAY_NOON + WIDTH_RECHECK_MS, reason: "agy: gemini: the fleet's words" }),
    )
  })

  test("where the pool tracks no agy login the workers run unpaced, the least busy login first, and the start says so", () => {
    expect(start([seat("a", 30), seat("b", 29)], Option.none())).toEqual(Admission.cases.Admitted.make({ label: "b", untracked: UNTRACKED }))
  })

  test("a login a turn found signed out or out of quota is passed over; with none left the start waits for the first refresh", () => {
    const refresh = WEDNESDAY_NOON + 7_200_000
    expect(start([seat("a", 0, { signedOut: true }), seat("b", 3)], pool({ a: 9, b: 9 }))).toEqual(Admission.cases.Admitted.make({ label: "b" }))
    expect(start([seat("a", 0, { outUntil: Option.some(refresh) })], pool({ a: 9 }))).toEqual(
      Admission.cases.Held.make({ hold: "quota", until: refresh, reason: `every signed-in agy login has used its quota; the first refreshes ${formatNotificationTime(refresh)}.` }),
    )
  })

  test("a host whose agy cannot run holds every start, saying why", () => {
    expect(start([seat("main", 0, { unavailable: Option.some("no agy") })], Option.none())).toEqual(Admission.cases.Held.make({ hold: "no-login", reason: "agy is not set up on this host: no agy" }))
  })

  test("the Sabbath holds every start, whatever the width", () => {
    expect(Admission.match(start([seat("main", 0)], pool({ main: 9 }), SATURDAY_NOON), { Admitted: () => "admitted", Held: ({ hold }) => hold })).toBe("sabbath")
  })
})
