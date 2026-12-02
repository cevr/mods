// Capturing what a review shows, on real files and a real git repository in a
// scratch directory (the host's FileSystem, Path and processes): a plan by a
// path inside the worktree, refused outside it or when it is no Markdown file;
// each diff source labelled for the snapshot it took; nothing read from the
// owner's git config. Paths with spaces, quotes and Unicode are plain paths;
// flag lookalikes, control characters and links out of the tree are refused.
import { expect } from "bun:test"
import { Context, Effect, FileSystem, Layer, Path } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { hostServices } from "../../../sim/host-services.ts"
import * as Seed from "../../../sim/seed.ts"
import { ChangeSource, Sources } from "../service.ts"
import { layer, PLAN_MAX_BYTES, titleOf } from "./source.ts"

const GIT = "/usr/bin/git"
const ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
}

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
    spawner.string(ChildProcess.make(GIT, args, { cwd, env: ENV, extendEnv: true, stdin: "ignore", forceKillAfter: "2 seconds" })),
  )

/** A scratch repository: `notes.md` committed on main, a feature branch with one more commit. */
const repo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "leaf-source-" })
  const work = `${dir}/work`
  yield* fs.makeDirectory(work)
  yield* git(work, "init", "-q", "-b", "main")
  yield* fs.writeFileString(`${work}/notes.md`, "# Plan\n\n1. First.\n")
  yield* fs.writeFileString(`${work}/code.ts`, "export const a = 1\n")
  yield* git(work, "add", ".")
  yield* git(work, "commit", "-q", "-m", "base")
  yield* git(work, "checkout", "-q", "-b", "feature")
  yield* fs.writeFileString(`${work}/code.ts`, "export const a = 2\n")
  yield* git(work, "commit", "-q", "-am", "feature")
  const services = yield* Layer.build(layer(GIT))
  return { dir, work, sources: Context.get(services, Sources) }
})

const run = <A, E>(body: (fixture: Effect.Success<typeof repo>) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>) =>
  Effect.scoped(Effect.flatMap(repo, body)).pipe(Effect.provide(hostServices))

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const codeOf = <A>(effect: Effect.Effect<A, { readonly code: string }>) => Effect.map(Effect.flip(effect), (refused) => refused.code)

Seed.simulationTest(
  "a plan inside the worktree is read by its real path, with odd but plain names",
  run(({ work, sources }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const plan = yield* sources.plan(work, "notes.md")
      expect(text(plan.bytes)).toBe("# Plan\n\n1. First.\n")
      expect(plan.label).toBe("plan notes.md")
      for (const name of ["it's a plan.md", "plän ü.md", 'say "hi".md', "sub dir/deep.MD", "..draft.md", "sub dir/..hidden.md"]) {
        yield* fs.makeDirectory(`${work}/sub dir`, { recursive: true })
        yield* fs.writeFileString(`${work}/${name}`, `# ${name}\n`)
        expect(text((yield* sources.plan(work, name)).bytes)).toBe(`# ${name}\n`)
      }
      // The bytes are taken at the call: an edit after it changes nothing captured.
      const before = yield* sources.plan(work, "notes.md")
      yield* fs.writeFileString(`${work}/notes.md`, "# Changed\n")
      expect(text(before.bytes)).toBe("# Plan\n\n1. First.\n")
    }),
  ),
)

Seed.simulationTest(
  "a plan outside the worktree, through a link, of another kind, empty, too big or flag-like is refused",
  run(({ dir, work, sources }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(`${dir}/outside.md`, "# Out\n")
      yield* fs.symlink(`${dir}/outside.md`, `${work}/link.md`)
      yield* fs.makeDirectory(`${work}/folder.md`)
      yield* fs.writeFileString(`${work}/empty.md`, "  \n")
      yield* fs.writeFileString(`${work}/notes.txt`, "x")
      yield* fs.writeFileString(`${work}/-flag.md`, "# Flag\n")
      yield* fs.writeFile(`${work}/big.md`, new Uint8Array(PLAN_MAX_BYTES + 1).fill(65))
      for (const given of ["../outside.md", `${dir}/outside.md`, "link.md", "folder.md", "notes.txt", "-flag.md", "missing.md", "big.md", "", "a\u0007.md", "/dev/null"])
        expect([given, yield* codeOf(sources.plan(work, given))]).toEqual([given, "invalid_source"])
      expect(yield* codeOf(sources.plan(work, "empty.md"))).toBe("empty")
      expect(titleOf("-x.md")).toBe("x.md")
      expect(titleOf("☃")).toBe("plan.md")
    }),
  ),
)

