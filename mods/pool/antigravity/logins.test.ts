// What an agy login admits now, from its `agy usage --json` readings and the
// tokens it spent: up to sixteen starts at once under its pace line while a
// start's worth is unknown (the owner's word, Dec 25: the base is sixteen),
// between reads too, as many as fit once the rows tell it, none on any other hold.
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
import { SHORT_5H } from "../pace.ts"
import { lineOf } from "../weekly-pace.ts"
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

/** A reading at `at` with fixed reset times, in points of the window. */
const windowsAt = (seen: LoginSeen, at: number, used7: number, used5: number, reset7 = WEEK_RESET, reset5 = T0 + 4 * HOUR) =>
  afterRead(seen, at, LoginRead.cases.Read.make({ windows: [
    { group: "gemini", label: "Gemini Models", span: "7d", used: used7 / 100, resetAt: reset7 },
    { group: "gemini", label: "Gemini Models", span: "5h", used: used5 / 100, resetAt: reset5 },
  ] }))

/** One turn's spend on the login `main` at `at`. */
const spendAt = (id: string, at: number): Spend => ({ id, provider: PROVIDER.id, account: AccountId.make("main"), family: FAMILY, at, tokens: TURN })

/** A login whose rate is known: `turns` read intervals of one turn each, then `extra` turns kept after the last read; a start is ten turns. */
const priced = (base7: number, base5: number, per7: number, per5: number, turns: number, extra: number, reset7 = WEEK_RESET, reset5 = T0 + 4 * HOUR) => {
  let seen = windowsAt(fresh(), T0, base7, base5, reset7, reset5)
  const spends: Array<Spend> = []
  for (let n = 1; n <= turns + extra; n++) {
    spends.push(spendAt(`turn-${n}`, T0 + n * READ_EVERY_MS - MINUTE))
    if (n <= turns) seen = windowsAt(seen, T0 + n * READ_EVERY_MS, base7 + n * per7, base5 + n * per5, reset7, reset5)
  }
  let lastAt = turns * READ_EVERY_MS
  if (extra > 0) lastAt = (turns + extra) * READ_EVERY_MS - MINUTE
  return { seen, spends, now: T0 + lastAt + 1 }
}

/** A login under its line with no rate learned yet: one read, `extra` turns kept since it. */
const unrated = (used7: number, used5: number, extra: number, reset7 = WEEK_RESET, reset5 = T0 + 4 * HOUR) => ({
  seen: windowsAt(fresh(), T0, used7, used5, reset7, reset5),
  spends: Array.from({ length: extra }, (_, n) => spendAt(`turn-${n + 1}`, T0 + (n + 1) * MINUTE)),
  now: T0 + (extra + 1) * MINUTE + 1,
})

