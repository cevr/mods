// What an agy login admits now, from its `agy usage --json` readings and the
// tokens it spent: up to four starts at once under its pace line while a
// start's worth is unknown (the owner's q341), between reads too, as many as
// fit once the rows tell it, none on any other hold.
import { describe, expect, test } from "bun:test"
import { it } from "effect-bun-test"
import { Effect, Layer, Option, Ref } from "effect"
import { AccountId, familyOf, keyOf, rolling, type Spend, type Tokens } from "../provider/domain.ts"
import { PROVIDER } from "./data.ts"
import { SpendStore, UsageStore, Worth } from "../provider/service.ts"
import * as MemorySpends from "../provider/memory/spend-store.ts"
import * as MemoryUsage from "../provider/memory/usage-store.ts"
import * as WorthLayer from "../provider/worth-layer.ts"
import { Standing } from "../provider/worth.ts"
import { accountOf, afterRead, LoginRead, type LoginSeen, loginWidth, READ_EVERY_MS, readings, recordsOf, windowsOf } from "./logins.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const T0 = Date.parse("2026-12-02T12:00:00Z")
/** Mid-week: the even line stands near 62% of the week. */
const WEEK_RESET = T0 + 3.5 * DAY
/** The tokens of one turn of the fake agy (scenarios/fake-agy.ts): 2000 in, 1500 cached, 100 out and 40 thought. */
const TURN: Tokens = { input: 2000, cacheWrite: 0, cacheRead: 1500, output: 140 }
/** agy's Gemini 4 models' family, as its data names it. */
const FAMILY = familyOf([PROVIDER], "gemini-4-neon")
const SESSION = { [FAMILY]: { input: TURN.input * 10, cacheWrite: 0, cacheRead: TURN.cacheRead * 10, output: TURN.output * 10 } }

const fresh = (label = "main"): LoginSeen => ({ label, history: [], last: Option.none(), failedSince: Option.none() })
const readAt = (seen: LoginSeen, at: number, used7: number, used5: number) =>
  afterRead(seen, at, LoginRead.cases.Read.make({ windows: [
    { group: "gemini", label: "Gemini Models", span: "7d", used: used7 / 100, resetAt: WEEK_RESET },
    { group: "gemini", label: "Gemini Models", span: "5h", used: used5 / 100, resetAt: at + 4 * HOUR },
  ] }))

/** `turns` completed turns, one per read, each moving the week `per7` and the five hours `per5` points; the login after them. */
const afterTurns = (turns: number, per7: number, per5: number) => {
  let seen = readAt(fresh(), T0, 30, 10)
  const spends: Array<Spend> = []
  for (let n = 1; n <= turns; n++) {
    const at = T0 + n * READ_EVERY_MS
    spends.push({ id: `turn-${n}`, provider: PROVIDER.id, account: AccountId.make("main"), family: FAMILY, at: at - MINUTE, tokens: TURN })
    seen = readAt(seen, at, 30 + n * per7, 10 + n * per5)
  }
  return { seen, spends, now: T0 + turns * READ_EVERY_MS }
}

describe("agy usage --json as the pool's group windows", () => {
  test("agy's groups are the pool's: Gemini Models is gemini, Claude and GPT models claude-gpt, weekly is 7d", () => {
    expect(windowsOf([
      { group: "Gemini Models", span: "weekly", used: 0.03, resetAt: T0 },
      { group: "Gemini Models", span: "5h", used: 0.08 },
      { group: "Claude and GPT models", span: "weekly", used: 1, resetAt: T0 },
    ])).toEqual([
      { group: "gemini", label: "Gemini Models", span: "7d", used: 0.03, resetAt: T0 },
      { group: "gemini", label: "Gemini Models", span: "5h", used: 0.08 },
      { group: "claude-gpt", label: "Claude and GPT models", span: "7d", used: 1, resetAt: T0 },
    ])
  })
})

