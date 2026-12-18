// Laws for the sim-tui Solid JSX content-hash disk cache:
// identical content+version hits disk without invoking the transformer,
// and any change to file content, transformer version, moduleName or extension misses.
import { describe, expect } from "bun:test"
import { Effect, FileSystem, Path } from "effect"
import { hangGuard } from "../tests/hang-guard.ts"
import { platformTest } from "./effect-test.ts"
import { makeCachedSolidTransform, resolveTransformerVersion } from "./solid-cache.ts"

describe("sim-tui Solid JSX disk cache", () => {
  platformTest(
    "hits on identical content and version, and misses when file content, version, moduleName or extension changes",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "sim-tui-solid-cache-" })
      const calls: Array<{ readonly filePath: string; readonly source: string; readonly moduleName: string }> = []
      const runTransform = (tag: string) => (input: { readonly filePath: string; readonly source: string; readonly moduleName: string }) =>
        Effect.sync(() => {
          calls.push(input)
          return `/* ${tag} */ export const rendered = "${input.source}";`
        })

      const v1 = makeCachedSolidTransform({ cacheDir, version: "v1", transform: runTransform("v1") })
      const sourceA = "export const View = () => <box><text>alpha</text></box>"
      const sourceB = "export const View = () => <box><text>beta</text></box>"

      // First transform misses and writes the cache entry.
      const first = yield* v1.transformFile({ filePath: "/virtual/view.tsx", source: sourceA })
      expect(first.hit).toBe(false)
      expect(first.contents).toContain("/* v1 */")
      expect(calls).toHaveLength(1)

      // Same content + version hits from a fresh instance (simulating a new Bun test process).
      const v1Reloaded = makeCachedSolidTransform({ cacheDir, version: "v1", transform: runTransform("v1-should-not-run") })
      const second = yield* v1Reloaded.transformFile({ filePath: "/virtual/other-path.tsx", source: sourceA })
      expect(second.hit).toBe(true)
      expect(second.key).toBe(first.key)
      expect(second.contents).toBe(first.contents)
      expect(calls).toHaveLength(1)

      // Changed file content misses and recomputes.
      const edited = yield* v1Reloaded.transformFile({ filePath: "/virtual/view.tsx", source: sourceB })
      expect(edited.hit).toBe(false)
      expect(edited.key).not.toBe(first.key)
      expect(edited.contents).toContain("beta")
      expect(calls).toHaveLength(2)

      // Changed transformer version misses even on unchanged file content.
      const v2 = makeCachedSolidTransform({ cacheDir, version: "v2", transform: runTransform("v2") })
      const upgraded = yield* v2.transformFile({ filePath: "/virtual/view.tsx", source: sourceA })
      expect(upgraded.hit).toBe(false)
      expect(upgraded.key).not.toBe(first.key)
      expect(upgraded.contents).toContain("/* v2 */")
      expect(calls).toHaveLength(3)

      // Changed moduleName or file extension misses too.
      const customModule = yield* v1.transformFile({ filePath: "/virtual/view.tsx", source: sourceA, moduleName: "@custom/solid" })
      expect(customModule.hit).toBe(false)
      expect(calls).toHaveLength(4)

      const jsxExt = yield* v1.transformFile({ filePath: "/virtual/view.jsx", source: sourceA })
      expect(jsxExt.hit).toBe(false)
      expect(calls).toHaveLength(5)

      // Version resolver identifies the installed @opentui/solid and Babel packages.
      const thisDir = yield* path.fromFileUrl(new URL(".", import.meta.url))
      const resolved = yield* resolveTransformerVersion(path.join(thisDir, "app.ts"))
      expect(resolved).toContain("@opentui/solid=")
      expect(resolved).toContain("@babel/core=")
      expect(resolved).toContain("babel-preset-solid=")
      expect(resolved).not.toContain("unknown")
    }),
    hangGuard("local-fixture"),
  )
})
