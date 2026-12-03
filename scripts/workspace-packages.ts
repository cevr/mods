// The workspace packages, as the merge check's impact data reads them (scripts/merge-check.ts `Package`): each folder
// the root manifest's `workspaces` globs name, with the workspace packages its manifest depends on. The gate's merge
// check and the spec stage (scripts/spec.ts) read the same list.
import { Glob } from "bun"
import { Effect, FileSystem, Path, Schema } from "effect"
import type { Package } from "./merge-check.ts"

const Manifest = Schema.Struct({
  name: Schema.String,
  workspaces: Schema.optionalKey(Schema.Array(Schema.String)),
  dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  devDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})
const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))

/** The workspace packages of the repository at `root`, from its manifest's `workspaces` globs. */
export const packagesOf = Effect.fn("WorkspacePackages.packagesOf")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const manifest = (file: string) => Effect.flatMap(fs.readFileString(path.join(root, file)), decodeManifest)
  const patterns = (yield* manifest("package.json")).workspaces ?? []
  const files = patterns.flatMap((pattern) => [...new Glob(`${pattern}/package.json`).scanSync({ cwd: root })])
  const read = yield* Effect.forEach(files, (file) =>
    Effect.map(manifest(file), (each) => ({ dir: path.dirname(file), name: each.name, deps: Object.keys({ ...each.dependencies, ...each.devDependencies }) })),
  )
  const names = new Set(read.map((each) => each.name))
  return read.map((each): Package => ({ ...each, deps: each.deps.filter((dep) => names.has(dep)) }))
})
