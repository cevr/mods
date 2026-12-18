// What tests/pool-box-codex-counts.test.ts and its child (tests/pool-box/run-codex.ts) agree on.

/** The model both a local turn and the box's requests run: one the pool's ChatGPT data prices. */
export const MODEL = { providerID: "openai", id: "gpt-6.1-sol" }
/** What the fake backend reports for each finished response: 120 in, 20 of them read from the cache, 10 out (4 reasoning). */
export const USAGE = { input_tokens: 120, input_tokens_details: { cached_tokens: 20 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 4 }, total_tokens: 130 }
/** The catalog price the scratch config gives the model (USD per million), the cost a local step of it carries. */
export const COST = { input: 2, output: 10, cache: { read: 0.1, write: 2.5 } }
/** That price of one response's usage: 100 uncached in, 20 cache reads, 10 out. */
export const PRICE = (100 * COST.input + 20 * COST.cache.read + 10 * COST.output) / 1_000_000
/** The words a box request carries for the fake to answer it otherwise: a stream it never ends, a usage limit's refusal. */
export const SLOW = "fixture: slow"
export const REFUSE = "fixture: refuse"
