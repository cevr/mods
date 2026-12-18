// The AccountPool aggregate's stories: a request is placed on the run's pin,
// the account its cache is on, or the best account; a reading or a refusal
// holds an account, a step counts on its account, a run ends, a restored pool
// keeps each cache where it was, and the ledger forgets what has expired.
import { describe, expect, test } from "bun:test"
import { it } from "effect-bun-test"
import { Effect, Option, Schema } from "effect"
import * as Story from "@dotfiles/decider/story"
import {
  AccountPool,
  AccountsHeld,
  ClearHold,
  heldMessage,
  HoldCleared,
  LedgerPruned,
  ListLogins,
  LoginsListed,
  ModelRefused,
  NoAccount,
  PlaceRequest,
  PruneLedger,
  ReadingTaken,
  RecordStep,
  RefuseRequest,
  ReleaseRun,
  RequestPlaced,
  RequestRefused,
  restored,
  RunReleased,
  StepRecorded,
  TakeReading,
  type Event,
  type LedgerState,
} from "./account-pool.ts"
import { CACHE_LIFE_MS, DEFAULT_HOLD_MS, DEFAULT_RULES, PIN_IDLE_MS, WINDOW_MS, type RequestKind } from "./accounts.ts"
import { dispatchPace, eligibleFor } from "./pace.ts"
import { Hold, spentWindowCause } from "./hold.ts"
import { MODEL_REFUSAL_MS, type QuotaReading } from "./quota.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const T0 = 1_800_000_000_000

const story = Story.make(AccountPool(DEFAULT_RULES))
const run = (...steps: Parameters<typeof story>) => Effect.runPromise(story(...steps))
const recorded = Story.then
/** A pool whose caches live an hour, as Claude's do when `bun run daily` asks for it. */
const hourStory = Story.make(AccountPool({ cacheLifeMs: HOUR }))

const accounts = (...credentials: ReadonlyArray<string>) => Story.given(LoginsListed.make({ credentials }))
const reading = (fields: Partial<QuotaReading> = {}): QuotaReading => ({ at: T0, windows: [], ...fields })

/** Place a request of `sessionID` and assert the account it goes out on, at `at`. */
const placed = (sessionID: string, credentialID: string, at: number, kind: RequestKind = "primary", admitted: { readonly eligible?: ReadonlyArray<string>; readonly paced?: ReadonlyArray<string> } = {}) =>
  [
    Story.when(PlaceRequest.make({ sessionID, kind, ...admitted })),
    Story.then(RequestPlaced.make({ sessionID, kind, credentialID, at })),
  ] as const

/** Take a reading that sets no hold and keeps windows it cannot speak to (`taken`, carryOver's), and the events it brings after. */
const readAs = (credentialID: string, value: QuotaReading, taken: QuotaReading, ...after: ReadonlyArray<Event>) =>
  [Story.when(TakeReading.make({ credentialID, reading: value })), Story.then<Event>(ReadingTaken.make({ credentialID, reading: taken }), ...after)] as const
/** Take a reading that sets no hold, and the events it brings after (a hold it lifts). */
const read = (credentialID: string, value: QuotaReading, ...after: ReadonlyArray<Event>) => readAs(credentialID, value, value, ...after)

/** Record a priced step of `sessionID` on `credentialID`. */
const stepped = (sessionID: string, credentialID: string, cost: number, at: number) =>
  [
    Story.when(RecordStep.make({ sessionID, cost })),
    Story.then(StepRecorded.make({ step: { at, sessionID, credentialID, cost } })),
  ] as const

const released = (sessionID: string) =>
  [Story.when(ReleaseRun.make({ sessionID })), Story.then(RunReleased.make({ sessionID }))] as const

describe("the pool's accounts", () => {
  test("are the logins as listed, recorded only when they change", () =>
    run(
      Story.clock(T0),
      Story.when(ListLogins.make({ credentials: ["a", "b"] })),
      Story.then(LoginsListed.make({ credentials: ["a", "b"] })),
      Story.when(ListLogins.make({ credentials: ["a", "b"] })),
      Story.then(),
      Story.when(ListLogins.make({ credentials: ["b"] })),
      Story.then(LoginsListed.make({ credentials: ["b"] })),
    ))

  test("a pool with no login refuses to place a request", () =>
    run(
      Story.clock(T0),
      Story.when(PlaceRequest.make({ sessionID: "s1", kind: "primary" })),
      Story.rejected(new NoAccount({ sessionID: "s1", kind: "primary" })),
    ))
})

