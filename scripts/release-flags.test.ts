import { describe, expect, test } from "bun:test"
import { releaseFlags } from "./release-flags.ts"

describe("releaseFlags", () => {
  test("a run that names no flag gets full_codemode and subagent_join off, as the owner's build has them", () => {
    expect(releaseFlags("")).toBe("-full_codemode,-subagent_join")
    expect(releaseFlags("  ")).toBe("-full_codemode,-subagent_join")
  })

  test("the caller's other flags stay, and all still loses both", () => {
    expect(releaseFlags("automations,-media_blob")).toBe("automations,-media_blob,-full_codemode,-subagent_join")
    expect(releaseFlags("all")).toBe("all,-full_codemode,-subagent_join")
  })

  test("a caller that names a flag, on or off, keeps its word for that flag", () => {
    expect(releaseFlags("full_codemode")).toBe("full_codemode,-subagent_join")
    expect(releaseFlags(" -full_codemode ")).toBe(" -full_codemode ,-subagent_join")
    expect(releaseFlags("subagent_join")).toBe("subagent_join,-full_codemode")
    expect(releaseFlags("full_codemode,subagent_join")).toBe("full_codemode,subagent_join")
  })
})
