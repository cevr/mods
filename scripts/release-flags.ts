// The feature flags a driven OpenCode resolves. A run against a fork checkout
// (`OPENCODE_DEV`) starts OpenCode from source, whose channel is `local`, and
// a local or dev build turns every flag on by default. Since upstream 77b322ceae
// (2026-11-18) that includes `full_codemode`, which moves `shell`, `read`,
// `edit`, `write`, `patch` and `websearch` behind Code Mode's `execute` tool:
// a scripted model's direct `shell` call then finds no tool, no shell starts,
// and the dock reads `0 shells` (tests/prime-panel.test.ts). Since upstream
// #75816 (2026-12-30) a `latest` build has it on too, for Claude, GPT-5
// and other current models. The owner's build has it off, by the installed
// launcher's word (`launcherFlags`, mods/update/filestore/launcher.ts), so a run
// turns it off too unless its caller names it in `OPENCODE_FLAGS`. The list
// outranks the config, so a run that wants Code Mode's full tools names
// `full_codemode` there, not in `experimental.full_codemode`.
//
// Since upstream a4e337e482 and 4e97712e1c (merged 2026-12-17) a local build
// also turns on `subagent_join`: held subagent reports and persistent shells.
// With it on, a child that ends its turn no longer sends its parent the
// "still waiting on its own work" notice, nor the "Background work still
// running" list of a cancelled report, and tests/questions.test.ts fails. The
// owner's build has it off and takes the fork's own report path, so a run
// turns it off too; a fork without the flag ignores the name.
//
// Since upstream's `tool_updates` (merged 2026-12-28) a local build also keeps
// a session's first tool list and sends a later change to it between the
// messages, on models that take that. The owner's build has it off and sends
// the current list, so a run turns it off too (tests/release-tools.test.ts).
//
// `side_threads` is off by default in a `latest` build too, but the installed
// launcher turns it on (`launcherFlags`, mods/update/filestore/launcher.ts), as
// it does `sqlite_fts`: the owner's /btw and /side are OpenCode's own side
// threads. So it is not in `RELEASE_OFF`, and a run keeps it on.
//
// Every place that starts OpenCode from fork source takes its list from here,
// through two shared seams and the two launchers outside them: a CLI started
// as `forkLaunch(...).base` with its `env` (testbeds/gamut/gamut.ts: gamut,
// verify:launch and every test that starts a service or a TUI itself); any
// child a test starts through `owned()` (tests/owned.ts: opencode-drive runs,
// the SDK runners of orchestrate and kernel); `verify:drive`'s scenario runs
// (scripts/verify.ts); and the law runners, which start OpenCode in their own
// process on an env of their own (tests/host-laws.test.ts,
// tests/client-laws.test.ts). Accept and the post-land step start no OpenCode
// of their own: they run `bun test` files, which use these.
//
// The same seams take `NO_FREE_MODELS`: a driven OpenCode on a scripted model
// must never reach a hosted one, and signed out, OpenCode's free hosted models
// are the ones it lists (the fork's packages/core/src/model.ts `preferFree`),
// so the first a client falls back to (opencode/big-pickle, in 9ed8d7bc's deep
// run, which spent the owner's daily free quota). With it, a run lists only
// the models its config and logins give it.

/** The environment that hides OpenCode's free hosted models from a driven OpenCode. */
export const NO_FREE_MODELS = { OPENCODE_DISABLE_FREE_MODELS: "1" } as const

/** The flags a run turns off unless its caller names them: off in the owner's build, and changing what a model is offered. */
export const RELEASE_OFF: ReadonlyArray<string> = ["full_codemode", "subagent_join", "tool_updates"]

/** The flags an `OPENCODE_FLAGS` list (`all,-media_blob`) names, on or off. */
const named = (flags: string): ReadonlySet<string> => {
  const names = new Set<string>()
  for (const entry of flags.split(",")) {
    const name = entry.trim().replace(/^-/, "")
    if (name !== "") names.add(name)
  }
  return names
}

/**
 * The `OPENCODE_FLAGS` list for a driven OpenCode: `flags` (the caller's list, "" for none) with each of
 * `RELEASE_OFF` it does not name turned off, so the model is offered the tools the owner's build offers. A flag
 * the caller names, on or off, keeps the caller's word; `all` names none.
 */
export const releaseFlags = (flags: string): string => {
  const own = named(flags)
  const entries: Array<string> = []
  if (flags.trim() !== "") entries.push(flags)
  for (const flag of RELEASE_OFF) if (!own.has(flag)) entries.push(`-${flag}`)
  return entries.join(",")
}