describe("a request is placed", () => {
  test("a held account is skipped by a new placement", () => {
    const refusal = reading({ refusal: { kind: "rate-limit", until: T0 + 30_000 } })
    return run(
      accounts("a", "b"),
      Story.clock(T0),
      Story.when(TakeReading.make({ credentialID: "a", reading: refusal })),
      Story.then(
        ReadingTaken.make({ credentialID: "a", reading: refusal, hold: { kind: "rate-limit", until: T0 + 30_000, at: T0, refusedUntil: T0 + 30_000, cause: "its reading" } }),
      ),
      ...placed("s1", "b", T0),
    )
  })

  test("every account held refuses the request, a run's own too, naming when the first opens", () => {
    const held = (credentialID: string, until: number) => [
      Story.given(
        ReadingTaken.make({ credentialID, reading: reading({ refusal: { kind: "rate-limit", until } }), hold: { kind: "rate-limit", until, at: T0, refusedUntil: until } }),
      ),
    ]
    return run(
      accounts("a", "b"),
      Story.clock(T0),
      ...placed("s1", "a", T0),
      ...held("a", T0 + HOUR),
      ...placed("s1", "b", T0),
      ...held("b", T0 + 30 * MINUTE),
      Story.when(PlaceRequest.make({ sessionID: "s1", kind: "primary" })),
      Story.rejected(new AccountsHeld({ sessionID: "s1", kind: "primary", retryAt: T0 + 30 * MINUTE, signIn: [] })),
      Story.when(PlaceRequest.make({ sessionID: "s2", kind: "title" })),
      Story.rejected(new AccountsHeld({ sessionID: "s2", kind: "title", retryAt: T0 + 30 * MINUTE, signIn: [] })),
      // Once the first hold ends, the request goes out there.
      Story.clock(T0 + 30 * MINUTE),
      ...placed("s1", "b", T0 + 30 * MINUTE),
    )
  })

  test("a compaction stays on the login its cache lives on while that login is not held, even one the admission leaves out", () => {
    return run(
      accounts("a", "b"),
      Story.clock(T0),
      ...placed("s1", "a", T0),
      ...released("s1"),
      // The pace leaves "a" out of new work: the conversation moves, but its summary is read on the warm cache first.
      ...placed("s1", "a", T0, "compaction", { eligible: ["b"] }),
      ...placed("s1", "b", T0, "primary", { eligible: ["b"] }),
      // Held, the login serves nothing: the compaction goes where the request would.
      Story.given(
        ReadingTaken.make({ credentialID: "b", reading: reading({ refusal: { kind: "rate-limit", until: T0 + HOUR } }), hold: { kind: "rate-limit", until: T0 + HOUR, at: T0, refusedUntil: T0 + HOUR } }),
      ),
      ...placed("s1", "a", T0, "compaction", { eligible: ["a"] }),
    )
  })

  test("every account held for a new sign-in refuses the request naming them and a time to recheck", () => {
    const held = (credentialID: string, kind: "signin" | "rate-limit", until: number) => [
      Story.given(ReadingTaken.make({ credentialID, reading: reading({ refusal: { kind, until } }), hold: { kind, until, at: T0 } })),
    ]
    return run(
      accounts("b", "a"),
      Story.clock(T0),
      ...held("a", "signin", T0 + 30 * MINUTE),
      ...held("b", "rate-limit", T0 + 10 * MINUTE),
      // One account opens by itself: the pool names when.
      Story.when(PlaceRequest.make({ sessionID: "s1", kind: "primary" })),
      Story.rejected(new AccountsHeld({ sessionID: "s1", kind: "primary", retryAt: T0 + 10 * MINUTE, signIn: [] })),
      // Both need a sign-in: the pool names them.
      ...held("b", "signin", T0 + 30 * MINUTE),
      Story.when(PlaceRequest.make({ sessionID: "s1", kind: "primary" })),
      Story.rejected(new AccountsHeld({ sessionID: "s1", kind: "primary", retryAt: T0 + 30 * MINUTE, signIn: ["a", "b"] })),
    )
  })

  test("a held pool's message names the sign-in when every account needs one, else when the first opens", () => {
    expect(heldMessage(new AccountsHeld({ sessionID: "s1", kind: "primary", retryAt: T0, signIn: ["store:alpha", "store:beta"] }))).toBe(
      "dotfiles-opencode.pool: every pool account needs a new sign-in. Sign in to them again; it may go again at Jan 15, 2027, 3:00:00 AM EST if a login is signed in.",
    )
    // With the line that renews it, the letter is that line; neither names a login.
    expect(heldMessage(new AccountsHeld({ sessionID: "s1", kind: "primary", retryAt: T0, signIn: ["store:alpha"], renew: "the Claude sign-in on workbox must be renewed: opencode auth login" }))).toBe(
      "dotfiles-opencode.pool: the request is held: the Claude sign-in on workbox must be renewed: opencode auth login; it may go again at Jan 15, 2027, 3:00:00 AM EST if a login is signed in.",
    )
    expect(heldMessage(new AccountsHeld({ sessionID: "s1", kind: "primary", retryAt: T0, signIn: [] }))).toBe(
      "dotfiles-opencode.pool: all pool accounts are held; it may go again at Jan 15, 2027, 3:00:00 AM EST",
    )
  })

  test("a run keeps its account for every request, even when another ranks better", () =>
    run(
      accounts("a", "b"),
      Story.clock(T0),
      ...placed("s1", "a", T0),
      ...stepped("s1", "a", 5, T0),
      ...placed("s2", "b", T0),
      ...stepped("s2", "b", 0.1, T0),
      // A new run goes to b now: a carries s1's $5 and s1 itself.
      ...placed("s9", "b", T0),
      ...placed("s1", "a", T0),
      ...placed("s1", "a", T0, "title"),
    ))

  test("a run leaves its account only when the account is held, and keeps its new pin after", () => {
    const refusal = reading({ refusal: { kind: "usage-limit", until: T0 + 20 * MINUTE } })
    return run(
      accounts("a", "b"),
      Story.clock(T0),
      ...placed("s1", "a", T0),
      Story.when(TakeReading.make({ credentialID: "a", reading: refusal })),
      Story.then(
        ReadingTaken.make({ credentialID: "a", reading: refusal, hold: { kind: "usage-limit", until: T0 + 20 * MINUTE, at: T0, refusedUntil: T0 + 20 * MINUTE, cause: "its reading" } }),
      ),
      ...placed("s1", "b", T0),
      Story.clock(T0 + 21 * MINUTE),
      ...placed("s1", "b", T0 + 21 * MINUTE),
      // a's hold has ended: a new run goes there, where no other run is.
      ...placed("s2", "a", T0 + 21 * MINUTE),
    )
  })

  test("a run that ended is placed afresh, near its cache while it lives", () =>
    run(
      accounts("a", "b"),
      Story.clock(T0),
      ...placed("s1", "a", T0),
      ...placed("s2", "b", T0),
      ...placed("s3", "a", T0),
      ...released("s1"),
      // a carries s3, b carries s2: a tie, and s1's cache is on a.
      ...placed("s1", "a", T0),
      ...stepped("s3", "a", 1, T0),
      // a now scores 2 (s3 live, one mean session of load), b 1: s1 stays by its cache.
      ...placed("s1", "a", T0),
      ...released("s1"),
      Story.clock(T0 + CACHE_LIFE_MS),
      // Its cache gone, s1 goes to the lower score.
      ...placed("s1", "b", T0 + CACHE_LIFE_MS),
    ))

  test("a pin of a run that stopped without going idle expires", () =>
    run(
      accounts("a", "b"),
      Story.clock(T0),
      ...placed("s1", "a", T0),
      ...read("b", reading({ windows: [{ name: "7d", utilization: 0.2, resetAt: T0 + 5 * HOUR }] })),
      ...read("a", reading({ windows: [{ name: "7d", utilization: 0.2, resetAt: T0 + 50 * HOUR }] })),
      Story.clock(T0 + PIN_IDLE_MS),
      ...placed("s1", "b", T0 + PIN_IDLE_MS),
    ))

  // The run's pin lapses at PIN_IDLE_MS, the cache's mark does not: a session back 30.5 minutes into an hour's cache
  // goes where its cache is, though another week would take it (the daily riff, 2026-12-18).
  it.effect("a pin that lapsed inside its cache's hour leaves the session on the login its cache lives on", () =>
    hourStory(
      accounts("a", "b"),
      Story.clock(T0),
      ...placed("s1", "a", T0),
      ...read("b", reading({ windows: [{ name: "7d", utilization: 0.2, resetAt: T0 + 5 * HOUR }] })),
      ...read("a", reading({ windows: [{ name: "7d", utilization: 0.2, resetAt: T0 + 50 * HOUR }] })),
      Story.clock(T0 + PIN_IDLE_MS + 30_000),
      Story.when(PruneLedger.make({})),
      recorded(LedgerPruned.make({ steps: [], holds: [], runs: ["s1"], caches: [] })),
      ...placed("s1", "a", T0 + PIN_IDLE_MS + 30_000),
      Story.clock(T0 + 2 * HOUR),
      ...placed("s1", "b", T0 + 2 * HOUR),
    ))

  // Spend-evenly placement (placement.ts `expiring`) moves only what placement places: a run's pin and a live cache stay.
  test("a run bound to an account stays mid-turn when another week would expire more unused; its next run after the cache goes there", () =>
    run(
      accounts("a", "b"),
      Story.clock(T0),
      ...read("a", reading({ windows: [{ name: "7d", utilization: 0.2, resetAt: T0 + 20 * HOUR }] })),
      ...read("b", reading({ windows: [{ name: "7d", utilization: 0.2, resetAt: T0 + 150 * HOUR }] })),
      ...placed("s1", "a", T0),
      // b's week now would expire more unused than a's: new work goes to b.
      ...read("a", reading({ windows: [{ name: "7d", utilization: 0.9, resetAt: T0 + 20 * HOUR }] })),
      ...read("b", reading({ windows: [{ name: "7d", utilization: 0.1, resetAt: T0 + 30 * HOUR }] })),
      ...placed("s2", "b", T0),
      // s1's turn goes on: each of its requests stays on a.
      ...placed("s1", "a", T0),
      ...placed("s1", "a", T0, "title"),
      ...released("s1"),
      // Its turn over, its next run stays on a while its cache lives there.
      ...placed("s1", "a", T0),
      ...released("s1"),
      // Once the cache is gone, its next run goes where the week would expire most unused.
      Story.clock(T0 + CACHE_LIFE_MS),
      ...placed("s1", "b", T0 + CACHE_LIFE_MS),
    ))

  test("a week at 95% to 99% that resets soonest still takes new work; at the week's 99% hold line it takes none", () => {
    const week = (utilization: number, hours: number) => reading({ windows: [{ name: "7d", utilization, resetAt: T0 + hours * HOUR }] })
    // The pace's own rule (pace.ts eligibleFor) names who may take the run; placement orders those.
    const admitted = (a: number) =>
      eligibleFor(
        [
          { credentialID: "a", live: 0, load: 0, noRoom: false, reading: week(a, 2) },
          { credentialID: "b", live: 0, load: 0, noRoom: false, reading: week(0.1, 150) },
        ],
        T0,
      ).map((account) => account.credentialID)
    expect(admitted(0.97)).toEqual(["a", "b"])
    expect(admitted(0.99)).toEqual(["b"])
    return run(
      accounts("a", "b"),
      Story.clock(T0),
      ...read("b", week(0.1, 150)),
      ...read("a", week(0.97, 2)),
      Story.when(PlaceRequest.make({ sessionID: "s1", kind: "primary", eligible: admitted(0.97) })),
      recorded(RequestPlaced.make({ sessionID: "s1", kind: "primary", credentialID: "a", at: T0 })),
      ...read("a", week(0.99, 2)),
      Story.when(PlaceRequest.make({ sessionID: "s2", kind: "primary", eligible: admitted(0.99) })),
      recorded(RequestPlaced.make({ sessionID: "s2", kind: "primary", credentialID: "b", at: T0 })),
    )
  })

  test("the soonest weekly reset wins between fresh accounts", () =>
    run(
      accounts("a", "b"),
      Story.clock(T0),
      ...read("a", reading({ windows: [{ name: "7d", utilization: 0.3, resetAt: T0 + 100 * HOUR }] })),
      ...read("b", reading({ windows: [{ name: "7d", utilization: 0.6, resetAt: T0 + 10 * HOUR }] })),
      ...placed("s1", "b", T0),
    ))

  test("a window that has reset counts as empty", () =>
    run(
      accounts("a", "b"),
      Story.clock(T0),
      ...read("a", reading({ windows: [{ name: "5h", utilization: 0.95, resetAt: T0 + HOUR }] })),
      // a is at its share of the 5-hour window: it goes after b.
      ...placed("s1", "b", T0),
      Story.clock(T0 + HOUR),
      // The window has reset: a has room, and no run, so it goes before b.
      ...placed("s2", "a", T0 + HOUR),
    ))
})

