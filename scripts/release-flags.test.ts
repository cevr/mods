import { describe, expect, test } from "bun:test"
import { launcherFlags } from "../mods/update/filestore/launcher.ts"
import { RELEASE_OFF, releaseFlags } from "./release-flags.ts"

describe("releaseFlags", () => {
  test("a run that names no flag gets full_codemode, subagent_join and tool_updates off, as the owner's build has them", () => {
    expect(releaseFlags("")).toBe("-full_codemode,-subagent_join,-tool_updates")
    expect(releaseFlags("  ")).toBe("-full_codemode,-subagent_join,-tool_updates")
  })

  test("a flag the installed launcher turns on is never one a run turns off", () => {
    expect(launcherFlags(true)).toContain("side_threads")
    expect(launcherFlags(true).filter((flag) => RELEASE_OFF.includes(flag))).toEqual([])
  })

  test("full_codemode, on by default in every build of the fork, is off in the installed launcher as it is in a run", () => {
    expect(RELEASE_OFF).toContain("full_codemode")
    expect([launcherFlags(true), launcherFlags(false)].map((flags) => flags.includes("-full_codemode"))).toEqual([true, true])
  })

  test("the caller's other flags stay, and all still loses each", () => {
    expect(releaseFlags("automations,-media_blob")).toBe("automations,-media_blob,-full_codemode,-subagent_join,-tool_updates")
    expect(releaseFlags("all")).toBe("all,-full_codemode,-subagent_join,-tool_updates")
  })

  test("a caller that names a flag, on or off, keeps its word for that flag", () => {
    expect(releaseFlags("full_codemode")).toBe("full_codemode,-subagent_join,-tool_updates")
    expect(releaseFlags(" -full_codemode ")).toBe(" -full_codemode ,-subagent_join,-tool_updates")
    expect(releaseFlags("subagent_join")).toBe("subagent_join,-full_codemode,-tool_updates")
    expect(releaseFlags("tool_updates")).toBe("tool_updates,-full_codemode,-subagent_join")
    expect(releaseFlags("full_codemode,subagent_join,tool_updates")).toBe("full_codemode,subagent_join,tool_updates")
  })
})