Seed.simulationTest(
  "each diff source is the snapshot its label names; untracked files are in none of them",
  run(({ work, sources }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      expect(yield* codeOf(sources.changes(work, ChangeSource.cases.working.make({})))).toBe("empty")
      expect(yield* codeOf(sources.changes(work, ChangeSource.cases.staged.make({})))).toBe("empty")
      yield* fs.writeFileString(`${work}/untracked.ts`, "new\n")
      expect(yield* codeOf(sources.changes(work, ChangeSource.cases.working.make({})))).toBe("empty")
      yield* fs.writeFileString(`${work}/code.ts`, "export const a = 3\n")
      const working = yield* sources.changes(work, ChangeSource.cases.working.make({}))
      expect(working.label).toBe("changes (working tree: tracked, unstaged)")
      expect(text(working.bytes)).toContain("+export const a = 3")
      expect(text(working.bytes)).not.toContain("untracked")
      yield* git(work, "add", "code.ts")
      expect(yield* codeOf(sources.changes(work, ChangeSource.cases.working.make({})))).toBe("empty")
      const staged = yield* sources.changes(work, ChangeSource.cases.staged.make({}))
      expect(staged.label).toBe("changes (staged: the index)")
      expect(text(staged.bytes)).toContain("+export const a = 3")
      const branch = yield* sources.changes(work, ChangeSource.cases.branch.make({ base: "main" }))
      expect(branch.label).toMatch(/^changes \(branch: main at [0-9a-f]{8} to HEAD [0-9a-f]{8}\)$/)
      expect(text(branch.bytes)).toContain("+export const a = 2")
      // No origin here: the default base is main, as Leaf resolves one.
      expect(text((yield* sources.changes(work, ChangeSource.cases.branch.make({}))).bytes)).toContain("+export const a = 2")
      const range = yield* sources.changes(work, ChangeSource.cases.range.make({ from: "main", to: "feature", mergeBase: true }))
      expect(range.label).toMatch(/^changes \(range [0-9a-f]{8}\.\.[0-9a-f]{8}\)$/)
      expect(text(range.bytes)).toContain("-export const a = 1")
      yield* fs.writeFileString(`${work}/fix.patch`, text(range.bytes))
      expect((yield* sources.changes(work, ChangeSource.cases.patch.make({ path: "fix.patch" }))).label).toBe("changes (patch fix.patch)")
      // A patch is what parses as one, not what its name says.
      yield* fs.writeFileString(`${work}/ordinary.patch`, "This is not a patch.\nIt only ends in .patch.\n")
      expect(yield* codeOf(sources.changes(work, ChangeSource.cases.patch.make({ path: "ordinary.patch" })))).toBe("invalid_source")
      yield* fs.writeFileString(`${work}/torn.diff`, text(range.bytes).split("\n").slice(0, -3).join("\n"))
      expect(yield* codeOf(sources.changes(work, ChangeSource.cases.patch.make({ path: "torn.diff" })))).toBe("invalid_source")
    }),
  ),
)

Seed.simulationTest(
  "a bad ref, a flag-like ref, no base and no repository are refused before any diff",
  run(({ dir, work, sources }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      for (const ref of ["--output=/tmp/x", "nope", "main..feature", "HEAD\n"])
        expect([ref, yield* codeOf(sources.changes(work, ChangeSource.cases.range.make({ from: ref, to: "HEAD" })))]).toEqual([ref, "invalid_source"])
      yield* git(work, "branch", "-q", "-m", "main", "trunk")
      expect(yield* codeOf(sources.changes(work, ChangeSource.cases.branch.make({})))).toBe("invalid_source")
      yield* fs.makeDirectory(`${dir}/plain`)
      expect(yield* codeOf(sources.changes(`${dir}/plain`, ChangeSource.cases.working.make({})))).toBe("invalid_source")
      expect(yield* codeOf(sources.changes(work, ChangeSource.cases.patch.make({ path: "notes.md" })))).toBe("invalid_source")
    }),
  ),
)