describe("a session's cache keeps its account", () => {
  /** A priced step already taken: the session's cache is on `credentialID` from `at`, with no run. */
  const took = (sessionID: string, credentialID: string, cost: number, at: number): Event =>
    StepRecorded.make({ step: { at, sessionID, credentialID, cost } })

  test("while it lives, a new run stays on the cache's account, however much better another scores", () =>
    run(
      accounts("a", "b"),
      Story.given(
        took("s1", "a", 5, T0),
        RequestPlaced.make({ sessionID: "s2", kind: "primary", credentialID: "a", at: T0 }),
        RequestPlaced.make({ sessionID: "s3", kind: "primary", credentialID: "a", at: T0 }),
        took("s4", "b", 1, T0),
      ),
      Story.clock(T0 + MINUTE),
      // A unit is $3: a scores 5/3 + 2 live, b 1/3 + 1 live, more than a session apart; s1's cache is on a.
      ...placed("s1", "a", T0 + MINUTE),
    ))

  test("a fork with no cache of its own goes where its source's cache lives, then by load once that is gone", () =>
    run(
      accounts("a", "b"),
      Story.given(took("s1", "a", 5, T0), took("s2", "b", 1, T0)),
      Story.clock(T0 + MINUTE),
      // b scores better, but the fork reads s1's cache, which is on a.
      Story.when(PlaceRequest.make({ sessionID: "fork", kind: "primary", cacheOf: "s1" })),
      Story.then(RequestPlaced.make({ sessionID: "fork", kind: "primary", credentialID: "a", at: T0 + MINUTE })),
      ...released("fork"),
      // Its own cache, now on a, comes before the source's.
      Story.when(PlaceRequest.make({ sessionID: "fork", kind: "primary", cacheOf: "s2" })),
      Story.then(RequestPlaced.make({ sessionID: "fork", kind: "primary", credentialID: "a", at: T0 + MINUTE })),
      // A fork of a session whose cache is gone is placed by load.
      Story.clock(T0 + MINUTE + CACHE_LIFE_MS),
      Story.when(PlaceRequest.make({ sessionID: "fork2", kind: "primary", cacheOf: "s1" })),
      Story.then(RequestPlaced.make({ sessionID: "fork2", kind: "primary", credentialID: "b", at: T0 + MINUTE + CACHE_LIFE_MS })),
    ))

  test("for the pool's cache life, then the run is placed by load", () =>
    Effect.runPromise(
      hourStory(
        accounts("a", "b"),
        Story.given(took("s1", "a", 5, T0), took("s2", "b", 1, T0)),
        // Half an hour on, past Anthropic's default 5 minutes: s1's cache still lives on a, and b scores better.
        Story.clock(T0 + 30 * MINUTE),
        ...placed("s1", "a", T0 + 30 * MINUTE),
        ...released("s1"),
        // An hour after its last request the cache is gone: s1 goes where the load is lower.
        Story.clock(T0 + 90 * MINUTE),
        ...placed("s1", "b", T0 + 90 * MINUTE),
      ),
    ))

  test("it leaves an account that is held", () => {
    const refusal = reading({ refusal: { kind: "rate-limit", until: T0 + HOUR } })
    return run(
      accounts("a", "b"),
      Story.given(took("s1", "a", 1, T0)),
      Story.clock(T0 + MINUTE),
      Story.when(TakeReading.make({ credentialID: "a", reading: refusal })),
      Story.then(ReadingTaken.make({ credentialID: "a", reading: refusal, hold: { kind: "rate-limit", until: T0 + HOUR, at: T0 + MINUTE, refusedUntil: T0 + HOUR, cause: "its reading" } })),
      ...placed("s1", "b", T0 + MINUTE),
    )
  })

  // The law (the daily riff 2026-12-14): a session whose cache lives on a login under 85% of its limits keeps that
  // login while the cache lives, though the pace leaves the login out of new work past its even line; mid-lifetime
  // moves (a login at half its week left for one at a third) wrote the whole prompt again. Only the pace yields: a
  // refusal, a hold or a spent window still moves it, and so does a login at 85% or more.
  test("it stays on a login under 85% that the pace alone leaves out of new work, and leaves one at 85%", () => {
    const now = T0 + MINUTE
    const week = (used: number) => ({ name: "7d", utilization: used, resetAt: now + 6 * 24 * HOUR })
    const short = { name: "5h", utilization: 0.1, resetAt: now + HOUR }
    const warm = (used: number) => ({ credentialID: "a", live: 0, load: 0, noRoom: false, reading: reading({ at: now, windows: [short, week(used)] }) })
    // b reports no week: past its even line, the pace sends new work only there.
    const weekless = { credentialID: "b", live: 0, load: 0, noRoom: false, reading: reading({ at: now, windows: [short], absent: [{ name: "7d", at: now }] }) }
    const half = dispatchPace([warm(0.5), weekless], now, {}, 0.01)
    expect(half).toMatchObject({ ok: true, eligible: ["b"], paced: ["a"] })
    const near = dispatchPace([warm(0.86), weekless], now, {}, 0.01)
    expect(near).toMatchObject({ ok: true, eligible: ["b"], paced: ["a"] })
    const admitted = (pace: typeof half) => ({ eligible: pace.eligible ?? [], paced: pace.paced ?? [] })
    return run(
      accounts("a", "b"),
      Story.given(took("s1", "a", 1, T0), took("s2", "a", 1, T0), took("s3", "a", 1, T0)),
      Story.clock(now),
      ...read("a", warm(0.5).reading),
      ...read("b", weekless.reading),
      ...placed("s1", "a", now, "primary", admitted(half)),
      ...read("a", warm(0.86).reading),
      ...placed("s2", "b", now, "primary", admitted(near)),
      ...read("a", warm(0.5).reading),
      // Left out for a hard reason (no pace named it), the warm login gives way.
      ...placed("s3", "b", now, "primary", { eligible: ["b"] }),
    )
  })

  test("it stays on an account at its share while the account is not held, wherever else has room", () => {
    const full = reading({ windows: [{ name: "5h", utilization: 0.95, resetAt: T0 + HOUR }] })
    return run(
      accounts("a", "b", "c"),
      Story.given(took("s1", "a", 1, T0), took("s2", "a", 1, T0)),
      Story.clock(T0 + MINUTE),
      ...read("a", full),
      ...read("b", full),
      ...read("c", full),
      // Every account is at its share: s1 stays where its cache is.
      ...placed("s1", "a", T0 + MINUTE),
      ...released("s1"),
      ...read("c", reading({ windows: [{ name: "5h", utilization: 0.1, resetAt: T0 + HOUR }] })),
      // c has room again, but a still serves: s2 stays with its cache rather than write it all again on c.
      ...placed("s2", "a", T0 + MINUTE),
      ...released("s2"),
      // A run whose cache is gone goes where there is room.
      Story.clock(T0 + MINUTE + CACHE_LIFE_MS),
      ...placed("s3", "c", T0 + MINUTE + CACHE_LIFE_MS),
    )
  })
})

