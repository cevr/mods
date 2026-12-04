// `owned(command, options)`: `Bun.spawn` for a test's child that may start
// others (opencode-drive and its server and TUIs, an OpenCode server, a
// `run --standalone` and its `serve --stdio`). It runs at the owner's build's
// flags (scripts/release-flags.ts: `full_codemode` off unless the test names
// it in `OPENCODE_FLAGS`). Everything the child starts is
// stopped (SIGTERM, then SIGKILL) when the child exits, and, for a child still
// running, when the test process exits: a test that failed, timed out or never
// reached its own `kill`.
//
// A process group is not enough: opencode-drive starts its server and each
// TUI in a group of its own and leaves them running when it is stopped. So the
// child's descendants are sampled while it runs (scripts/leaks.ts `watch`),
// which still names them once they are handed to pid 1. scripts/accept.ts
// checks that no server survives a run.
//
// Each child gets a TMPDIR of its own (tests/scratch.ts `childTemp`), removed
// once it and all it started have stopped: opencode-drive makes
// `$TMPDIR/opencode-drive` and the driven OpenCode `$TMPDIR/opencode`, and
// neither removes its folder. A TMPDIR the test chose for the child is kept.
//
// Each child runs outside the multiplexer pane the test started in: the pane's variables (Rex's,
// `TERM_PROGRAM`; scripts/pane-env.ts) it inherited leave the environment it is given, and the ones
// the test set for it stay. A scenario's TUI then draws the same whether the test ran from a Rex pane
// or a plain shell (tui-cpu once passed or failed by an inherited pane variable); a scenario that
// wants a pane sets it in its driver's `opencode.env`.
//
// Each child runs outside the installed build the test started under: the plugin binding a tree
// build before fork 07bb11e0 set in its shells (scripts/bound-env.ts) leaves the environment it is
// given, so a scenario driving OpenCode from source loads its own plugins and not the installed
// tree's. A newer build keeps its binding out of the environment and drops an inherited one itself;
// this stays for shells of older installed builds and for children the fork does not reach.
// Native hosts inherit the test watcher policy here; a scenario that needs file events opts in
// at its private driver launch, not in the parent test process.
import { outsideBuild } from "../scripts/bound-env.ts"
import { descendants, type Proc, stop, survivors, table, watch, type Watch } from "../scripts/leaks.ts"
import { outsidePanes } from "../scripts/pane-env.ts"
import { NO_FREE_MODELS, releaseFlags } from "../scripts/release-flags.ts"
import { testHostEnv } from "../scripts/test-host.ts"
import { unboundBuild } from "../testbeds/gamut/gamut.ts"
import { type ChildTemp, childTemp, parentEnv, scratch, scratchRoot } from "./scratch.ts"
import { checkOwnedCommand, scratchInput } from "./read-path.ts"
import { checkoutBun, checkoutTests, driveScenarioFixture, forkFixture, scratchShell } from "./scratch-child.ts"
// What this test process starts is stopped once it is gone, however it went (testbeds/reaper/start.ts).
import { trackReaperChild, untrackReaperChild } from "../testbeds/reaper/start.ts"
import { watchdog } from "./hang-guard.ts"

/** How often a running child's descendants are sampled. */
const SAMPLE_MS = 1000

/** How long what a child started has between SIGTERM and SIGKILL. */
const GRACE_MS = 3000

/** The children of this process still running, each with its descendants' watch. */
const running = new Map<number, Watch>()

/** Each child's own TMPDIR, removed once the child and all it started have stopped. */
const temps = new Map<number, ChildTemp>()

/** The children `owned` started, each to the end of its cleanup. */
const releases = new Map<number, Promise<void>>()

/** Process-group fixture, not a shell command over the test runner's checkout. */
export const ownedScratchShell = (cwd: string, program: string) => {
  const { script, ...options } = scratchShell(cwd, program)
  return owned(["/bin/sh", script], { ...options, stdin: "pipe", stdout: "pipe", stderr: "ignore" })
}

/** Exercise the owned TMPDIR lifecycle without accepting arbitrary shell text or argv. */
export const ownedTempFixture = (temporary?: string) => {
  const temp = temporary && scratchInput(temporary)
  const env = { PATH: "/usr/bin:/bin", HOME: temp || scratchRoot(), TMPDIR: temp, TEST_READS_SCRATCH_CHILD: "sh" }
  return owned(["/bin/sh", "-c", 'mkdir -p "$TMPDIR/opencode-drive/run-x" "$TMPDIR/opencode" && printf %s "$TMPDIR"'], {
    cwd: temp || scratchRoot(),
    env,
    stdin: "ignore", stdout: "pipe", stderr: "ignore",
  })
}

