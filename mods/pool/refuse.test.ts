// Public seam: what a compaction's failed request does next (`compactionRetry`) and how long its hook waits out a
// pool hold (`waitsFor`): a summary never sleeps a provider's retry-after nor waits on a held login.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { COMPACTION_HOLD_WAIT_MS, COMPACTION_RETRY_GAP_MS, compactionRetry, waitsFor } from "./refuse.ts"

const decided = (decision: Parameters<typeof compactionRetry>[0], error: string, failOver: boolean) =>
  Option.map(compactionRetry(decision, error, failOver), (next) => next.decision)

describe("compactionRetry", () => {
  test("its login now held: it goes again at once", () => {
    expect(decided({ retry: true, delay: 900_000 }, "RateLimit", true)).toEqual(Option.some({ retry: true, delay: 0 }))
  })
  test("refused on a login that holds nothing: it fails now", () => {
    expect(decided({ retry: true, delay: 900_000 }, "RateLimit", false)).toEqual(Option.some({ retry: false }))
  })
  test("another failure goes again within the policy's longest gap, never the retry-after", () => {
    expect(decided({ retry: true, delay: 900_000 }, "ProviderInternal", false)).toEqual(Option.some({ retry: true, delay: COMPACTION_RETRY_GAP_MS }))
    expect(decided({ retry: true, delay: 4_000 }, "ProviderInternal", false)).toEqual(Option.none())
    expect(decided({ retry: false }, "InvalidRequest", false)).toEqual(Option.none())
  })
})

describe("waitsFor", () => {
  test("a compaction waits out only a hold that ends within its bound; a generation any", () => {
    expect(waitsFor("compaction", 0, COMPACTION_HOLD_WAIT_MS)).toBe(true)
    expect(waitsFor("compaction", 0, COMPACTION_HOLD_WAIT_MS + 1)).toBe(false)
    expect(waitsFor("generate", 0, 14 * 3_600_000)).toBe(true)
  })
})
