// The Leaf binary: only an absolute path that answers a supported version is
// used; anything else is unavailable, named. The argv and environment a review
// runs with are literal: `--result` and the staged file, never `--wait` or
// `--print`, and no pane variable left for Leaf to route `@` by.
import { expect } from "bun:test"
import { Context, Effect, FileSystem, Layer, Option } from "effect"
import { hostServices } from "../../../sim/host-services.ts"
import * as Seed from "../../../sim/seed.ts"
import { Leaf } from "../service.ts"
import { argvOf, envOf, layer, PANE_VARIABLES } from "./leaf.ts"

const FILES = { plan: "/s/series/lr_a/plan.md", patch: "/s/reviews/lr_b/changes.patch", outcome: "/s/reviews/lr_b/outcome.json", data: "/s/leaf-data/lr_a" }

const binaryOf = (path: string) => Effect.flatMap(Layer.build(layer(path)), (services) => Context.get(services, Leaf).binary)

/** A scratch executable that prints `version`'s answer. */
const answering = (dir: string, name: string, answer: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const file = `${dir}/${name}`
    yield* fs.writeFileString(file, `#!/bin/sh\necho '${answer}'\n`)
    yield* fs.chmod(file, 0o700)
    return file
  })

Seed.simulationTest(
  "a supported Leaf is used; another version, a missing binary or a relative path is unavailable",
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "leaf-bin-" })
      const good = yield* answering(dir, "leaf", "leaf 0.18.0")
      expect(yield* binaryOf(good)).toBe(good)
      expect(yield* binaryOf(yield* answering(dir, "leaf-next", "leaf 0.18.7"))).toBe(`${dir}/leaf-next`)
      for (const [name, answer] of [["leaf-new", "leaf 0.19.0"], ["leaf-old", "leaf 0.17.2"], ["leaf-other", "not leaf 0.18.0"]] as const) {
        const refused = yield* Effect.flip(binaryOf(yield* answering(dir, name, answer)))
        expect(refused.message).toContain("not a supported release")
      }
      expect((yield* Effect.flip(binaryOf(`${dir}/absent`))).message).toContain("did not run")
      expect((yield* Effect.flip(binaryOf("leaf"))).message).toContain("not an absolute path")
    }),
  ).pipe(Effect.provide(hostServices)),
)

Seed.simulationTest(
  "a review's argv and environment are literal",
  Effect.sync(() => {
    expect(argvOf("/opt/leaf", "plan", "notes.md", FILES)).toEqual(["/opt/leaf", "plan", "--result", FILES.outcome, "--title", "notes.md", FILES.plan])
    expect(argvOf("/opt/leaf", "changes", "changes", FILES)).toEqual(["/opt/leaf", "review", "--result", FILES.outcome, "--patch", FILES.patch])
    for (const kind of ["plan", "changes"] as const) for (const word of ["--wait", "--print", "--reply-to"]) expect(argvOf("/opt/leaf", kind, "t", FILES)).not.toContain(word)
    const parent = new Map<string, string>([["HOME", "/h"], ["PATH", "/bin"], ["XDG_DATA_HOME", "/owner/data"], ...PANE_VARIABLES.map((name) => [name, "pane"] as const)])
    expect(envOf((name) => Option.fromUndefinedOr(parent.get(name)), FILES)).toEqual({ HOME: "/h", PATH: "/bin", XDG_DATA_HOME: FILES.data })
  }),
)
