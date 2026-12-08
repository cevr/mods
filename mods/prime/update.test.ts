import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { parseUpstream, updateAvailable, upstreamFile, upstreamNotice, type UpstreamReading } from "./update.ts"

describe("updateAvailable", () => {
  test("a service on another build than the TUI's has an update for it", () => {
    expect(updateAvailable("2.2.5-prime.d22f11a9", "2.2.5-prime.cd6d8ecd")).toBe(true)
  })

  test("a service on the same fork with other plugins (a dotfiles-only update) has one too", () => {
    expect(updateAvailable("2.2.7-prime.cd6d8ecd.11111111", "2.2.7-prime.cd6d8ecd.22222222")).toBe(true)
  })

  test("a TUI of the old format on a service of the new one, the first install of the new format, has one", () => {
    expect(updateAvailable("2.2.7-prime.cd6d8ecd", "2.2.7-prime.cd6d8ecd.22222222")).toBe(true)
  })

  test("the same build has none", () => {
    expect(updateAvailable("2.2.5-prime.cd6d8ecd", "2.2.5-prime.cd6d8ecd")).toBe(false)
    expect(updateAvailable("2.2.7-prime.cd6d8ecd.22222222", "2.2.7-prime.cd6d8ecd.22222222")).toBe(false)
  })

  test("a service not read yet, or one that does not know its version, shows none", () => {
    expect(updateAvailable("2.2.5-prime.cd6d8ecd", undefined)).toBe(false)
    expect(updateAvailable("2.2.5-prime.cd6d8ecd", "unknown")).toBe(false)
  })
})

const reading = (commits: number, blocked: boolean): UpstreamReading => ({
  commits,
  blocked,
  upstream: "72616be4dbe772dc645640b5623cb3d6f4453bd3",
  build: "314c9607bf6ca4254f1a7b478a8d5deb15c3b910",
  at: "2026-11-11T16:36:01.987Z",
})

/** The version of the build the reading names: the fork commit first, then the dotfiles commit (`versionOf`). */
const INSTALLED = Option.some("2.2.7-prime.314c9607.d0d0d0d0.tree")

describe("upstreamNotice", () => {
  test("counts the upstream commits the installed build lacks", () => {
    expect(upstreamNotice(reading(12, false), INSTALLED)).toEqual({ lead: "upstream +12", rest: "" })
  })

  test("says when the merge of them is blocked", () => {
    expect(upstreamNotice(reading(12, true), INSTALLED)).toEqual({ lead: "upstream +12", rest: " · merge blocked" })
  })

  test("says first that the host's last update failed, with the plugin and the cause, whatever upstream holds", () => {
    expect(upstreamNotice({ ...reading(0, false), failed: "pool: Cannot find package; rolled back" }, INSTALLED)).toEqual({ lead: "update failed", rest: " · pool: Cannot find package; rolled back" })
    expect(upstreamNotice({ ...reading(12, true), failed: "guard: not loaded" }, INSTALLED)).toEqual({ lead: "update failed", rest: " · guard: not loaded" })
  })

  test("shows nothing when the build is current, or with no reading", () => {
    expect(upstreamNotice(reading(0, false), INSTALLED)).toBeUndefined()
    expect(upstreamNotice(reading(0, true), INSTALLED)).toBeUndefined()
    expect(upstreamNotice(undefined, INSTALLED)).toBeUndefined()
  })

  test("counts nothing for a build the installed fork is not: a reading an install left behind", () => {
    const stale = reading(384, true)
    const another = Option.some("2.2.7-prime.9f2c1ac9.d0d0d0d0.tree")
    expect(upstreamNotice(stale, another)).toBeUndefined()
    // An older build's version names the fork without the dotfiles commit.
    expect(upstreamNotice(stale, Option.some("2.2.5-prime.9f2c1ac9"))).toBeUndefined()
    // Its failure still shows: that is the host's last update, not a count.
    expect(upstreamNotice({ ...stale, failed: "guard: not loaded" }, another)).toEqual({ lead: "update failed", rest: " · guard: not loaded" })
  })

  test("counts a reading for the fork the version names in full, or by its 8", () => {
    expect(upstreamNotice({ ...reading(12, false), build: "314c9607" }, INSTALLED)).toMatchObject({ lead: "upstream +12" })
    expect(upstreamNotice({ ...reading(12, false), build: "314c9607bf6ca4254f1a7b478a8d5deb15c3b910" }, INSTALLED)).toMatchObject({ lead: "upstream +12" })
  })

  test("a service not read yet, or one that does not know its version, has no count to vouch for", () => {
    expect(upstreamNotice(reading(12, false), Option.none())).toBeUndefined()
    expect(upstreamNotice(reading(12, false), Option.some("unknown"))).toBeUndefined()
  })

  test("a run from source names no fork, and its reading is the one there is", () => {
    expect(upstreamNotice(reading(5, false), Option.some("local"))).toEqual({ lead: "upstream +5", rest: "" })
  })
})

describe("upstreamFile", () => {
  test("under the XDG state dir when one is set, so a harness's scratch state hides the host's reading", () => {
    expect(upstreamFile("/home/x", "/scratch/state")).toBe("/scratch/state/opencode-daily/upstream.json")
  })

  test("under the home's .local/state otherwise", () => {
    expect(upstreamFile("/home/x", undefined)).toBe("/home/x/.local/state/opencode-daily/upstream.json")
    expect(upstreamFile("/home/x", "")).toBe("/home/x/.local/state/opencode-daily/upstream.json")
  })
})

describe("parseUpstream", () => {
  test("reads what daily writes", () => {
    expect(parseUpstream(JSON.stringify(reading(3, true)))).toEqual(reading(3, true))
  })

  test("a file that is not a reading is none", () => {
    expect(parseUpstream("")).toBeUndefined()
    expect(parseUpstream("{")).toBeUndefined()
    expect(parseUpstream(JSON.stringify({ commits: "3" }))).toBeUndefined()
  })
})