describe("a session whose agent keeps a shorter cache lifetime than the provider's", () => {
  const ROLE = 5 * MINUTE
  /** A role's request at `at`, placed on `credentialID`, writing its cache for `lifeMs`, `outlived` once the session outlived its own. */
  const role = (credentialID: string, at: number, lifeMs: number, outlived = false) =>
    [
      Story.clock(at),
      Story.when(PlaceRequest.make({ sessionID: "s1", kind: "primary", cacheLifeMs: ROLE })),
      Story.then(
        RequestPlaced.make({
          sessionID: "s1",
          kind: "primary",
          credentialID,
          at,
          cacheLifeMs: lifeMs,
          ...(outlived ? { outlived: true } : {}),
        }),
      ),
    ] as const
  /** The step that request ended with, refreshing its cache for the same lifetime. */
  const roleStep = (credentialID: string, at: number, lifeMs: number, outlived = false) =>
    [
      Story.when(RecordStep.make({ sessionID: "s1", cost: 0 })),
      Story.then(
        StepRecorded.make({
          step: { at, sessionID: "s1", credentialID, cost: 0 },
          cacheLifeMs: lifeMs,
          ...(outlived ? { outlived: true } : {}),
        }),
      ),
      ...released("s1"),
    ] as const

  test("keeps its own while it comes back within it, and the provider's from the request that outlived it", () =>
    Effect.runPromise(
      hourStory(
        accounts("a", "b"),
        Story.given(StepRecorded.make({ step: { at: T0, sessionID: "s2", credentialID: "b", cost: 0 } })),
        ...role("a", T0, ROLE),
        ...roleStep("a", T0, ROLE),
        // Back within its five minutes.
        ...role("a", T0 + 4 * MINUTE, ROLE),
        ...roleStep("a", T0 + 4 * MINUTE, ROLE),
        // Back twenty minutes on: the cache had expired, so load places it (b has s2 live, a none), and the
        // prompt it writes again anyway is written for the hour.
        ...role("a", T0 + 24 * MINUTE, HOUR, true),
        ...roleStep("a", T0 + 24 * MINUTE, HOUR, true),
        // The request after reads it at the same hour: a lifetime that changed would read none of it.
        ...role("a", T0 + 25 * MINUTE, HOUR, true),
        ...roleStep("a", T0 + 25 * MINUTE, HOUR, true),
        // And the hour keeps it on its cache's account, though b scores better now.
        Story.given(StepRecorded.make({ step: { at: T0 + 25 * MINUTE, sessionID: "s9", credentialID: "a", cost: 10 } })),
        ...role("a", T0 + 70 * MINUTE, HOUR, true),
        ...roleStep("a", T0 + 70 * MINUTE, HOUR, true),
        // An hour without a request: the mark is gone, and the session starts over at its own lifetime, placed by load.
        ...role("b", T0 + 130 * MINUTE, ROLE),
      ),
    ))

  test("of the provider's default never outlives it: nothing is longer to give", () =>
    run(
      accounts("a"),
      ...role("a", T0, ROLE),
      ...role("a", T0 + 30 * MINUTE, ROLE),
      ...role("a", T0 + 31 * MINUTE, ROLE),
    ))

  test("has its mark kept for the provider's lifetime, though its cache no longer holds the session", () =>
    Effect.runPromise(
      hourStory(
        accounts("a"),
        ...role("a", T0, ROLE),
        Story.clock(T0 + ROLE),
        Story.when(PruneLedger.make({})),
        Story.then(),
        Story.clock(T0 + PIN_IDLE_MS),
        Story.when(PruneLedger.make({})),
        Story.then(LedgerPruned.make({ steps: [], holds: [], runs: ["s1"], caches: [] })),
        Story.clock(T0 + HOUR),
        Story.when(PruneLedger.make({})),
        Story.then(LedgerPruned.make({ steps: [], holds: [], runs: [], caches: [{ sessionID: "s1", at: T0 }] })),
      ),
    ))
})

