// The dock rows scenarios/queue.ts waits for and tests/queue.test.ts asserts, in one place.

/**
 * A subagent's unit row in Prime's dock beneath the composer (mods/prime/units.ts): its title, its track at the
 * implement stage, its stage and its model.
 */
export const DOCK_ROW = (title: string) => new RegExp(`^ *${title} +◆──○──○  implement  gpt-sim-model `, "m")
