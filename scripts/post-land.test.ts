// The dotfiles' post-land step (scripts/post-land.ts) over stand-in steps: no fork, no network,
// no push. And the lock it shares with daily's step 0 (scripts/upstream.ts `withUpstreamLock`), raced by
// real processes (scripts/upstream-lock-child.ts).
import { afterAll, describe, expect, test } from "bun:test"
import { appendFileSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs"
import { readScratchFileSync as readFileSync, scratchExistsSync as existsSync, scratchInput } from "../tests/read-path.ts"
import { spawnCheckoutBun } from "../tests/scratch-child.ts"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ForkWork } from "./fork-work.ts"
import { Effect, Option } from "effect"
import { it } from "effect-bun-test"
import { landForkBy, landReport, type Load, loadOf, postLand, reportOf, type Steps } from "./post-land.ts"
import { checkForkAddress, NO_FORK, resolveNamedFork } from "./fork.ts"
import { FORK_OWNER, type Outcome, upstreamLockFile, withOpenedUpstreamLock } from "./upstream.ts"

const landFork = (env: Record<string, string>) =>
  landForkBy(env, (dev) => resolveNamedFork(dev, (named) => checkForkAddress(named, () => false)))
import { hangGuard, stamp, watchdog } from "../tests/hang-guard.ts"

const NONE: ForkWork = { candidates: [], closed: [], unread: 0, droppable: [] }
const REPORT = "/state/upstream-conflict.md"

const CHECKOUT = "c0ffee000000aaaa"
const MOVED = "a1ter0000000bbbb"

/** Steps answering `outcome`, recording each call; a merge moves the fork when `moved`. */
const stand = (
  outcome: Outcome | undefined,
  options: { readonly host?: string; readonly work?: ForkWork; readonly moved?: boolean; readonly unready?: string } = {},
) => {
  const calls: Array<string> = []
  let merged = false
  const fork = () => (merged && options.moved && MOVED) || "before0000"
  const steps: Steps = {
    host: options.host ?? `${FORK_OWNER}.local`,
    ready: Effect.succeed(Option.fromUndefinedOr(options.unready)),
    head: () => {
      calls.push("head")
      return fork()
    },
    sync: () => void calls.push("sync"),
    merge: async () => {
      calls.push("merge")
      merged = true
      return outcome
    },
    checkout: () => CHECKOUT,
    refresh: () => {
      calls.push("refresh")
      return "upstream.json: 0 commits past the fork's checkout."
    },
    work: async (before, full) => {
      calls.push(`work ${before} ${full}`)
      return options.work ?? NONE
    },
    report: REPORT,
  }
  return { steps, calls }
}

const UP_TO_DATE = ["upstream: up to date; prime-look has every commit of upstream/dev.", "upstream.json: 0 commits past the fork's checkout.", "fork work: none."]
const MERGED: Outcome = { kind: "merged", from: "aaaaaaaaaaaa", merge: "bbbbbbbbbbbb", commits: 12 }
const MERGED_LINE = "upstream: merged 12 commits into prime-look (aaaaaaaaaa -> bbbbbbbbbb) and pushed prime-look; the next install builds it."

describe("the fork post-land works on", () => {
  test("is OPENCODE_DEV only: unset or empty, post-land stops naming the variable, and no guessed default checkout is used", () => {
    expect(() => landFork({})).toThrow(NO_FORK)
    expect(() => landFork({ OPENCODE_DEV: "" })).toThrow(NO_FORK)
    expect(() => landFork({ OPENCODE_DEV: "/nonexistent/loop-probe-x" })).toThrow("does not exist on this machine")
  })
})