describe("a restored pool", () => {
  const ledger: LedgerState = {
    holds: {},
    readings: {},
    steps: [
      { at: T0, sessionID: "s1", credentialID: "a", cost: 5 },
      { at: T0, sessionID: "s2", credentialID: "b", cost: 1 },
    ],
    recent: { s1: { credentialID: "a", at: T0 }, s2: { credentialID: "b", at: T0 } },
  }
  const restoredStory = Story.make({ ...AccountPool(DEFAULT_RULES), initial: restored(ledger) })

  test("keeps a session on the account its cache is on while it lives", () =>
    Effect.runPromise(
      restoredStory(
        accounts("a", "b"),
        Story.clock(T0 + MINUTE),
        // b scores better (1/3 + s2's cache against 5/3), but s1's cache is on a.
        ...placed("s1", "a", T0 + MINUTE),
      ),
    ))

  test("drops a cache that no longer lives at its first prune, and places that session by load", () =>
    Effect.runPromise(
      restoredStory(
        accounts("a", "b"),
        Story.clock(T0 + CACHE_LIFE_MS),
        Story.when(PruneLedger.make({})),
        Story.then(LedgerPruned.make({ steps: [], holds: [], runs: [], caches: [{ sessionID: "s1", at: T0 }, { sessionID: "s2", at: T0 }] })),
        ...placed("s1", "b", T0 + CACHE_LIFE_MS),
      ),
    ))
})

/** A hold that waits out a spent window names it and its reset (hold.ts `spentWindowCause`). */
const spent = (name: string, resetAt: number) => ({ window: { name, resetAt }, cause: spentWindowCause({ name, resetAt }, Option.none()) })

