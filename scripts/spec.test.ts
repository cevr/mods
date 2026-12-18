// The spec runner (scripts/spec.ts): a spec that holds exits 0, one whose invariant breaks exits 1 with the
// counterexample as numbered actions, a known violation is green only while it is found, and `--changed` selects the
// specs whose mod (or `@reads`) a change touches. The fixtures are scripts/fixtures/spec/*.
import * as BunServices from "@effect/platform-bun/BunServices"
import { expect, test } from "bun:test"
import { Effect, FileSystem, Stream } from "effect"
import { describe, it } from "effect-bun-test"
import { ChildProcessSpawner } from "effect/process"
import { hangGuard } from "../tests/hang-guard.ts"
import { checkoutBunCommand } from "../tests/scratch-child.ts"
import type { Package } from "./merge-check.ts"
import { affectedSpecs, expectationsOf, specsOf, withoutInvariant, workersOf } from "./spec.ts"

const packages: ReadonlyArray<Package> = [
  { dir: "mods/memory", name: "@dotfiles/opencode-memory", deps: [] },
  { dir: "mods/orchestrate", name: "@dotfiles/opencode-orchestrate", deps: [] },
  { dir: "cmd/orchestrate", name: "@dotfiles/opencode-cmd-orchestrate", deps: ["@dotfiles/opencode-orchestrate"] },
]
const files = [
  "mods/memory/Retention.tla",
  "mods/memory/Retention.cfg",
  "mods/orchestrate/Journal.tla",
  "mods/orchestrate/Journal.cfg",
  "mods/orchestrate/Journal.mutant.cfg",
  "mods/orchestrate/Journalist.cfg",
  "scripts/fixtures/spec/Counter.tla",
]
const specs = specsOf(files)
const sources = new Map([["mods/memory/Retention.tla", "(*\n * @reads cmd/orchestrate/server.ts\n *)"]])
const selected = (changed: ReadonlyArray<string>) => affectedSpecs(specs, changed, packages, (spec) => sources.get(spec.tla) ?? "").map((spec) => spec.tla)

test("specs live beside the mods, each with its own configurations", () =>
  expect(specs).toEqual([
    { tla: "mods/memory/Retention.tla", cfgs: ["mods/memory/Retention.cfg"] },
    { tla: "mods/orchestrate/Journal.tla", cfgs: ["mods/orchestrate/Journal.cfg", "mods/orchestrate/Journal.mutant.cfg"] },
  ]))

test("--changed selects by mod: its package's files, its own files, its @reads; a document selects none", () =>
  expect({
    memory: selected(["mods/memory/retention.ts"]),
    orchestrate: selected(["mods/orchestrate/process/ledger-store.ts"]),
    read: selected(["cmd/orchestrate/server.ts"]),
    cfg: selected(["mods/orchestrate/Journal.mutant.cfg"]),
    doc: selected(["mods/memory/README.md", "scripts/gate.ts"]),
  }).toEqual({
    memory: ["mods/memory/Retention.tla"],
    orchestrate: ["mods/orchestrate/Journal.tla"],
    read: ["mods/memory/Retention.tla"],
    cfg: ["mods/orchestrate/Journal.tla"],
    doc: [],
  }))

test("a configuration's expectations, and the configuration without one invariant", () => {
  const cfg = "\\* expect: StepTreeKept (F6)\n\\* expect: NoBlind\nINVARIANT TypeOK\nINVARIANT StepTreeKept\nINVARIANTS NoBlind Other\n"
  expect(expectationsOf(cfg)).toEqual(["StepTreeKept", "NoBlind"])
  expect(withoutInvariant(withoutInvariant(cfg, "StepTreeKept"), "NoBlind").split("\n").filter((line) => !line.startsWith("\\"))).toEqual(["INVARIANT TypeOK", "INVARIANTS Other", ""])
})

test("a configuration asks for checker threads with a workers line; one when it asks none", () => {
  expect(workersOf("\\* workers: 4\nINVARIANT TypeOK\n")).toBe(4)
  expect(workersOf("INVARIANT TypeOK\n")).toBe(1)
  expect(workersOf("\\* workers: 0\n")).toBe(1)
})

describe("the CLI", () => {
  it.live.layer(BunServices.layer)("exits 0 on a spec that holds (a known violation found), 1 with the counterexample on a violation or a stale expectation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const fs = yield* FileSystem.FileSystem
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "spec-cli-" })
        const run = (tla: string) =>
          Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* spawner.spawn(
                checkoutBunCommand("scripts/spec.ts", {
                  scratch: { HOME: dir, TMPDIR: dir, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir, XDG_STATE_HOME: dir, XDG_CACHE_HOME: dir },
                  external: {},
                  values: {},
                }).pipe((command) => ({ ...command, args: [...command.args, tla] })),
              )
              return yield* Effect.all({ said: handle.all.pipe(Stream.decodeText(), Stream.mkString), code: handle.exitCode }, { concurrency: 2 })
            }),
          )
        const holds = yield* run("scripts/fixtures/spec/Counter.tla")
        expect({ code: Number(holds.code), lines: holds.said.split("\n").filter((line) => /^(ok|FAIL|spec:)/.test(line)).map((line) => line.replace(/\d+ ms/g, "<ms>")) }).toEqual({
          code: 0,
          lines: [
            "ok   scripts/fixtures/spec/Counter.tla (Counter.cfg): 4 states, depth 4, <ms>",
            "ok   scripts/fixtures/spec/Counter.tla (Counter.known.cfg): 4 states, depth 4, <ms>; known violations: NeverTwo",
            "spec: 2 of 2 configurations green in <ms>",
          ],
        })
        const broken = yield* run("scripts/fixtures/spec/Broken.tla")
        expect(Number(broken.code)).toBe(1)
        expect(broken.said).toContain("FAIL scripts/fixtures/spec/Broken.tla (Broken.cfg): 3 states, depth 3")
        expect(broken.said).toContain(": invariant NeverTwo\n  counterexample:\n  0. Init: n = 0\n  1. Next: n = 1\n  2. Next: n = 2\n")
        expect(broken.said).toContain("(Broken.stale.cfg): 4 states, depth 4")
        expect(broken.said).toContain("known violations: NeverTwo: expected NeverFour broken; it holds")
        expect(broken.said).toContain("spec: 0 of 2 configurations green")
      }),
    ),
    hangGuard("local-fixture"),
  )
})
