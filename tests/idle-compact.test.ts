// @reads cmd/idle-compact
// accept: one at a time (it bounds when the idle compaction fires against its due time).
// accept: may skip 1 (the fork's version picks one of "recorded as automatic" and "records the idle compaction as manual")
// Idle compaction in real OpenCode (the fork, through its SDK) on the scripted
// model, on a 20 s cache and a 5 s margin, for what rests on host behaviour no
// host law pins yet (tests/parity.json says which): a session whose background
// shell outlives the cache is not compacted while it waits on it, the shell's
// notice waking it, and one whose summary the host held is
// compacted on it. The plain idle run and its recorded reason run on the
// simulated host (cmd/idle-compact/idle-compact.sim.test.ts), with the host's
// compaction pinned by sim/host-laws.ts. Its due time counts from the request's start as the host saw it, the
// plugin's clock, not from when the sim got it. With other directories open, so the host runs a copy of the plugin for
// each, the session is still compacted once. The rule and its timer are tested
// beside their code in mods/idle-compact and cmd/idle-compact.
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import type { Result, Spec, Started } from "./idle-compact/run.ts"
import { BACKGROUND_SECONDS, MARGIN_SECONDS, SUMMARY, TTL_SECONDS } from "./idle-compact/sim.ts"
import { ownedCheckoutBun } from "./owned.ts"
import { readScratchFileSync as readFileSync, scratchExistsSync as existsSync } from "./read-path.ts"
import { scratch as scratchDir } from "./scratch.ts"
import { hangGuard, measured } from "./hang-guard.ts"

const fork = process.env.OPENCODE_DEV
if (!fork) console.warn("tests/idle-compact.test.ts: the OpenCode run skips. Set OPENCODE_DEV to the fork.")

const ROOT = resolve(import.meta.dir, "..")
const scratch = scratchDir("idle-compact-e2e-").path
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

/** One run of real OpenCode in a scratch home; see tests/idle-compact/run.ts. */
const run = async (name: string, options: { readonly background?: boolean; readonly others?: number; readonly precompute?: boolean } = {}): Promise<Result> => {
  const base = join(scratch, name)
  const home = join(base, "home")
  mkdirSync(home, { recursive: true })
  const file = join(base, "spec.json")
  writeFileSync(file, JSON.stringify({ base, fork: resolve(fork ?? ""), plugin: join(ROOT, "cmd/idle-compact"), ...options } satisfies Spec))
  const child = ownedCheckoutBun("tests/idle-compact/run.ts", {
    scratchArgs: [file],
    scratch: {
      HOME: home,
      TMPDIR: base,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local/share"),
      XDG_STATE_HOME: join(home, ".local/state"),
      XDG_CACHE_HOME: join(home, ".cache"),
    },
    external: {},
    values: { OPENCODE_DISABLE_MODELS_FETCH: "1" },
  })
  const timer = setTimeout(() => child.kill(), 120_000)
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  await child.exited
  clearTimeout(timer)
  const result = join(base, "result.json")
  if (child.exitCode !== 0 || !existsSync(result)) throw new Error(`the ${name} run failed (exit ${child.exitCode}):\n${stdout}\n${stderr}`)
  return JSON.parse(readFileSync(result, "utf8")) as Result
}

interface Message {
  readonly type: string
  readonly status?: string
  readonly summary?: string
  readonly reason?: string
}
/**
 * When the compaction is due: the cache's lifetime less the margin, from the request's start as the host saw it,
 * the clock the plugin runs on. Not from when the sim got it: that request's trip from the host (tens of ms under
 * load, once 128) would read the plugin's on-time compaction as early.
 */
const dueAfter = (start: Started | undefined) => (start?.at ?? Number.NaN) + (TTL_SECONDS - MARGIN_SECONDS) * 1_000

const messagesOf = (context: unknown): ReadonlyArray<Message> => (Array.isArray(context) ? (context as Message[]) : [])
const compactions = (context: unknown) => messagesOf(context).filter((message) => message.type === "compaction")

describe.skipIf(!fork)("in real OpenCode, on the scripted model", () => {
  test(
    "with copies of the plugin for other directories on the host, the idle session is compacted once, by its own directory's",
    async () => {
      const result = await run("copies", { others: 2 })
      const summaries = result.seen.filter((item) => item.kind === "compaction")
      expect(summaries).toHaveLength(1)
      const due = dueAfter(result.started.find((item) => item.kind === "primary"))
      const requested = summaries[0]?.at ?? Number.NaN
      measured("real idle compaction does not begin before cache due time", ">= 0 ms", ({ sample }) => sample(requested - due))
      measured("real idle compaction requests its summary by the due-time grace", "< 5000 ms", ({ sample }) => sample(requested - due))
      expect(compactions(result.late)).toHaveLength(1)
      // Three copies ran, and the idle window got one decision: one line scheduling it, one compacting it (the
      // compaction's own end is decided after, as not compacting).
      expect(result.log.filter((line) => line.message === "loading plugin")).toHaveLength(3)
      const session = result.log.find((line) => line.message === "idle-compact: compaction scheduled")?.sessionID
      expect(result.log.filter((line) => line.sessionID === session && line.message !== "idle-compact: not compacting").map((line) => [line.message, line.trigger])).toEqual([
        ["idle-compact: compaction scheduled", "settled"],
        ["idle-compact: compacting the idle session before its cache expires", "timer"],
      ])
    },
    hangGuard("installer"),
  )

  test(
    "with background compaction on, the idle compaction swaps in the summary the host held, and asks the model for none",
    async () => {
      const result = await run("precompute", { precompute: true })
      // The one summary request came as the turn ended (the host's background summary), long before the idle one was due.
      const summaries = result.seen.filter((item) => item.kind === "compaction")
      expect(summaries).toHaveLength(1)
      const due = dueAfter(result.started.filter((item) => item.kind === "primary").at(-1))
      measured("the held summary predates cache due time", "> 5000 ms", ({ sample }) => sample(due - (summaries[0]?.at ?? Number.NaN)))
      expect(compactions(result.early)).toEqual([])
      // Then the plugin compacted on time, and the compaction took the held summary: no second request.
      const session = result.log.find((line) => line.message === "idle-compact: compaction scheduled")?.sessionID
      expect(result.log.some((line) => line.sessionID === session && line.message.startsWith("idle-compact: compacting"))).toBe(true)
      const [compaction] = compactions(result.late)
      expect(compaction?.status).toBe("completed")
      expect(compaction?.summary).toContain(SUMMARY)
      expect(result.started.filter((item) => item.kind === "compaction")).toHaveLength(1)
      expect(result.seen.filter((item) => item.kind === "turn")).toHaveLength(2)
    },
    hangGuard("installer"),
  )

  test(
    "a session idle behind its own background shell that outlives its cache is never compacted while it waits: the shell's notice wakes it",
    async () => {
      const result = await run("background", { background: true })
      // The shell's notice woke the session once it ended, past the cache's lifetime.
      const turns = result.seen.filter((item) => item.kind === "turn")
      const wake = turns.find((item) => item.at >= (turns[0]?.at ?? 0) + BACKGROUND_SECONDS * 1_000)
      expect(wake).toBeDefined()
      // Nothing compacted it while it waited on the shell.
      expect(result.seen.filter((item) => item.kind === "compaction" && item.at < (wake?.at ?? 0))).toEqual([])
    },
    hangGuard("installer"),
  )
})