describe("an account is held", () => {
  test("by a plan-limit refusal until its window resets, then freed", () => {
    const reset = T0 + 3 * HOUR
    const refusal = reading({
      status: "rejected",
      windows: [{ name: "5h", utilization: 1, resetAt: reset }],
      refusal: { kind: "usage-limit", until: reset },
    })
    return run(
      accounts("a", "b"),
      Story.clock(T0),
      Story.when(TakeReading.make({ credentialID: "a", reading: refusal })),
      Story.then(ReadingTaken.make({ credentialID: "a", reading: refusal, hold: { kind: "usage-limit", until: reset, at: T0, refusedUntil: reset, ...spent("5h", reset) } })),
      Story.clock(T0 + MINUTE),
      // Headers that carry no window keep the spent one, with its own reading time, until it resets.
      ...readAs("a", reading({ at: T0 + MINUTE, status: "allowed" }), reading({
        at: T0 + MINUTE, status: "allowed", windows: [{ name: "5h", utilization: 1, resetAt: reset, at: T0 }],
      })),
      Story.clock(reset - 1),
      ...placed("s1", "b", reset - 1),
      Story.clock(reset),
      ...placed("s2", "a", reset),
    )
  })

  test("by a window read as exhausted until it resets, with no refusal", () => {
    const exhausted = reading({ windows: [{ name: "7d", utilization: 1, resetAt: T0 + 40 * HOUR }] })
    return run(
      accounts("a", "b"),
      Story.clock(T0),
      Story.when(TakeReading.make({ credentialID: "a", reading: exhausted })),
      Story.then(
        ReadingTaken.make({ credentialID: "a", reading: exhausted, hold: { kind: "usage-limit", until: T0 + 40 * HOUR, at: T0, ...spent("7d", T0 + 40 * HOUR) } }),
      ),
      ...placed("s1", "b", T0),
    )
  })

  test("a longer window-derived hold cannot erase a confirmed refusal", () => {
    const reset = T0 + 2 * HOUR
    const refused = reading({ refusal: { kind: "rate-limit", until: reset } })
    const exhausted = reading({ at: T0 + MINUTE, windows: [{ name: "7d", utilization: 1, resetAt: T0 + 40 * HOUR }] })
    return run(
      accounts("a", "b"),
      Story.clock(T0),
      Story.when(TakeReading.make({ credentialID: "a", reading: refused })),
      recorded(ReadingTaken.make({ credentialID: "a", reading: refused, hold: { kind: "rate-limit", until: reset, at: T0, refusedUntil: reset, cause: "its reading" } })),
      Story.clock(T0 + MINUTE),
      Story.when(TakeReading.make({ credentialID: "a", reading: exhausted })),
      recorded(ReadingTaken.make({
        credentialID: "a", reading: exhausted,
        hold: { kind: "usage-limit", until: T0 + 40 * HOUR, at: T0 + MINUTE, refusedUntil: reset, ...spent("7d", T0 + 40 * HOUR) },
      })),
      Story.clock(reset - MINUTE),
      // The week the next readings report has room; the confirmed refusal still holds until its own end.
      ...read("a", reading({ at: reset - MINUTE, status: "allowed", windows: [{ name: "7d", utilization: 0.5, resetAt: T0 + 40 * HOUR }] })),
      ...placed("before", "b", reset - MINUTE),
      Story.clock(reset),
      ...read("a", reading({ at: reset, status: "allowed", windows: [{ name: "7d", utilization: 0.5, resetAt: T0 + 40 * HOUR }] }), HoldCleared.make({ credentialID: "a" })),
      ...placed("after", "a", reset),
    )
  })

  test("removing a spent 5h window shrinks a window-derived hold to the remaining spent week", () => {
    const shortReset = T0 + 5 * HOUR
    const weekReset = T0 + 2 * HOUR
    const bothSpent = reading({
      at: T0,
      windows: [
        { name: "5h", utilization: 1, resetAt: shortReset },
        { name: "7d", utilization: 1, resetAt: weekReset },
      ],
    })
    const removed = reading({
      at: T0 + MINUTE,
      windows: [{ name: "7d", utilization: 1, resetAt: weekReset }],
      absent: [{ name: "5h", at: T0 + MINUTE }],
    })
    return run(
      accounts("a", "b"),
      Story.clock(T0),
      Story.when(TakeReading.make({ credentialID: "a", reading: bothSpent })),
      recorded(ReadingTaken.make({ credentialID: "a", reading: bothSpent, hold: { kind: "usage-limit", until: shortReset, at: T0, ...spent("5h", shortReset) } })),
      Story.clock(T0 + MINUTE),
      Story.when(TakeReading.make({ credentialID: "a", reading: removed })),
      recorded(ReadingTaken.make({ credentialID: "a", reading: removed, hold: { kind: "usage-limit", until: weekReset, at: T0 + MINUTE, ...spent("7d", weekReset) } })),
    )
  })

  test("removing a spent 5h window never shrinks a live confirmed 429 refusal", () => {
    const shortReset = T0 + 5 * HOUR
    const weekReset = T0 + 2 * HOUR
    const refused = reading({
      at: T0,
      status: "rejected",
      windows: [
        { name: "5h", utilization: 1, resetAt: shortReset },
        { name: "7d", utilization: 1, resetAt: weekReset },
      ],
      refusal: { kind: "usage-limit", until: shortReset },
    })
    const removed = reading({
      at: T0 + MINUTE,
      windows: [{ name: "7d", utilization: 1, resetAt: weekReset }],
      absent: [{ name: "5h", at: T0 + MINUTE }],
    })
    return run(
      accounts("a", "b"),
      Story.clock(T0),
      Story.when(TakeReading.make({ credentialID: "a", reading: refused })),
      recorded(ReadingTaken.make({ credentialID: "a", reading: refused, hold: { kind: "usage-limit", until: shortReset, at: T0, refusedUntil: shortReset, ...spent("5h", shortReset) } })),
      Story.clock(T0 + MINUTE),
      Story.when(TakeReading.make({ credentialID: "a", reading: removed })),
      recorded(ReadingTaken.make({ credentialID: "a", reading: removed })),
      // Past the weekly reset, the confirmed 429 refusal still holds a until shortReset.
      Story.clock(T0 + 3 * HOUR),
      ...placed("s1", "b", T0 + 3 * HOUR),
    )
  })

  test("and freed by a reading taken after its hold with room and no refusal: a claim emptied the window, even after a late reading held it again", () => {
    const exhausted = reading({ windows: [{ name: "5h", utilization: 1, resetAt: T0 + 2 * HOUR }] })
    const room = reading({ at: T0 + MINUTE, windows: [{ name: "5h", utilization: 0, resetAt: T0 + 5 * HOUR }] })
    return run(
      accounts("a", "b"),
      Story.clock(T0 + MINUTE),
      // The pre-claim reading arrives late, after the claim cleared the hold: it holds a again.
      Story.given(ReadingTaken.make({ credentialID: "a", reading: exhausted, hold: { kind: "usage-limit", until: T0 + 2 * HOUR, at: T0 + MINUTE } })),
      // A reading read no later than that hold says nothing new: a stays held.
      ...read("a", room),
      ...placed("s1", "b", T0 + MINUTE),
      // A reading taken after the hold, with room: a is free, and the next run goes there.
      Story.clock(T0 + 2 * MINUTE),
      ...read("a", { ...room, at: T0 + 2 * MINUTE }, HoldCleared.make({ credentialID: "a" })),
      ...placed("s2", "a", T0 + 2 * MINUTE),
    )
  })

  test("never by a model's own window: an exhausted Fable week leaves the account to Opus", () => {
    // a has spent Fable's weekly allowance; its main windows have room, so an
    // Opus run is placed on it (it ranks first by its sooner weekly reset).
    const fable = reading({
      windows: [
        { name: "5h", utilization: 0.2, resetAt: T0 + HOUR },
        { name: "7d", utilization: 0.5, resetAt: T0 + 10 * HOUR },
        { name: "7d:Fable", utilization: 1, resetAt: T0 + 10 * HOUR },
      ],
    })
    return run(
      accounts("a", "b"),
      Story.clock(T0),
      ...read("a", fable),
      ...read("b", reading({ windows: [{ name: "7d", utilization: 0.5, resetAt: T0 + 100 * HOUR }] })),
      ...placed("s1", "a", T0),
    )
  })

  test("headers retain learned model windows and their original reading times even after a window rolls over", () => {
    const resets = { available: 2, nextExpiresAt: T0 + 50 * HOUR, credits: [{ id: "g-1", count: 2, usable: true, expiresAt: T0 + 50 * HOUR }] }
    const usage = reading({
      windows: [
        { name: "7d", utilization: 0.5, resetAt: T0 + 10 * HOUR },
        { name: "7d:Fable", utilization: 0.3, resetAt: T0 + 10 * HOUR },
        { name: "7d:Gone", utilization: 0.9, resetAt: T0 + HOUR },
      ],
      resets,
    })
    // The unified headers of a response carry the 5-hour and 7-day windows only.
    const headers: QuotaReading = { at: T0 + 2 * HOUR, status: "allowed", windows: [
      { name: "7d", utilization: 0.6, resetAt: T0 + 10 * HOUR },
      { name: "5h", utilization: 0.1, resetAt: T0 + 4 * HOUR },
    ] }
    const rolled = { at: usage.at, name: "7d:Gone", utilization: 0.9, resetAt: T0 + HOUR }
    const carried: QuotaReading = {
      ...headers,
      // The carried window names when it was read too: a fresh reading around it does not make it fresh.
      windows: [...headers.windows, { at: usage.at, name: "7d:Fable", utilization: 0.3, resetAt: T0 + 10 * HOUR }, rolled],
      // Carried resets name when they were read, the usage reading's time, so a claim no one asked for sees their age.
      resets: { at: usage.at, ...resets },
    }
    // A reading replaces only the models and resets it actually reads.
    const fresh = reading({ at: T0 + 3 * HOUR, windows: [{ name: "7d", utilization: 0.7 }], resets: { available: 0, credits: [] } })
    const dispatch = dispatchPace([{ credentialID: "a", live: 0, load: 0, noRoom: false, reading: carried }], headers.at, {}, 0.04, "claude-gone")
    expect(dispatch).toMatchObject({ ok: false, reasonCode: "usage-unread", eligible: [] })
    expect(dispatch.reason).toContain("its 7d:Gone window was read more than 30 min ago")
    return run(
      accounts("a"),
      Story.clock(T0),
      ...read("a", usage),
      Story.clock(T0 + 2 * HOUR),
      Story.when(TakeReading.make({ credentialID: "a", reading: headers })),
      Story.then(ReadingTaken.make({ credentialID: "a", reading: carried })),
      Story.clock(T0 + 3 * HOUR),
      Story.when(TakeReading.make({ credentialID: "a", reading: { ...fresh, windows: [...fresh.windows, { name: "7d:Fable", utilization: 0.4 }] } })),
      Story.then(
        // The 5-hour window these headers reported, which the usage read leaves unsaid, binds until its own reset.
        ReadingTaken.make({ credentialID: "a", reading: { ...fresh, windows: [...fresh.windows, { name: "7d:Fable", utilization: 0.4 }, { at: headers.at, name: "5h", utilization: 0.1, resetAt: T0 + 4 * HOUR }, rolled] } }),
      ),
    )
  })

  test("only longer: a shorter refusal never frees an account a longer one holds", () => {
    const long = reading({ refusal: { kind: "usage-limit", until: T0 + 5 * HOUR } })
    const short = reading({ refusal: { kind: "rate-limit", until: T0 + 20_000 } })
    return run(
      accounts("a", "b"),
      Story.clock(T0),
      Story.when(TakeReading.make({ credentialID: "a", reading: long })),
      Story.then(ReadingTaken.make({ credentialID: "a", reading: long, hold: { kind: "usage-limit", until: T0 + 5 * HOUR, at: T0, refusedUntil: T0 + 5 * HOUR, cause: "its reading" } })),
      ...read("a", short),
    )
  })

  test("by a refused response without a reading, for the default time, unless it already is", () =>
    run(
      accounts("a", "b"),
      Story.clock(T0),
      Story.when(RefuseRequest.make({ credentialID: "a", kind: "rate-limit" })),
      Story.then(RequestRefused.make({ credentialID: "a", hold: { kind: "rate-limit", until: T0 + DEFAULT_HOLD_MS, at: T0, refusedUntil: T0 + DEFAULT_HOLD_MS, cause: "the provider refused the request" } })),
      Story.when(RefuseRequest.make({ credentialID: "b", kind: "unauthorized" })),
      Story.then(RequestRefused.make({ credentialID: "b", hold: { kind: "unauthorized", until: T0 + DEFAULT_HOLD_MS, at: T0, refusedUntil: T0 + DEFAULT_HOLD_MS, cause: "the provider refused the request" } })),
      Story.when(RefuseRequest.make({ credentialID: "a", kind: "rate-limit" })),
      Story.then(),
    ))

  test("after a refresh with an unclear outcome, and never tried again until signed in", () => {
    // The auth plugin blocks a refresh token whose refresh failed unclearly
    // and reports a sign-in refusal: the pool must not send that login again.
    const signin = reading({ refusal: { kind: "signin", until: T0 + 30 * MINUTE } })
    return run(
      accounts("a", "b"),
      Story.clock(T0),
      ...placed("s1", "a", T0),
      Story.when(TakeReading.make({ credentialID: "a", reading: signin })),
      Story.then(ReadingTaken.make({ credentialID: "a", reading: signin, hold: { kind: "signin", until: T0 + 30 * MINUTE, at: T0, refusedUntil: T0 + 30 * MINUTE, cause: "its reading" } })),
      ...placed("s1", "b", T0),
      ...placed("s2", "b", T0),
      ...placed("s3", "b", T0),
      ...placed("s4", "b", T0),
      Story.clock(T0 + 29 * MINUTE),
      ...placed("s5", "b", T0 + 29 * MINUTE),
      Story.clock(T0 + 31 * MINUTE),
      // The recheck time is not an opening. A late in-flight success with
      // no new usage-endpoint sample is not proof of a fresh sign-in.
      ...read("a", reading({ at: T0 + 31 * MINUTE, status: "allowed" })),
      Story.when(ClearHold.make({ credentialID: "a" })),
      recorded(),
      ...placed("s6", "b", T0 + 31 * MINUTE),
      ...read("a", reading({ at: T0 + 31 * MINUTE, usage: { at: T0 + 31 * MINUTE, samples: 1 } }), HoldCleared.make({ credentialID: "a" })),
      ...placed("s7", "a", T0 + 31 * MINUTE),
    )
  })
})