/** Reaper-owned Bun entry with the same checked paths and environment as a plain fixture child. */
export const ownedCheckoutBun = (...args: Parameters<typeof checkoutBun>) => {
  const { argv, ...options } = checkoutBun(...args)
  return owned(argv, { ...options, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
}

/** Reaper-owned launch of the explicit nested Bun test entries. */
export const ownedCheckoutTests = (...args: Parameters<typeof checkoutTests>) => {
  const { argv, ...options } = checkoutTests(...args)
  return owned(argv, { ...options, stdin: "ignore", stdout: "ignore", stderr: "pipe" })
}

/** A reaper-owned Drive process loading one checked scenario from this checkout. */
export const ownedDriveScenario = (...args: Parameters<typeof driveScenarioFixture>) => {
  const { argv, ...options } = driveScenarioFixture(...args)
  return owned(argv, { ...options, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
}

export const ownedForkFixture = <const Out extends "pipe" | "ignore", const Err extends "pipe" | "ignore">(
  input: Parameters<typeof forkFixture>, stdio: { readonly stdout: Out; readonly stderr: Err },
) => {
  const { argv, ...options } = forkFixture(...input)
  return owned(argv, { ...options, ...stdio, stdin: "ignore" })
}

const terminate = (procs: ReadonlyArray<Proc>) => {
  for (const proc of procs)
    try {
      process.kill(proc.pid, "SIGTERM")
    } catch {
      // Gone in between.
    }
}

/** Signal the process group `group` leads; false once it is empty. */
const signalGroup = (group: number, name: NodeJS.Signals | 0): boolean => {
  try {
    process.kill(-group, name)
    return true
  } catch {
    return false
  }
}

// A test process that ends, by any path, takes what its children started with it.
process.on("exit", () => {
  const rows = table()
  for (const [pid, watching] of running) {
    signalGroup(pid, "SIGTERM")
    terminate(survivors([...watching.stop(), ...descendants(rows, pid)], rows))
  }
  for (const temp of temps.values()) temp[Symbol.dispose]()
})

/**
 * `Bun.spawn` whose child leads a process group of its own, and whose
 * descendants, in that group or not, are stopped when it exits or the test
 * process does.
 */
export const owned = <
  const In extends Bun.SpawnOptions.Writable = "ignore",
  const Out extends Bun.SpawnOptions.Readable = "pipe",
  const Err extends Bun.SpawnOptions.Readable = "inherit",
>(
  command: ReadonlyArray<string>,
  options?: Bun.SpawnOptions.SpawnOptions<In, Out, Err>,
): Bun.Subprocess<In, Out, Err> => {
  checkOwnedCommand(command, options?.cwd)
  const childOwn = childTemp(options?.env)
  // An installed build by its own path binds its plugin tree over the test's config: the child runs a clone of it, in a folder
  // removed with the child's TMPDIR (and made empty for any other program).
  const build = scratch("owned-build-")
  const temp: ChildTemp = {
    ...childOwn,
    [Symbol.dispose]: () => {
      build[Symbol.dispose]()
      childOwn[Symbol.dispose]()
    },
  }
  const [program = "", ...rest] = command
  const child = Bun.spawn([unboundBuild(program, build.path), ...rest], { ...options, env: { ...outsideBuild(outsidePanes(temp.env, parentEnv), parentEnv), OPENCODE_FLAGS: releaseFlags(temp.env["OPENCODE_FLAGS"] || ""), ...NO_FREE_MODELS, ...testHostEnv() }, detached: true })
  trackReaperChild(child.pid)
  const watching = watch(child.pid, SAMPLE_MS)
  running.set(child.pid, watching)
  temps.set(child.pid, temp)
  const release = child.exited.then(async () => {
    running.delete(child.pid)
    const left = survivors(watching.stop(), table())
    if (signalGroup(child.pid, "SIGTERM")) {
      const deadline = watchdog(GRACE_MS)
      while (signalGroup(child.pid, 0) && !deadline.expired()) await Bun.sleep(50)
      signalGroup(child.pid, "SIGKILL")
    }
    await stop(left, GRACE_MS)
    untrackReaperChild(child.pid)
    temp[Symbol.dispose]()
    temps.delete(child.pid)
    releases.delete(child.pid)
  })
  releases.set(child.pid, release)
  return child
}

/** To await: settles once the owned child `pid`, all it started and its own TMPDIR are gone (nothing to wait for once they are). */
export const released = (pid: number) => releases.get(pid)

/** Refresh and return what an owned child has started, while the child is still running. */
export const observed = (pid: number) => running.get(pid)?.sample()