describe("the generic Worth counts an agy spend by Antigravity's declared quota groups", () => {
  const stores = () => Layer.merge(MemoryUsage.layer(MemoryUsage.empty()), MemorySpends.layer(MemorySpends.empty()))
  const A = AccountId.make("main")
  const spend = (id: string, model: string, at: number): Spend => ({ id, provider: PROVIDER.id, account: A, family: familyOf([PROVIDER], model), at, tokens: TURN })
  it.effect.layer(Layer.provideMerge(WorthLayer.layer([PROVIDER]), stores()))("a Gemini spend counts in 5h:gemini, a Claude one in 5h:claude-gpt, with no mapping of the provider's own", () =>
    Effect.gen(function* () {
      yield* UsageStore.use((usage) => usage.record(recordsOf("main", T0, [
        { group: "gemini", label: "Gemini Models", span: "5h", used: 0.1, resetAt: T0 + 4 * HOUR },
        { group: "claude-gpt", label: "Claude and GPT models", span: "5h", used: 0.1, resetAt: T0 + 4 * HOUR },
      ])))
      yield* SpendStore.use((spends) => spends.record([spend("g", "gemini-4-neon-high", T0 + MINUTE), spend("c", "claude-opus-5-5", T0 + 2 * MINUTE), spend("c2", "claude-opus-5-5", T0 + 3 * MINUTE)]))
      const standingOf = (group: string) => Worth.use((worth) => worth.standing({ provider: PROVIDER.id, account: A, window: keyOf(rolling(300), Option.some(group)) }, T0 + 4 * MINUTE))
      // No rows yet, so each window is held for the families it counted and has no rate for: its own group's alone.
      // A window that counted nothing would stand at its reading (Paced, 0 tokens since).
      expect(yield* standingOf("gemini")).toEqual(Standing.cases.Held.make({ why: "no-rate", way: "no rate is known for Gemini yet: the next usage read gives its first row, or declare its allowance", low: 10 }))
      expect(yield* standingOf("claude-gpt")).toEqual(Standing.cases.Held.make({ why: "no-rate", way: "no rate is known for claude-opus-5-5 yet: the next usage read gives its first row, or declare its allowance", low: 10 }))
    }))
})