describe("a step is recorded", () => {
  test("on the account the run's primary request went out on; a step that is not a price, or of no run here, is not", () =>
    run(
      accounts("a", "b"),
      Story.clock(T0),
      Story.when(RecordStep.make({ sessionID: "s1", cost: 1 })),
      Story.then(),
      ...placed("s1", "a", T0),
      ...stepped("s1", "a", 0.25, T0),
      Story.when(RecordStep.make({ sessionID: "s1", cost: Number.NaN })),
      Story.then(),
      Story.when(RecordStep.make({ sessionID: "s1", cost: -1 })),
      Story.then(),
    ))

  test("a keep-warm ping's cost is a keep-warm step on the login its cache is on, after the turn's run ended too", () =>
    run(
      accounts("a", "b"),
      Story.clock(T0),
      ...placed("s1", "a", T0),
      ...stepped("s1", "a", 0.25, T0),
      ...released("s1"),
      Story.clock(T0 + 54 * MINUTE),
      Story.when(RecordStep.make({ sessionID: "s1", cost: 0.05, keepWarm: true, credentialID: "a" })),
      recorded(StepRecorded.make({ step: { at: T0 + 54 * MINUTE, sessionID: "s1", credentialID: "a", cost: 0.05, keepWarm: true } })),
    ))
})

