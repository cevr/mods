// @reads all
// @reads-reason subprocess reads at mods/update/filestore/launcher.test.ts: const run = spawnSync([link, "run", "hello"], { env: { ...env, HOME: "/home/x", ANTHROPIC_BASE_
import { describe, expect, test } from "bun:test"
import { env, spawnSync } from "bun"
import { FlagResolve } from "@opencode/core/flag/resolve"
import { scratch as scratchDir } from "../../../tests/scratch.ts"
import { launcher, SESSION_SEARCH } from "./launcher.ts"

/** Writes `text` to an executable file at `path`, through the shell. */
const put = (path: string, text: string) => expect(spawnSync(["/bin/sh", "-c", 'printf "%s" "$1" > "$2" && chmod 755 "$2"', "sh", text, path]).exitCode).toBe(0)

describe("the opencode launcher", () => {
  test("runs the binary with the caller's arguments and without its Anthropic routing", () => {
    using held = scratchDir("launcher it's-")
    const binary = `${held.path}/opencode-fake`
    put(binary, '#!/bin/sh\necho "base=${ANTHROPIC_BASE_URL:-unset} insecure=${ANTHROPIC_INSECURE:-unset} home=$HOME args=$*"\n')
    const link = `${held.path}/opencode`
    put(link, launcher(binary, "/home/x/.local/state/opencode-prime/resident"))
    const run = spawnSync([link, "run", "hello"], { env: { ...env, HOME: "/home/x", ANTHROPIC_BASE_URL: "http://localhost:3456", ANTHROPIC_INSECURE: "1" } })
    expect(run.stdout.toString().trim()).toBe("base=unset insecure=unset home=/home/x args=run hello")
  })

  test("exports the installed Claude Code release the daily install records, and only that", () => {
    using held = scratchDir("launcher-claude-")
    const binary = `${held.path}/opencode-fake`
    put(binary, '#!/bin/sh\necho "installed=${CLAUDE_CODE_INSTALLED_VERSION:-unset}"\n')
    const link = `${held.path}/opencode`
    put(link, launcher(binary, "/home/x/resident"))
    const state = `${held.path}/state`
    /** What the binary sees when the version file holds `lines` (none: no file), started from a caller that set the variable. */
    const recorded = (...lines: ReadonlyArray<string>) => {
      expect(spawnSync(["/bin/sh", "-c", 'mkdir -p "$1/claude-daily" && rm -f "$1/claude-daily/version"', "sh", state]).exitCode).toBe(0)
      for (const line of lines) put(`${state}/claude-daily/version`, line)
      const run = spawnSync([link, "run"], { env: { ...env, XDG_STATE_HOME: state, CLAUDE_CODE_INSTALLED_VERSION: "9.9.9" } })
      return run.stdout.toString().trim()
    }
    expect(recorded("2.1.400\n")).toBe("installed=2.1.400")
    expect(recorded()).toBe("installed=unset")
    for (const line of ["", "\n", "2.1.400 (Claude Code)\n", "$(touch /nonexistent/loop-probe-x)\n"]) {
      expect([line, recorded(line)]).toEqual([line, "installed=unset"])
    }
    // Without XDG_STATE_HOME, the file is under ~/.local/state.
    expect(spawnSync(["/bin/sh", "-c", 'mkdir -p "$1"', "sh", `${held.path}/home/.local/state/claude-daily`]).exitCode).toBe(0)
    put(`${held.path}/home/.local/state/claude-daily/version`, "2.1.401\n")
    const home = spawnSync([link, "run"], { env: { PATH: env.PATH, HOME: `${held.path}/home` } })
    expect(home.stdout.toString().trim()).toBe("installed=2.1.401")
  })

  test("after a service start or restart, asks the service for its resident location; a failed start stops there", () => {
    using held = scratchDir("launcher-")
    const binary = `${held.path}/opencode-fake`
    put(binary, '#!/bin/sh\necho "ran $*"\n')
    const link = `${held.path}/opencode`
    put(link, launcher(binary, "/home/x/state/it's resident"))
    for (const verb of ["start", "restart"]) {
      const run = spawnSync([link, "service", verb], { env })
      expect([run.exitCode, run.stdout.toString().trim().split("\n")]).toEqual([0, [`ran service ${verb}`]])
    }
    // The boot's own output is dropped; what it was asked shows through a binary that prints to stderr.
    put(binary, '#!/bin/sh\necho "ran $*" >&2\n')
    const booted = spawnSync([link, "service", "restart"], { env })
    expect(booted.stderr.toString().trim().split("\n")).toEqual(["ran service restart", "ran api GET /api/location -H x-opencode-directory:%2Fhome%2Fx%2Fstate%2Fit%27s%20resident"])
    put(binary, '#!/bin/sh\necho "ran $*"\n[ "$1" = service ] && exit 3\nexit 0\n')
    const failed = spawnSync([link, "service", "start"], { env })
    expect([failed.exitCode, failed.stdout.toString().trim()]).toEqual([3, "ran service start"])
  })

  test("turns on OpenCode's side threads for what it starts, whatever session search is, unless the caller's own flags turn them off", () => {
    using held = scratchDir("launcher-side-")
    const binary = `${held.path}/opencode-fake`
    put(binary, '#!/bin/sh\necho "${OPENCODE_FLAGS:-unset}"\n')
    const link = `${held.path}/opencode`
    // OpenCode takes a flag's last mention in the list (packages/core/src/flag/resolve.ts).
    const last = (search: boolean, caller: Record<string, string>) => {
      put(link, launcher(binary, "/home/x/resident", search))
      const printed = spawnSync([link, "service", "restart"], { env: { PATH: env.PATH ?? "/usr/bin:/bin", HOME: "/home/x", ...caller } }).stdout.toString().trim()
      return printed.split(",").filter((flag) => flag.endsWith("side_threads")).at(-1)
    }
    expect([last(true, {}), last(false, {}), last(true, { OPENCODE_FLAGS: "artifacts" })]).toEqual(["side_threads", "side_threads", "side_threads"])
    expect(last(true, { OPENCODE_FLAGS: "-side_threads" })).toBe("-side_threads")
  })

  test("keeps the direct tools: the fork's own parser reads full_codemode as off, by the launcher's word, whatever the build's default, unless the caller turns it on", () => {
    using held = scratchDir("launcher-codemode-")
    const binary = `${held.path}/opencode-fake`
    put(binary, '#!/bin/sh\necho "${OPENCODE_FLAGS:-unset}"\n')
    const link = `${held.path}/opencode`
    const read = (search: boolean, caller: Record<string, string>) => {
      put(link, launcher(binary, "/home/x/resident", search))
      const overrides = spawnSync([link, "service", "restart"], { env: { PATH: env.PATH ?? "/usr/bin:/bin", HOME: "/home/x", ...caller } }).stdout.toString().trim()
      return FlagResolve.resolve({ entries: [], channel: "latest", overrides }).full_codemode
    }
    const off = { enabled: false, source: "env" as const }
    expect([read(true, {}), read(false, {}), read(true, { OPENCODE_FLAGS: "all" })]).toEqual([off, off, off])
    expect(read(true, { OPENCODE_FLAGS: "full_codemode" })).toEqual({ enabled: true, source: "env" })
  })

  test("turns on the session search flag for what it starts only when SESSION_SEARCH is on, the caller's own flags after", () => {
    using held = scratchDir("launcher-search-")
    const binary = `${held.path}/opencode-fake`
    put(binary, '#!/bin/sh\necho "flags=${OPENCODE_FLAGS:-unset}"\n')
    const link = `${held.path}/opencode`
    const flags = (on: boolean, caller: Record<string, string>) => {
      put(link, launcher(binary, "/home/x/resident", on))
      return spawnSync([link, "run"], { env: { PATH: env.PATH ?? "/usr/bin:/bin", HOME: "/home/x", ...caller } }).stdout.toString().trim()
    }
    expect(flags(false, {})).toBe("flags=side_threads,-full_codemode")
    expect(flags(true, {})).toBe("flags=sqlite_fts,side_threads,-full_codemode")
    expect(flags(true, { OPENCODE_FLAGS: "-sqlite_fts" })).toBe("flags=sqlite_fts,side_threads,-full_codemode,-sqlite_fts")
    expect(launcher(binary, "/home/x/resident")).toBe(launcher(binary, "/home/x/resident", SESSION_SEARCH))
    // On by default: every host's launcher gains the line.
    expect(SESSION_SEARCH).toBe(true)
    expect(launcher(binary, "/home/x/resident").split("\n")).toContain('OPENCODE_FLAGS="sqlite_fts,side_threads,-full_codemode${OPENCODE_FLAGS:+,$OPENCODE_FLAGS}" && export OPENCODE_FLAGS')
  })
})