describe("the post-land step", () => {
  /** The step's report at `load` (default settled), answered into an Effect. */
  const report = (steps: Steps, load?: Load) => Effect.promise(() => postLand(steps, load))

  it.effect("a fork or a workspace that is not what the hosts run stops the step before the merge, says why and wakes the land", () =>
    Effect.gen(function* () {
      const { steps, calls } = stand({ kind: "up-to-date" }, { unready: "/fork is at 41ff19948f, not prime-look's 9b82f9ea8f." })
      const said = yield* Effect.promise(() => reportOf(steps))
      expect(said.text).toStartWith(`post-land: NOT RUN at c0ffee000000 on ${FORK_OWNER}.local: /fork is at 41ff19948f, not prime-look's 9b82f9ea8f.`)
      expect(said.action).toBe(true)
      expect(calls).toEqual([])
    }),
  )

  it.effect("up to date: syncs, merges once, refreshes upstream.json, checks only the drop markers", () =>
    Effect.gen(function* () {
      const { steps, calls } = stand({ kind: "up-to-date" })
      expect((yield* report(steps)).split("\n")).toEqual(UP_TO_DATE)
      expect(calls).toEqual(["sync", "head", "merge", "refresh", "work before0000 false"])
    }),
  )

  // Each load word, fork owner or not, a merge that moves the fork or not: whether the merge ran, and the whole report.
  const UPSTREAM = ["sync", "head", "merge", "refresh"]
  const cases = (["loaded", "settled", "forced"] as const).flatMap((load) =>
    (["fork owner", "workbox"] as const).flatMap((owner) => (["moves the fork", "leaves the fork"] as const).map((merge) => ({ load, owner, merge }))),
  )
  for (const each of cases)
    it.effect(`${each.load}, ${each.owner}, a merge that ${each.merge}`, () =>
      Effect.gen(function* () {
        const moved = each.merge === "moves the fork"
        const host = { "fork owner": `${FORK_OWNER}.local`, workbox: "bite-cristian" }[each.owner]
        const outcome: Outcome = (moved && MERGED) || { kind: "up-to-date" }
        const { steps, calls } = stand(outcome, { host, moved })
        const lines = (yield* report(steps, each.load)).split("\n")
        const merges = { calls: [...UPSTREAM, `work before0000 ${moved}`], lines: (moved && [MERGED_LINE, ...UP_TO_DATE.slice(1)]) || UP_TO_DATE }
        const waits = { calls: [], lines: ["upstream: waits for a settled host"] }
        const elsewhere = { calls: [], lines: ["post-land: nothing to do on bite-cristian; the fork's owner merges upstream."] }
        expect({ calls, lines }).toEqual((each.owner === "workbox" && elsewhere) || (each.load === "loaded" && waits) || merges)
      }),
    )

  test("the load word: absent or unknown reads as settled", () => {
    const env: Record<string, string> = {}
    expect([env.RIFT_POST_LAND_LOAD, "", "settled", "loaded", "forced", "busy"].map(loadOf)).toEqual(["settled", "settled", "settled", "loaded", "forced", "settled"])
  })

  test("merged: N commits and the push, then the fork work as a to-do", async () => {
    const work: ForkWork = {
      ...NONE,
      droppable: [{ commit: "80da76e442", pr: 63209, what: "a subagent waiting on its own background work", by: "abcdef1234567", merged: true }],
    }
    const { steps, calls } = stand({ kind: "merged", from: "aaaaaaaaaaaa", merge: "bbbbbbbbbbbb", commits: 12 }, { work })
    const text = await postLand(steps)
    expect(text.split("\n").slice(0, 3)).toEqual([
      "upstream: merged 12 commits into prime-look (aaaaaaaaaa -> bbbbbbbbbb) and pushed prime-look; the next install builds it.",
      "upstream.json: 0 commits past the fork's checkout.",
      "fork work (report only; nothing dropped or asked yet):",
    ])
    expect(text).toContain("- drop fork commit 80da76e442 (a subagent waiting on its own background work): upstream PR #63209 is merged into the fork (abcdef1234)")
    expect(calls.at(-1)).toBe("work before0000 true")
  })

  test("a merge origin refused says why, once, and hands the held merge on", async () => {
    const { steps } = stand({ kind: "stuck", reason: "the push to origin failed: ! [remote rejected] prime-look (pre-receive hook declined)", merge: "bbbbbbbbbbbb", upstream: "u" })
    const lines = (await postLand(steps)).split("\n")
    expect(lines[0]).toBe(`upstream: the merge is green but did not land (the push to origin failed: ! [remote rejected] prime-look (pre-receive hook declined)); kept on daily/upstream-merge. Report: ${REPORT}`)
    expect(lines.filter((line) => line.includes("pre-receive hook declined"))).toHaveLength(1)
  })

  test("a conflict names its files and report, and hands the orchestrator a fork unit", async () => {
    const { steps, calls } = stand({ kind: "conflict", files: ["packages/tui/a.tsx", "bun.lock"], upstream: "u" })
    const lines = (await postLand(steps)).split("\n")
    expect(lines[0]).toBe(`upstream: the merge conflicts in 2 files (packages/tui/a.tsx, bun.lock); prime-look unchanged. Report: ${REPORT}`)
    expect(lines[3]).toContain("preferring upstream (the mods repository's AGENTS.md, The fork)")
    expect(lines[3]).toStartWith("- resolve the conflicts as a fork unit: a lane of the fork on a branch off prime-look, `git merge upstream/dev`, resolve packages/tui/a.tsx, bun.lock")
    expect(lines[3]).toContain("the merge joins the next batch, whose one run checks and lands it")
    expect(calls.at(-1)).toBe("work before0000 true")
  })

  test("a red check names the check and the log, and the held merge to start from", async () => {
    const { steps } = stand({ kind: "red", check: "typecheck packages/tui", merge: "cccccccccccc", upstream: "u" })
    const lines = (await postLand(steps)).split("\n")
    expect(lines[0]).toBe(`upstream: the merge is red: typecheck packages/tui; prime-look unchanged, the merge kept on daily/upstream-merge (cccccccccc). Log: ${REPORT}`)
    expect(lines[3]).toStartWith("- make the merge land as a fork unit: start a fork lane from daily/upstream-merge (cccccccccc)")
  })

  test("a failed fetch says the next land tries again; daily holding the merge skips it, refreshing nothing", async () => {
    expect((await postLand(stand({ kind: "fetch-failed", error: "no network" }).steps)).split("\n")[0]).toBe(
      "upstream: fetching upstream/dev failed (no network); the next land tries again.",
    )
    const held = stand(undefined)
    expect(await postLand(held.steps)).toBe("upstream: skipped; bun run daily is merging upstream now, and the next land runs this again.")
    expect(held.calls).toEqual(["sync", "head", "merge"])
  })

  it.effect("only a report that needs action goes to the land, which wakes on it: a workspace not ready, a conflict, a red or stuck merge, fork work; never a merge that went through", () =>
    Effect.gen(function* () {
      // Either way the report's text is postLand's, for the step's log.
      const action = (outcome: Outcome, options: Parameters<typeof stand>[1] = {}, load: Load = "settled") =>
        Effect.gen(function* () {
          const got = yield* Effect.promise(() => reportOf(stand(outcome, options).steps, load))
          expect(got.text).toBe(yield* report(stand(outcome, options).steps, load))
          return got.action
        })
      const work: ForkWork = { ...NONE, droppable: [{ commit: "80da76e442", pr: 63209, what: "a fix", by: "abcdef1234567", merged: true }] }
      const upToDate: Outcome = { kind: "up-to-date" }
      expect(
        yield* Effect.all({
          green: action(upToDate),
          merged: action(MERGED, { moved: true }),
          fetchFailed: action({ kind: "fetch-failed", error: "no network" }),
          workbox: action(upToDate, { host: "bite-cristian" }),
          loaded: action(upToDate, {}, "loaded"),
        }),
      ).toEqual({ green: false, merged: false, fetchFailed: false, workbox: false, loaded: false })
      expect(
        yield* Effect.all({
          unready: action(upToDate, { unready: "/fork is behind" }),
          conflict: action({ kind: "conflict", files: ["bun.lock"], upstream: "u" }),
          redMerge: action({ kind: "red", check: "typecheck", merge: "cccccccccccc", upstream: "u" }),
          stuck: action({ kind: "stuck", reason: "push refused", merge: "bbbbbbbbbbbb", upstream: "u" }),
          forkWork: action(MERGED, { work }),
        }),
      ).toEqual({ unready: true, conflict: true, redMerge: true, stuck: true, forkWork: true })
    }),
  )

  test("the report file the land reads holds a report that needs action, and nothing for one that does not (lane-land T1)", () => {
    expect(landReport({ text: "upstream: the merge is red …", action: true })).toBe("upstream: the merge is red …\n")
    expect(landReport({ text: "upstream: up to date …\nfork work: none.", action: false })).toBe("")
    expect(landReport({ text: "", action: false })).toBe("")
  })
})

