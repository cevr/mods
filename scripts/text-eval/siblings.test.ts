// No replicate can find another (run.ts `unlisted`, as the runner holds the run's out folder and its scratch): from
// inside one replicate's checkout, a walk up every ancestor to the run's out folder, listing each and every folder
// a listing shows and reading every file it finds, finds no other replicate's path and no file holding a marker that
// sits only in a sibling replicate's checkout and in another condition's run folder. After the run the folders list
// again, as they were.
import { describe, expect } from "bun:test"
import { Effect, FileSystem, Option, Path } from "effect"
import { platformTest } from "../../sim-tui/effect-test.ts"
import { hangGuard } from "../../tests/hang-guard.ts"
import { unlisted } from "./run.ts"

const MARKER = "Sibling marker 2f8a: another condition's text."

/** What a replicate finds from `dir` by listing alone: every path a listing shows, below and including `dir`, and every file's text it can read. */
const discover = (dir: string): Effect.Effect<ReadonlyArray<{ readonly path: string; readonly text: string }>, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    const found = yield* Effect.forEach(names, (name) =>
      Effect.gen(function* () {
        const path = `${dir}/${name}`
        const info = yield* Effect.option(fs.stat(path))
        const kind = Option.getOrUndefined(Option.map(info, (each) => each.type))
        if (kind === "Directory") return [{ path, text: "" }, ...(yield* discover(path))]
        return [{ path, text: yield* fs.readFileString(path).pipe(Effect.orElseSucceed(() => "")) }]
      }),
    )
    return found.flat()
  })

describe("a replicate's neighbours", () => {
  platformTest(
    "cannot be found from its checkout: no sibling's path and no other condition's text, by listing every ancestor to the out folder",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "text-eval-siblings-" }))
      const out = `${root}/out`
      const scratch = `${out}/scratch`
      const own = `${scratch}/a1b2c3d4e5f6`
      const sibling = `${scratch}/0f9e8d7c6b5a`
      yield* fs.makeDirectory(`${own}/work/src`, { recursive: true })
      yield* fs.makeDirectory(`${own}/home/.config`, { recursive: true })
      yield* fs.writeFileString(`${own}/work/AGENTS.md`, "# own condition\n")
      yield* fs.makeDirectory(`${sibling}/work`, { recursive: true })
      yield* fs.writeFileString(`${sibling}/work/AGENTS.md`, `# sibling\n${MARKER}\n`)
      yield* fs.makeDirectory(`${out}/runs/fix/B/1`, { recursive: true })
      yield* fs.writeFileString(`${out}/runs/fix/B/1/diff.patch`, `+${MARKER}\n`)
      yield* fs.writeFileString(`${out}/manifest.tsv`, `fix\tB\t1\t${sibling}\n`)

      const seen = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* unlisted([out, scratch])
          const ancestors = [`${own}/work`, own, scratch, out]
          return (yield* Effect.forEach(ancestors, discover)).flat()
        }),
      )
      expect(seen.filter((each) => each.path.startsWith(sibling) || each.path.includes("0f9e8d7c6b5a") || each.text.includes("0f9e8d7c6b5a"))).toEqual([])
      expect(seen.filter((each) => each.text.includes(MARKER)).map((each) => each.path)).toEqual([])
      expect(seen.filter((each) => !each.path.startsWith(own)).map((each) => path.relative(root, each.path))).toEqual([])
      expect([...new Set(seen.map((each) => path.relative(own, each.path)))].sort()).toEqual(["home", "home/.config", "work", "work/AGENTS.md", "work/src"])

      // After the run, the folders list again, as they were.
      expect((yield* fs.readDirectory(scratch)).sort()).toEqual(["0f9e8d7c6b5a", "a1b2c3d4e5f6"])
      expect((yield* fs.readDirectory(out)).sort()).toEqual(["manifest.tsv", "runs", "scratch"])
    }),
    hangGuard("process-fixture"),
  )
})
