// A multiplexer pane's variables, and the spawn helper the tests use (tests/owned.ts) leaving the ones
// a test inherited out of a child's environment, so a scenario's TUI draws the same from a Rex pane
// or a shell, while the ones the test sets for its child stay.
import { Effect, Stream } from "effect"
import { describe, expect, it } from "effect-bun-test"
import { hangGuard } from "../tests/hang-guard.ts"
import { owned } from "../tests/owned.ts"
import { parentEnv } from "../tests/scratch.ts"
import { isPaneVariable, outsidePanes } from "./pane-env.ts"

const PANE = {
  REX_SESSION: "session:01a1",
  REX_BLOCK: "block:01a1",
  TERM_PROGRAM: "rex",
  OSC7577_TOKEN: "loop-probe-x-not-a-token",
}

/** The names of `env`'s output lines (`NAME=value`). */
const names = (text: string) => text.split("\n").filter((line) => line !== "").map((line) => line.slice(0, line.indexOf("=")))

describe("a multiplexer pane's variables", () => {
  it.effect("Rex's, TERM_PROGRAM and the resume token are a pane's; others are not", () =>
    Effect.sync(() => {
      expect(Object.keys(PANE).filter((name) => !isPaneVariable(name))).toEqual([])
      expect(["PATH", "HOME", "TERM", "REX", "REXX", "OPENCODE_DEV"].filter(isPaneVariable)).toEqual([])
    }),
  )

  it.effect("a child loses the pane variables it inherited and keeps the ones its caller set", () =>
    Effect.sync(() => {
      const parent = { ...PANE, PATH: "/bin" }
      // Spread from the parent, as a test spreads process.env, with a pane of its own on top.
      const env = { ...parent, REX_SESSION: "session:test", REX_BLOCK: "block:test" }
      expect(outsidePanes(env, parent)).toEqual({ PATH: "/bin", REX_SESSION: "session:test", REX_BLOCK: "block:test" })
      expect(outsidePanes(parent, {})).toEqual(parent)
    }),
  )

  it.live("a test's child runs outside the pane the test started in, with the pane variables the test set", () =>
    Effect.gen(function* () {
      const env = { ...parentEnv, REX_SESSION: "session:loop-probe-x", KEPT: "yes", TMPDIR: "/nonexistent/loop-probe-x" }
      const child = owned(["/usr/bin/env"], { env, stdout: "pipe" })
      const text = yield* Stream.fromReadableStream({ evaluate: () => child.stdout, onError: String }).pipe(Stream.decodeText(), Stream.mkString)
      expect(yield* Effect.promise(() => child.exited)).toBe(0)
      expect(names(text).filter(isPaneVariable)).toEqual(["REX_SESSION"])
      expect(names(text)).toContain("KEPT")
    }),
    hangGuard("short-fixture"),
  )
})
