// No provider entry of ours is ever an npm name. The host builds a session's model from the package its provider entry
// declares, and installs from npm one it cannot find on disk (the fork's Provider.loadPackage): the provider
// "antigravity" names session-package.ts by its file URL, so every model and variant it lists loads that file, which
// refuses with the one call that runs it, and no install is asked for. Run through the fork's own resolver.
import { describe, expect } from "bun:test"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Provider } from "@opencode/core/provider"
import type { Npm } from "@opencode/util/npm"
import { Effect, FileSystem, Option, Path } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import * as Models from "./models.ts"
import { onlyThroughAgy } from "./session-package.ts"

const OFFERED = ["gemini-4-carbon-high", "gemini-4-carbon-medium", "gemini-4-neon-low", "gemini-fake"]
const unpriced: Models.Priced = () => Option.none()

/** An npm that installs nothing: any call the resolver makes ends the build on the package it asked for. */
const asked = (what: string) => (pkg: string) => Effect.die(`npm ${what} asked for ${pkg}`)
const npm: Npm.Interface = {
  add: asked("add"),
  resolve: asked("resolve"),
  check: asked("check"),
  update: asked("update"),
  follows: asked("follows"),
  reject: asked("reject"),
  which: asked("which"),
}

type Listed = ReturnType<typeof Models.providerOf>["models"][number]

/** What the host's resolver says building one model (and variant) of ours as a session's model. */
const noCredential = Option.none<NonNullable<Parameters<typeof ModelResolver.resolveModel>[2]>>()
const built = (model: Listed, pkg: string, variant: Option.Option<Listed["variants"][number]["id"]>) =>
  ModelResolver.resolveModel({ ...model, package: pkg }, Option.getOrUndefined(variant), Option.getOrUndefined(noCredential), { loadPackage: (specifier) => Provider.loadPackage(specifier, npm) }).pipe(
    Effect.match({ onSuccess: () => "built", onFailure: (error) => error.message }),
    Effect.catchDefect((defect) => Effect.succeed(`died: ${String(defect)}`)),
  )

describe("no provider entry of ours is an npm name", () => {
  platformTest(
    "antigravity declares a file on disk, and every model and variant it lists refuses there with the call that runs it, installing nothing",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const provider = Models.providerOf(OFFERED, unpriced)
      const pkg = provider.info.package
      const starts = provider.models.flatMap((model) => [
        { model, variant: Option.none(), start: `antigravity/${model.id}` },
        ...model.variants.map((variant) => ({ model, variant: Option.some(variant.id), start: `antigravity/${model.id}#${variant.id}` })),
      ])
      expect(starts.map((start) => start.start)).toEqual([
        "antigravity/gemini-4-carbon",
        "antigravity/gemini-4-carbon#high",
        "antigravity/gemini-4-carbon#medium",
        "antigravity/gemini-4-neon",
        "antigravity/gemini-4-neon#low",
        "antigravity/gemini-fake",
      ])
      const said = yield* Effect.forEach(starts, ({ model, variant }) => built(model, pkg, variant))
      expect(said).toEqual(starts.map(({ model, start }) => `Cannot initialize antigravity/${model.id}: ${onlyThroughAgy(start)}`))
      // The package is a file URL to a file that is there: never a bare name npm could resolve.
      expect(pkg.startsWith("file:")).toBe(true)
      expect(yield* fs.exists(yield* path.fromFileUrl(new URL(pkg)))).toBe(true)
    }),
    hangGuard("unit-law"),
  )

  platformTest(
    "every provider our plugins add goes through providerOf; the others only edit a provider the host has",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* path.fromFileUrl(new URL("../../..", import.meta.url))
      // The source files under a folder, its dependencies' folders left out.
      const walk = (dir: string): Effect.Effect<ReadonlyArray<string>, PlatformError> =>
        fs.readDirectory(path.join(root, dir)).pipe(
          Effect.flatMap((names) =>
            Effect.forEach(names.filter((name) => name !== "node_modules" && !name.startsWith(".")), (name) =>
              fs.stat(path.join(root, dir, name)).pipe(Effect.flatMap((info) => Option.match(Option.liftPredicate(info, (found) => found.type === "Directory"), { onSome: () => walk(path.join(dir, name)), onNone: () => Effect.succeed([path.join(dir, name)]) }))),
            ),
          ),
          Effect.map((found) => found.flat()),
        )
      const all = yield* Effect.forEach(["cmd", "mods"], walk)
      const sources = all.flat().filter((file) => file.endsWith(".ts") && !file.includes(".test.") && !file.includes(".sim."))
      const texts = yield* Effect.forEach(sources, (file) => fs.readFileString(path.join(root, file)).pipe(Effect.map((text) => ({ file, text }))))
      const contributing = texts.filter(({ text }) => text.includes("provider.transform("))
      // Each transform's body (its first lines): one that adds a provider adds ours, built by providerOf.
      const adds = contributing.flatMap(({ file, text }) =>
        text.split("provider.transform(").slice(1).map((body) => body.slice(0, 600)).filter((body) => body.includes("editor.add(")).map((body) => [file, body.includes("editor.add(Models.providerOf(")]),
      )
      // The pool's transform only turns on a provider the host lists (anthropic, openai, opencode-go: the host's own packages).
      expect(contributing.map(({ file }) => file)).toContain("cmd/pool/server.ts")
      expect(adds).toEqual([["cmd/acp-agent/server.ts", true]])
    }),
    hangGuard("unit-law"),
  )
})
