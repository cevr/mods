// The contract suite stands alone: every file it loads, by import or by
// spawning (the Bun worker, the fake, the fixtures, the mutant proxy), and every
// file those import, names only packages a workspace of this repository
// declares. A package the repository gets only from a linked OpenCode checkout
// would load in a linked checkout and fail in a clean clone.
import { describe, expect } from "bun:test"
import { Array as Arr, Effect, FileSystem, Option, Path, type PlatformError, Schema } from "effect"
import { parseSync } from "oxc-parser"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { platformTest } from "./platform-test.ts"

const Manifest = Schema.Struct({
  name: Schema.optional(Schema.String),
  workspaces: Schema.optional(Schema.Array(Schema.String)),
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  devDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  peerDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  optionalDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
})
const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))

/** The package a bare specifier names: `@scope/name` or `name`. */
const packageOf = (specifier: string) => specifier.split("/").slice(0, Number(specifier.startsWith("@")) + 1).join("/")
const builtin = (specifier: string) => specifier.startsWith("node:") || specifier.startsWith("bun:") || specifier === "bun"

/** The module specifiers a source file names, static, re-exported and dynamic with a literal. */
const specifiersOf = (file: string, source: string): ReadonlyArray<string> => {
  const { module } = parseSync(file, source)
  const literal = (span: { readonly start: number; readonly end: number }) =>
    Option.liftPredicate(source.slice(span.start, span.end), (text) => /^["'`][^"'`]*["'`]$/.test(text))
  return [
    ...module.staticImports.map((each) => each.moduleRequest.value),
    ...module.staticExports.flatMap((each) => each.entries.flatMap((entry) => Option.toArray(Option.fromNullishOr(entry.moduleRequest)).map((request) => request.value))),
    ...module.dynamicImports.flatMap((each) => Option.toArray(literal(each.moduleRequest)).map((text) => text.slice(1, -1))),
  ]
}

interface Repository {
  readonly root: string
  /** Every package a workspace declares a dependency on. */
  readonly declared: ReadonlySet<string>
  /** Each workspace package's folder, by name. */
  readonly workspaces: ReadonlyMap<string, string>
}

const repositoryAt = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const manifestAt = (folder: string) =>
      fs.readFileString(path.join(folder, "package.json")).pipe(
        Effect.flatMap(decodeManifest),
        Effect.map((manifest) => Option.some({ folder, manifest })),
        Effect.orElseSucceed(() => Option.none()),
      )
    const rootManifest = yield* Effect.flatMap(fs.readFileString(path.join(root, "package.json")), decodeManifest)
    // A workspace pattern is a folder or `folder/*`.
    const folders = yield* Effect.forEach(rootManifest.workspaces ?? [], (pattern) =>
      Option.match(Option.liftPredicate(pattern, (each) => each.endsWith("/*")), {
        onNone: () => Effect.succeed([path.join(root, pattern)]),
        onSome: (each) => Effect.map(fs.readDirectory(path.join(root, each.slice(0, -2))), (names) => names.map((name) => path.join(root, each.slice(0, -2), name))),
      }),
    )
    const present = (yield* Effect.forEach([root, ...folders.flat()], manifestAt)).flatMap(Option.toArray)
    const declared = new Set(present.flatMap(({ manifest }) => [manifest.dependencies, manifest.devDependencies, manifest.peerDependencies, manifest.optionalDependencies].flatMap((each) => Object.keys(each ?? {}))))
    const workspaces = new Map(present.flatMap(({ folder, manifest }) => Option.toArray(Option.fromNullishOr(manifest.name)).map((name) => [name, folder] as const)))
    return { root, declared, workspaces } satisfies Repository
  })

/** The file a specifier names inside the repository (none: a package's), and what is wrong with it. */
const follow = (repository: Repository, file: string, specifier: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const name = packageOf(specifier)
    const where = `${path.relative(repository.root, file)} imports ${specifier}`
    const workspace = Option.fromNullishOr(repository.workspaces.get(name))
    const relative = Option.liftPredicate(path.resolve(path.dirname(file), specifier), () => specifier.startsWith("."))
    const base = Option.orElse(relative, () => Option.map(workspace, (folder) => path.join(folder, specifier.slice(name.length))))
    const undeclared = Option.isNone(relative) && !repository.declared.has(name)
    const isFile = (candidate: string) => Effect.orElseSucceed(Effect.map(fs.stat(candidate), (info) => info.type === "File"), () => false)
    const found = yield* Option.match(base, {
      onNone: () => Effect.succeed(Option.none<string>()),
      onSome: (each) => Effect.findFirst([each, `${each}.ts`, `${each}.tsx`, path.join(each, "index.ts")], isFile),
    })
    const missing = Option.isSome(base) && Option.isNone(found)
    return {
      next: found,
      findings: [...Arr.filter([`${where}: no workspace declares ${name}`], () => undeclared), ...Arr.filter([`${where}: no such file`], () => missing)],
    }
  })

/** Walks the imports from `roots`; the files reached and the findings. */
const walk = (repository: Repository, roots: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const seen = new Set<string>()
    const findings: Array<string> = []
    const visit = (file: string): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
      Effect.gen(function* () {
        if (seen.has(file)) return
        seen.add(file)
        const source = yield* fs.readFileString(file)
        const specifiers = specifiersOf(file, source).filter((each) => !builtin(each))
        for (const specifier of specifiers) {
          const followed = yield* follow(repository, file, specifier)
          findings.push(...followed.findings)
          yield* Effect.forEach(Option.toArray(followed.next), visit)
        }
      })
    yield* Effect.forEach(roots, visit)
    return { files: seen.size, findings }
  })

const contractFindings = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const here = yield* path.fromFileUrl(new URL(".", import.meta.url))
  const repository = yield* repositoryAt(path.resolve(here, "../../.."))
  // The roots: every TypeScript file under contract/, and the Bun worker the suite spawns.
  const listed = yield* fs.readDirectory(here, { recursive: true })
  const roots = [...listed.filter((name) => name.endsWith(".ts")).map((name) => path.join(here, name)), path.resolve(here, "../worker/program.ts")]
  return yield* walk(repository, roots)
})

describe("the contract suite's import closure", () => {
  platformTest(
    "names only packages a workspace of the repository declares",
    Effect.gen(function* () {
      const { files, findings } = yield* contractFindings
      expect(files).toBeGreaterThan(10)
      expect(findings).toEqual([])
    }),
    hangGuard("short-fixture"),
  )
})