describe("what an agy login admits", () => {
  test("never read: none, and it says the next read is the way out", () => {
    const width = loginWidth({ seen: fresh(), spends: [], start: {}, now: T0 })
    expect(width.width).toBe(0)
    expect(width.text).toContain("its usage was never read")
  })

  test("signed out: none, and it names the sign-in", () => {
    const seen = afterRead(fresh(), T0, LoginRead.cases.SignedOut.make({}))
    const width = loginWidth({ seen, spends: [], start: {}, now: T0 })
    expect(width).toEqual({ label: "main", width: 0, text: "main needs a sign-in: bun cmd/pool/signin.ts agy:main", account: accountOf(seen, T0) })
    // The shared pace reads it as an account held for a sign-in.
    expect(width.account?.hold?.kind).toBe("signin")
  })

  test("read, under its line, a start's worth unknown: up to four at once", () => {
    expect(loginWidth({ seen: readAt(fresh(), T0, 30, 10), spends: [], start: {}, now: T0 }).width).toBe(4)
  })

  test("over its weekly line: none", () => {
    expect(loginWidth({ seen: readAt(fresh(), T0, 70, 10), spends: [], start: SESSION, now: T0 }).width).toBe(0)
  })

  test("a reading older than its window allows, with no failed read since: held stale, none", () => {
    expect(loginWidth({ seen: readAt(fresh(), T0, 30, 10), spends: [], start: {}, now: T0 + 2 * HOUR }).width).toBe(0)
  })

  test("q339: a login whose last read failed keeps sending on its last reading, however old", () => {
    const failed = afterRead(readAt(fresh(), T0, 30, 10), T0 + MINUTE, LoginRead.cases.NotRead.make({ failure: "network" }))
    for (const age of [40 * MINUTE, 2 * HOUR, 3 * DAY - 4 * HOUR]) {
      const width = loginWidth({ seen: failed, spends: [], start: {}, now: T0 + age })
      expect(width.width).toBe(4)
      expect(width.text).toContain("its last read failed, on its last reading")
    }
  })

  test("the turns it spent tell what a start is worth: it widens to what fits under the line (the five hours' line is the pool's hold line, SHORT_5H)", () => {
    // A fake-agy turn worth 0.05 points of the week and 0.4 of the five hours; a start is ten turns.
    const widths = [0, 1, 2, 10].map((turns) => {
      const after = afterTurns(turns, 0.05, 0.4)
      return loginWidth({ ...after, start: SESSION }).width
    })
    expect(widths).toEqual([4, 4, 19, 18])
    // A turn ten times dearer: the five hours bind, at three starts under the pool's hold line.
    const dear = afterTurns(3, 0.2, 2)
    expect(loginWidth({ ...dear, start: SESSION }).width).toBe(3)
  })

  test("with no start's tokens known, the turns move where it stands but it stays at four", () => {
    expect(loginWidth({ ...afterTurns(10, 0.05, 0.4), start: {} }).width).toBe(4)
  })

  test("q341: before a start's worth is known a login under its line admits four starts, between reads too, and none on any other hold", () => {
    const turn = (n: number, at: number): Spend => ({ id: `turn-${n}`, provider: PROVIDER.id, account: AccountId.make("main"), family: FAMILY, at, tokens: TURN })
    const read0 = readAt(fresh(), T0, 30, 10)
    const read1 = readAt(read0, T0 + READ_EVERY_MS, 30.05, 10.4)
    const one = [turn(1, T0 + MINUTE)]
    const two = [...one, turn(2, T0 + READ_EVERY_MS + MINUTE)]
    // Read under its line, no turn kept: four.
    expect(loginWidth({ seen: read0, spends: [], start: {}, now: T0 }).width).toBe(4)
    // A turn kept since that read: held for want of a rate, and still four; its words say so.
    const gap1 = loginWidth({ seen: read0, spends: one, start: SESSION, now: T0 + 2 * MINUTE })
    expect(gap1.width).toBe(4)
    expect(gap1.text).toContain("5h:gemini admits up to 4 until a usage read gives a rate (no rate is known for Gemini yet")
    // A second turn kept after the next read: held for a range too wide to pace by, and still four.
    const gap2 = loginWidth({ seen: read1, spends: two, start: SESSION, now: T0 + READ_EVERY_MS + 2 * MINUTE })
    expect(gap2.width).toBe(4)
    expect(gap2.text).toContain("admits up to 4 until a usage read gives a rate (its usage is only known to lie above")
    // Every other hold admits none, with or without a turn kept.
    for (const spends of [[], one]) {
      const at = (seen: LoginSeen, now: number) => loginWidth({ seen, spends, start: SESSION, now }).width
      expect(at(fresh(), T0 + 2 * MINUTE)).toBe(0)
      expect(at(afterRead(fresh(), T0, LoginRead.cases.SignedOut.make({})), T0 + 2 * MINUTE)).toBe(0)
      expect(at(read0, T0 + 2 * HOUR)).toBe(0)
      expect(at(readAt(fresh(), T0, 70, 10), T0 + 2 * MINUTE)).toBe(0)
      expect(at(readAt(fresh(), T0, 30, 100), T0 + 2 * MINUTE)).toBe(0)
    }
    // A known worth: what fits, at a read and between reads.
    const known = afterTurns(2, 0.05, 0.4)
    expect(loginWidth({ ...known, start: SESSION }).width).toBe(19)
    const between = loginWidth({ ...known, spends: [...known.spends, turn(3, known.now + MINUTE)], start: SESSION, now: known.now + 2 * MINUTE })
    expect(between.width).toBe(19)
    expect(between.text).not.toContain("admits up to")
  })

  it.effect("the readings read each login at most once each READ_EVERY_MS and drop a login that is gone", () =>
    Effect.gen(function* () {
      const reads = yield* Ref.make<ReadonlyArray<string>>([])
      const labels = yield* Ref.make<ReadonlyArray<string>>(["a", "b"])
      const kept = yield* readings({ labels: Ref.get(labels), read: (label) => Effect.as(Ref.update(reads, (all) => [...all, label]), LoginRead.cases.NotRead.make({ failure: "unknown" })) })
      yield* kept.refresh
      yield* kept.refresh
      expect(yield* Ref.get(reads)).toEqual(["a", "b"])
      yield* Ref.set(labels, ["b"])
      yield* kept.refresh
      expect((yield* kept.seen).map((each) => each.label)).toEqual(["b"])
    }))
})