describe("the upstream lock", () => {
  const scratch = mkdtempSync(join(tmpdir(), "upstream-lock-"))
  afterAll(() => rmSync(scratch, { recursive: true, force: true }))
  const withUpstreamLock = <A>(state: string, run: () => Promise<A>) =>
    withOpenedUpstreamLock(() => openSync(scratchInput(upstreamLockFile(state)), "a+"), run)

  const start = (state: string, role: string, racers: number, crash = false) => {
    const request = join(state, `${role}.json`)
    writeFileSync(request, JSON.stringify({ state, role, racers, crash }))
    return spawnCheckoutBun("scripts/upstream-lock-child.ts", {
      scratchArgs: [request],
      scratch: { HOME: state, TMPDIR: state, XDG_CONFIG_HOME: state, XDG_DATA_HOME: state, XDG_STATE_HOME: state, XDG_CACHE_HOME: state },
      external: {},
      values: {},
    }, true)
  }

  interface Event {
    readonly role: string
    readonly phase: "start" | "end" | "tried"
  }

  /** Starts `roles` as real racing processes on `state` (each in its own process group), opens the barrier, and answers their events. */
  const race = async (state: string, roles: ReadonlyArray<string>, crash = false) => {
    const children = roles.map((role) => start(state, role, roles.length, crash))
    try {
      writeFileSync(join(state, "go"), "")
      const codes = await Promise.all(children.map((child) => child.exited))
      const events = readFileSync(join(state, "events"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Event)
      return { codes, events }
    } finally {
      for (const child of children) if (child.exitCode === null) process.kill(-child.pid, "SIGKILL")
    }
  }

  /** The most merges running at once, from the events in the order they were written. */
  const overlap = (events: ReadonlyArray<Event>) => {
    let running = 0
    let most = 0
    for (const event of events) {
      if (event.phase === "start") running++
      if (event.phase === "end") running--
      most = Math.max(most, running)
    }
    return most
  }

  const fresh = (name: string) => {
    const state = join(scratch, name)
    mkdirSync(state, { recursive: true })
    return state
  }

  test("in one process: runs the merge holding it and answers it; the lock file stays, saying who held it", async () => {
    const state = fresh("one")
    expect(await withUpstreamLock(state, async () => readFileSync(join(state, "upstream.lock"), "utf8"))).toBe(`${process.pid}\n`)
    expect(existsSync(join(state, "upstream.lock"))).toBe(true)
    expect(await withUpstreamLock(state, async () => "again")).toBe("again")
  })

  test("two real processes racing a stale lock left by a crash (a dead pid in it): exactly one merges, the other runs nothing", async () => {
    for (let round = 0; round < 5; round++) {
      const state = fresh(`stale-${round}`)
      writeFileSync(join(state, "upstream.lock"), "99999999\n")
      const { codes, events } = await race(state, ["daily", "post-land"])
      expect(codes).toEqual([0, 0])
      expect(events.filter((event) => event.phase === "start")).toHaveLength(1)
      expect(events.filter((event) => event.phase === "tried")).toHaveLength(1)
      expect(overlap(events)).toBe(1)
    }
  }, hangGuard("process-fixture"))

  test("four racers, each round: never two merges at once, exactly one merges", async () => {
    for (let round = 0; round < 3; round++) {
      const state = fresh(`four-${round}`)
      const { codes, events } = await race(state, ["a", "b", "c", "d"])
      expect(codes).toEqual([0, 0, 0, 0])
      expect(events.filter((event) => event.phase === "start")).toHaveLength(1)
      expect(events.filter((event) => event.phase === "tried")).toHaveLength(3)
      expect(overlap(events)).toBe(1)
    }
  }, hangGuard("process-fixture"))

  test("a holder cut while it holds the lock (it exits without releasing) leaves no lock behind: the next merge runs", async () => {
    const state = fresh("crash")
    const cut = await race(state, ["cut"], true)
    expect(cut.codes).toEqual([3])
    expect(cut.events.map((event) => event.phase)).toEqual(["start"])
    expect(await withUpstreamLock(state, async () => "merged")).toBe("merged")
  }, hangGuard("process-fixture"))

  test("while a real process holds it, this one runs nothing", async () => {
    const state = fresh("held")
    // The child holds until one other racer (this process) has said it tried.
    const child = start(state, "holder", 2)
    try {
      writeFileSync(join(state, "go"), "")
      const deadline = watchdog(10_000)
      while (!(existsSync(join(state, "events")) && readFileSync(join(state, "events"), "utf8").includes('"start"')) && !deadline.expired()) await Bun.sleep(5)
      let ran = false
      expect(
        await withUpstreamLock(state, async () => {
          ran = true
        }),
      ).toBeUndefined()
      expect(ran).toBe(false)
      appendFileSync(join(state, "events"), `${JSON.stringify({ role: "test", phase: "tried", at: stamp() })}\n`)
      expect(await child.exited).toBe(0)
    } finally {
      if (child.exitCode === null) process.kill(-child.pid, "SIGKILL")
    }
  }, hangGuard("process-fixture"))
})