/** A seeded generator, the same states on every run. */
const seeded = (seed: number) => {
  let state = seed
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

/**
 * The ten-line reference: a window under its line admits the base sixteen while a start's worth is unknown, and
 * `floor((line - used) / worth)` once it is known; at or over its line it admits none; the login admits the least of
 * its two Gemini windows. This is the quota's own number; the code's width must equal it in every state.
 */
const reference = (state: { readonly used7: number; readonly used5: number; readonly worth7: Option.Option<number>; readonly worth5: Option.Option<number>; readonly now: number; readonly reset7: number }) => {
  const line5 = SHORT_5H * 100
  const line7 = lineOf(state.reset7, state.now) * 100
  const one = (used: number, line: number, worth: Option.Option<number>) => {
    if (used >= line) return 0
    return Option.match(worth, {
      onNone: () => PROVIDER.admission.unrated!,
      onSome: (rate) => Math.max(Math.floor((line - used) / rate), 0),
    })
  }
  return Math.min(one(state.used5, line5, state.worth5), one(state.used7, line7, state.worth7))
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

  test("read, under its line, a start's worth unknown: up to sixteen at once", () => {
    expect(loginWidth({ seen: readAt(fresh(), T0, 30, 10), spends: [], start: {}, now: T0 }).width).toBe(16)
  })

  test("over its weekly line: none", () => {
    expect(loginWidth({ seen: readAt(fresh(), T0, 70, 10), spends: [], start: SESSION, now: T0 }).width).toBe(0)
  })

  test("a reading older than its window allows, with no failed read since: held stale, none", () => {
    expect(loginWidth({ seen: readAt(fresh(), T0, 30, 10), spends: [], start: {}, now: T0 + 2 * HOUR }).width).toBe(0)
  })

  test("q339: a login whose last read failed keeps sending on its last reading, however old", () => {
    const failed = afterRead(readAt(fresh(), T0, 30, 10), T0 + MINUTE, LoginRead.cases.NotRead.make({ why: "fetch failed" }))
    for (const age of [40 * MINUTE, 2 * HOUR, 3 * DAY - 4 * HOUR]) {
      const width = loginWidth({ seen: failed, spends: [], start: {}, now: T0 + age })
      expect(width.width).toBe(16)
      expect(width.text).toContain("its last read failed: on its last reading")
    }
  })

  test("the turns it spent tell what a start is worth: it widens to what fits under the line (the five hours' line is the pool's hold line, SHORT_5H)", () => {
    // A fake-agy turn worth 0.05 points of the week and 0.4 of the five hours; a start is ten turns.
    const widths = [0, 1, 2, 10].map((turns) => {
      const after = afterTurns(turns, 0.05, 0.4)
      return loginWidth({ ...after, start: SESSION }).width
    })
    expect(widths).toEqual([16, 16, 19, 18])
    // A turn ten times dearer: the five hours bind, at three starts under the pool's hold line.
    const dear = afterTurns(3, 0.2, 2)
    expect(loginWidth({ ...dear, start: SESSION }).width).toBe(3)
  })

  test("with no start's tokens known, the turns move where it stands but it stays at the base sixteen", () => {
    expect(loginWidth({ ...afterTurns(10, 0.05, 0.4), start: {} }).width).toBe(16)
  })

  test("owner's word (base sixteen): while a start's worth is unknown a login under its line admits sixteen starts, between reads too, and none on any other hold", () => {
    const turn = (n: number, at: number): Spend => ({ id: `turn-${n}`, provider: PROVIDER.id, account: AccountId.make("main"), family: FAMILY, at, tokens: TURN })
    const read0 = readAt(fresh(), T0, 30, 10)
    const read1 = readAt(read0, T0 + READ_EVERY_MS, 30.05, 10.4)
    const one = [turn(1, T0 + MINUTE)]
    const two = [...one, turn(2, T0 + READ_EVERY_MS + MINUTE)]
    // Read under its line, no turn kept: sixteen.
    expect(loginWidth({ seen: read0, spends: [], start: {}, now: T0 }).width).toBe(16)
    // A turn kept since that read: held for want of a rate, and still sixteen; its words say so.
    const gap1 = loginWidth({ seen: read0, spends: one, start: SESSION, now: T0 + 2 * MINUTE })
    expect(gap1.width).toBe(16)
    expect(gap1.text).toContain("5h:gemini admits up to 16 until a usage read gives a rate (no rate is known for Gemini yet")
    // A second turn kept after the next read: held for a range too wide to pace by, and still sixteen.
    const gap2 = loginWidth({ seen: read1, spends: two, start: SESSION, now: T0 + READ_EVERY_MS + 2 * MINUTE })
    expect(gap2.width).toBe(16)
    expect(gap2.text).toContain("admits up to 16 until a usage read gives a rate (its usage is only known to lie above")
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

  test("the admitted count follows the quota step by step: sixteen under the five-hour line while worth is unknown and none at or over it; a known worth gives what fits, 19 above sixteen and 12, 7, 1, 0 as the window fills", () => {
    const steps = [10, 40, 70, 89, 90, 100]
    expect(steps.map((used5) => loginWidth({ seen: windowsAt(fresh(), T0, 0, used5), spends: [], start: SESSION, now: T0 }).width)).toEqual([16, 16, 16, 16, 0, 0])
    const known = [10, 40, 60, 84, 86].map((base5) => loginWidth({ ...priced(10, base5, 0.02, 0.4, 2, 0, WEEK_RESET, T0 + 4 * HOUR), start: SESSION }).width)
    expect(known).toEqual([19, 12, 7, 1, 0])
  })

  test("the quota's width is the reference in every generated state, seeds 42 and 7: unknown worth gives the base sixteen under the line and none at or over it; known worth gives floor((line - used) / worth), above or below sixteen; a window reset recovers it without a new read", () => {
    expect(PROVIDER.admission.unrated).toBe(16)
    const counts = { unknown: 0, above: 0, below: 0, zero: 0 }
    for (const seed of [42, 7]) {
      const next = seeded(seed)
      // A state whose quotient falls on an integer boundary (within floating noise) is redrawn: the fit's upper
      // bound may sit a floating epsilon above the exact rate, and the law is about the count, not the epsilon.
      const near = (used: number, line: number, worth: number) => {
        const quotient = (line - used) / worth
        return quotient > 0 && Math.abs(quotient - Math.round(quotient)) < 1e-6
      }
      for (let i = 0; i < 160; i++) {
        while (true) {
          const base5 = Math.round(next() * 110)
          const base7 = Math.round(next() * 110)
          if (next() < 0.5) {
            const extra = Math.floor(next() * 3)
            const state = unrated(base7, base5, extra)
            const got = loginWidth({ ...state, start: SESSION }).width
            const want = reference({ used7: base7, used5: base5, now: state.now, reset7: WEEK_RESET, worth7: Option.none(), worth5: Option.none() })
            expect({ seed, i, kind: "unrated", got, want }).toEqual({ seed, i, kind: "unrated", got: want, want })
            counts.unknown += 1
            break
          }
          const per5 = [0.3, 0.7, 1.1, 2.3][Math.floor(next() * 4)]!
          const per7 = [0.2, 0.5, 0.9, 1.3][Math.floor(next() * 4)]!
          const turns = 2 + Math.floor(next() * 3)
          const extra = Math.floor(next() * 3)
          const state = priced(base7, base5, per7, per5, turns, extra)
          const total = turns + extra
          const used5 = base5 + total * per5
          const used7 = base7 + total * per7
          const line7 = lineOf(WEEK_RESET, state.now) * 100
          if (near(used5, SHORT_5H * 100, 10 * per5) || near(used7, line7, 10 * per7)) continue
          const got = loginWidth({ ...state, start: SESSION }).width
          const want = reference({ used7, used5, worth7: Option.some(10 * per7), worth5: Option.some(10 * per5), now: state.now, reset7: WEEK_RESET })
          expect({ seed, i, kind: "priced", got, want }).toEqual({ seed, i, kind: "priced", got: want, want })
          if (got > 16) counts.above += 1
          else if (got > 0) counts.below += 1
          else counts.zero += 1
          break
        }
      }
    }
    expect(counts.unknown).toBeGreaterThan(0)
    expect(counts.above).toBeGreaterThan(0)
    expect(counts.below).toBeGreaterThan(0)
    expect(counts.zero).toBeGreaterThan(0)
  })

  test("a window reset recovers the admitted count without a restart or a new read: unknown and known", () => {
    const reset5 = T0 + HOUR
    const waiting = unrated(30, 95, 0, WEEK_RESET, reset5)
    expect(loginWidth({ ...waiting, start: SESSION, now: reset5 - MINUTE }).width).toBe(0)
    expect(loginWidth({ ...waiting, start: SESSION, now: reset5 + MINUTE }).width).toBe(16)
    const known = priced(10, 95, 0.5, 0.4, 2, 0, WEEK_RESET, reset5)
    expect(loginWidth({ ...known, start: SESSION, now: reset5 - MINUTE }).width).toBe(0)
    const after = loginWidth({ ...known, start: SESSION, now: reset5 + MINUTE })
    expect(after.width).toBe(reference({ used7: 11, used5: 0, worth7: Option.some(5), worth5: Option.some(4), now: reset5 + MINUTE, reset7: WEEK_RESET }))
    expect(after.width).toBeGreaterThan(0)
  })

  test("the base sixteen reserves a running worker's slot, not its unspent points: with five points of room sixteen starts carry the five hours 59 points past its line before the next read (four carried it 11)", () => {
    // The fake agy turn is worth 0.4 points of the five hours (afterTurns above): a start of ten turns is 4 points.
    const startSeen = windowsAt(fresh(), T0, 30, 85)
    expect(loginWidth({ seen: startSeen, spends: [], start: SESSION, now: T0 }).width).toBe(16)
    const line = SHORT_5H * 100
    for (const [starts, over] of [[4, 11], [16, 59]] as const) {
      const spends = Array.from({ length: starts * 10 }, (_, n) => spendAt(`start-${n}`, T0 + n))
      // Their turns are kept before the next read, with no rate yet to price them: the width stays sixteen.
      expect(loginWidth({ seen: startSeen, spends, start: SESSION, now: T0 + 2 * MINUTE }).width).toBe(16)
      // The first usage read after them shows the five hours at 85 points plus four points a start.
      const meter = 85 + starts * 4
      const next = windowsAt(startSeen, T0 + READ_EVERY_MS, 30, meter)
      expect(loginWidth({ seen: next, spends, start: SESSION, now: T0 + READ_EVERY_MS + 1 }).width).toBe(0)
      expect(Math.max(0, meter - line)).toBe(over)
    }
  })

  test("when a start's worth is unknown: a new or restarted login learns it from two read intervals with a turn each (about ten minutes at READ_EVERY_MS); a new week keeps it", () => {
    const freshSeen = windowsAt(fresh(), T0, 30, 10)
    expect(loginWidth({ seen: freshSeen, spends: [], start: SESSION, now: T0 }).width).toBe(16)
    const one = [spendAt("t1", T0 + MINUTE)]
    const read1 = windowsAt(freshSeen, T0 + READ_EVERY_MS, 30.05, 10.4)
    expect(loginWidth({ seen: read1, spends: one, start: SESSION, now: T0 + READ_EVERY_MS + 1 }).width).toBe(16)
    const two = [...one, spendAt("t2", T0 + READ_EVERY_MS + MINUTE)]
    const read2 = windowsAt(read1, T0 + 2 * READ_EVERY_MS, 30.1, 10.8)
    expect(loginWidth({ seen: read2, spends: two, start: SESSION, now: T0 + 2 * READ_EVERY_MS + 1 }).width).toBe(19)
    // A new week (the reset passes while the history is kept) does not forget the learned worth.
    const reset7 = T0 + 20 * MINUTE
    const weekly = priced(10, 50, 0.02, 0.4, 2, 0, reset7)
    const after = loginWidth({ ...weekly, start: SESSION, now: reset7 + 30 * MINUTE })
    expect(after.width).toBeGreaterThan(0)
    expect(after.text).not.toContain("admits up to")
  })

  it.effect("the readings read each login at most once each READ_EVERY_MS and drop a login that is gone", () =>
    Effect.gen(function* () {
      const reads = yield* Ref.make<ReadonlyArray<string>>([])
      const labels = yield* Ref.make<ReadonlyArray<string>>(["a", "b"])
      const kept = yield* readings({ labels: Ref.get(labels), read: (label) => Effect.as(Ref.update(reads, (all) => [...all, label]), LoginRead.cases.NotRead.make({ why: "test" })) })
      yield* kept.refresh
      yield* kept.refresh
      expect(yield* Ref.get(reads)).toEqual(["a", "b"])
      yield* Ref.set(labels, ["b"])
      yield* kept.refresh
      expect((yield* kept.seen).map((each) => each.label)).toEqual(["b"])
    }))
})