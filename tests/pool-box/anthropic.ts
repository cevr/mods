// What tests/pool-box-anthropic-counts.test.ts and its child (tests/pool-box/run-anthropic.ts) agree on.

/** What the fake provider reports for each finished message (tests/fake-anthropic.ts): 100 uncached in, 20 read from the cache, 40 written to it; it says 10 out. */
export const USAGE = { input: 100, read: 20, write: 40 }
/** The words a box request carries for the test's fake to answer it otherwise: a stream it never ends, a plan limit's refusal. */
export const SLOW = "fixture: slow"
export const REFUSE = "fixture: refuse"
