// The Program Resume report: the spec's own examples (their bodies and macs,
// with its token `dummy-token-replace-me`), the command for a session, and
// the TUI's reporter over a stand-in hash and terminal: one report per
// command, again on a switch, `clear=1` when the user quits, nothing after a
// signal's end, and nothing at all without a token. Bun's tests resolve
// solid-js to its server build, which never re-runs a computation, so the
// reporter runs on the reactive build OpenCode loads.
import { describe, expect, test } from "bun:test"
import { Effect, Option } from "effect"
import { Digest } from "effect/crypto"
import { createEffect, createRoot, createSignal, onCleanup } from "solid-js/dist/solid.js"
import { effectTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { bodyOf, CLEAR, commandOf, reportOf, signed } from "../resume.ts"
import { reportResume } from "./resume.ts"

const TOKEN = "dummy-token-replace-me"

const sha256 = (text: string) =>
  Effect.flatMap(Digest.Digest, (digest) => digest.digestHex(Digest.sha256, new TextEncoder().encode(text))).pipe(Effect.provide(Digest.layerWebCrypto))

describe("a report", () => {
  effectTest(
    "matches the spec's Neovim example and its clear, mac and all",
    Effect.gen(function* () {
      const nvim = bodyOf({ pid: 74877, time: 1795543200, command: { type: "argv", argv: ["nvim", "-S", "/home/user/.local/state/nvim/sessions/8f2c1d.vim"] } })
      expect(nvim).toBe("pid=74877:time=1795543200:argv=bnZpbQ==,LVM=,L2hvbWUvdXNlci8ubG9jYWwvc3RhdGUvbnZpbS9zZXNzaW9ucy84ZjJjMWQudmlt")
      expect(yield* sha256(signed(nvim, TOKEN))).toBe("9dbb99bfb856749a87563839d7ce9062818d78cf25909db93f309e0cd3b1909b")
      const clear = bodyOf({ pid: 74877, time: 1795543200, command: CLEAR })
      expect(clear).toBe("pid=74877:time=1795543200:clear=1")
      expect(yield* sha256(signed(clear, TOKEN))).toBe("c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93")
      expect(reportOf(clear, "ab")).toBe("\u001b]7577;pid=74877:time=1795543200:clear=1:mac=ab\u001b\\")
    }),
    hangGuard("unit-law"),
  )

  test("brings back the root session, a bare opencode off one, and clears an id it cannot carry", () => {
    expect(commandOf(Option.some("ses_1"))).toEqual({ type: "argv", argv: ["opencode", "-s", "ses_1"] })
    expect(commandOf(Option.none())).toEqual({ type: "argv", argv: ["opencode"] })
    expect(commandOf(Option.some("ses\n1"))).toEqual(CLEAR)
  })
})

/** A reporter over a stand-in hash (the signed text, marked) and terminal, with its root as a signal. */
const reporting = (token: Option.Option<string>) => {
  const written: Array<string> = []
  const [root, setRoot] = createSignal<Option.Option<string>>(Option.some("ses_1"))
  const { reporter, dispose } = createRoot((dispose) => ({
    dispose,
    reporter: reportResume({
      token,
      sha256: (text) => `hash(${text})`,
      pid: 7,
      now: () => 1795543200500,
      write: (report) => void written.push(report),
      root,
      solid: { createEffect, onCleanup },
    }),
  }))
  return { written, setRoot, reporter, dispose }
}

describe("the TUI's reporter", () => {
  test("reports each new command once, signs body and token, and clears once when the user quits", () => {
    const run = reporting(Option.some(TOKEN))
    run.setRoot(Option.some("ses_1"))
    run.setRoot(Option.some("ses_2"))
    run.dispose()
    run.dispose()
    const one = "pid=7:time=1795543200:argv=b3BlbmNvZGU=,LXM=,c2VzXzE="
    const two = "pid=7:time=1795543200:argv=b3BlbmNvZGU=,LXM=,c2VzXzI="
    const clear = "pid=7:time=1795543200:clear=1"
    expect(run.written).toEqual([one, two, clear].map((body) => reportOf(body, `hash(${body}:${TOKEN})`)))
  })

  test("leaves the record when a signal ends it, and says it again when the terminal comes back", () => {
    const run = reporting(Option.some(TOKEN))
    run.reporter.again()
    run.reporter.exit("signal")
    run.reporter.again()
    run.dispose()
    expect(run.written.length).toBe(2)
    expect(run.written.every((report) => report.includes("argv="))).toBe(true)
  })

  test("writes nothing without a token", () => {
    const run = reporting(Option.none())
    run.setRoot(Option.some("ses_2"))
    run.dispose()
    expect(run.written).toEqual([])
  })
})
