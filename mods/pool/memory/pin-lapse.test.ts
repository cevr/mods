// The run's pin lapses at PIN_IDLE_MS, the cache's mark does not: a session back 30.5 minutes into an hour's cache goes
// where its cache is, though another week would take it; past the hour it goes where placement sends a new run.
import { describe, it } from "effect-bun-test"
import * as Story from "@dotfiles/decider/story"
import { AccountPool, LedgerPruned, LoginsListed, PlaceRequest, PruneLedger, ReadingTaken, RequestPlaced, TakeReading } from "../account-pool.ts"
import { PIN_IDLE_MS } from "../accounts.ts"
import type { QuotaReading } from "../quota.ts"

const HOUR = 3_600_000
const T0 = 1_800_000_000_000
/** A pool whose caches live an hour, as Claude's do when `bun run daily` asks for it. */
const hourStory = Story.make(AccountPool({ cacheLifeMs: HOUR }))
const recorded = Story.then

const placed = (credentialID: string, at: number) =>
  [
    Story.when(PlaceRequest.make({ sessionID: "s1", kind: "primary" })),
    recorded(RequestPlaced.make({ sessionID: "s1", kind: "primary", credentialID, at })),
  ] as const
const weekly = (credentialID: string, resetAt: number) => {
  const reading: QuotaReading = { at: T0, windows: [{ name: "7d", utilization: 0.2, resetAt }] }
  return [Story.when(TakeReading.make({ credentialID, reading })), recorded(ReadingTaken.make({ credentialID, reading }))] as const
}

describe("a resumed session's login", () => {
  it.effect("a pin that lapsed inside its cache's hour leaves the session on the login its cache lives on", () =>
    hourStory(
      Story.given(LoginsListed.make({ credentials: ["a", "b"] })),
      Story.clock(T0),
      ...placed("a", T0),
      ...weekly("b", T0 + 5 * HOUR),
      ...weekly("a", T0 + 50 * HOUR),
      Story.clock(T0 + PIN_IDLE_MS + 30_000),
      Story.when(PruneLedger.make({})),
      recorded(LedgerPruned.make({ steps: [], holds: [], runs: ["s1"], caches: [] })),
      ...placed("a", T0 + PIN_IDLE_MS + 30_000),
      Story.clock(T0 + 2 * HOUR),
      ...placed("b", T0 + 2 * HOUR),
    ))
})