describe("a run ends", () => {
  test("only when the session has a run here", () =>
    run(accounts("a"), Story.clock(T0), Story.when(ReleaseRun.make({ sessionID: "s1" })), Story.then()))
})

describe("the ledger is pruned", () => {
  test("of steps out of the window, past holds, idle pins and dead caches", () => {
    const refusal = reading({ refusal: { kind: "rate-limit", until: T0 + 1000 } })
    return run(
      accounts("a"),
      Story.clock(T0),
      ...placed("s1", "a", T0),
      ...stepped("s1", "a", 1, T0),
      Story.when(TakeReading.make({ credentialID: "a", reading: refusal })),
      Story.then(ReadingTaken.make({ credentialID: "a", reading: refusal, hold: { kind: "rate-limit", until: T0 + 1000, at: T0, refusedUntil: T0 + 1000, cause: "its reading" } })),
      Story.when(PruneLedger.make({})),
      Story.then(),
      Story.clock(T0 + WINDOW_MS),
      Story.when(PruneLedger.make({})),
      Story.then(
        LedgerPruned.make({ steps: [{ at: T0, sessionID: "s1", credentialID: "a", cost: 1 }], holds: ["a"], runs: ["s1"], caches: [{ sessionID: "s1", at: T0 }] }),
      ),
      Story.when(PruneLedger.make({})),
      Story.then(),
    )
  })
})

describe("a roll-back reads what a model refusal writes", () => {
  // The ledger stores a model refused on an account as its hold's JSON; the commit before the pool law (a60a3276) read
  // it by this schema (mods/pool/hold.ts `Hold` over quota.ts `RefusalKind` there), frozen here.
  const RolledBack = Schema.Struct({
    kind: Schema.Literals(["usage-limit", "rate-limit", "unauthorized", "signin", "record-unreadable"]),
    until: Schema.Finite,
    at: Schema.Finite,
    rawKind: Schema.optionalKey(Schema.String),
    refusedUntil: Schema.optionalKey(Schema.Finite),
  })
  const refusedHold = (kind: "unauthorized" | "rate-limit") => ({ kind, until: T0 + MODEL_REFUSAL_MS, at: T0, refusedUntil: T0 + MODEL_REFUSAL_MS })

  test("a 403 holds the model as unauthorized, a 429 as a rate limit", () =>
    run(
      accounts("a"),
      Story.clock(T0),
      Story.when(RefuseRequest.make({ credentialID: "a", kind: "unauthorized", model: "m", scope: "model", retryAfterMs: MODEL_REFUSAL_MS })),
      recorded(ModelRefused.make({ credentialID: "a", model: "m", hold: { ...refusedHold("unauthorized"), cause: "the provider refused the model on this login" } })),
      Story.when(RefuseRequest.make({ credentialID: "a", kind: "rate-limit", model: "n", scope: "model", retryAfterMs: MODEL_REFUSAL_MS })),
      recorded(ModelRefused.make({ credentialID: "a", model: "n", hold: { ...refusedHold("rate-limit"), cause: "the provider refused the model on this login" } })),
    ))

  test("each such hold, as stored, decodes by the schema a60a3276 read", () => {
    for (const kind of ["unauthorized", "rate-limit"] as const) {
      const stored = Schema.encodeSync(Schema.fromJsonString(Hold))(refusedHold(kind))
      expect(Schema.decodeUnknownSync(Schema.fromJsonString(RolledBack))(stored)).toEqual(refusedHold(kind))
    }
  })
})
