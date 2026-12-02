// The page keeps what he typed as his own answer on the question he typed it on, through the refreshes the page asks
// for itself: the page is built from its source as it is now (vite, into a scratch folder), run in happy-dom by
// drive.ts on views it serves, and each question's field read after each step. Red when a new view redraws the rows
// (each refresh's messages are new objects): a field drawn again comes back empty, or shows another question's text.
import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { scratch } from "../../../tests/scratch.ts"

const PAGE = import.meta.dir
const A = "question:s:qa"
const B = "question:s:qb"
const C = "question:s:qc"
const TYPED = "port four thousand"

const run = (argv: ReadonlyArray<string>) => {
  const done = Bun.spawnSync([...argv], { cwd: PAGE, stdout: "pipe", stderr: "pipe" })
  if (done.exitCode !== 0) throw new Error(`${argv.join(" ")} exited ${done.exitCode}:\n${done.stdout.toString()}${done.stderr.toString()}`)
  return done.stdout.toString()
}

describe("the page's question rows", () => {
  test(
    "a field keeps its own question's typed answer through a refresh and a reordered view with a question added",
    () => {
      // The page is its own package: its tools are installed from its own lock, as its build installs them.
      if (!existsSync(join(PAGE, "node_modules", ".bin", "vite"))) run([process.execPath, "install", "--frozen-lockfile"])
      using built = scratch("digest-rows-")
      run([join(PAGE, "node_modules", ".bin", "vite"), "build", "--outDir", built.path, "--emptyOutDir", "--logLevel", "error"])
      const js = readdirSync(join(built.path, "assets")).filter((name) => name.endsWith(".js"))
      expect(js).toHaveLength(1)
      const steps = JSON.parse(run([process.execPath, "drive.ts", join(built.path, "assets", js[0]!)]).trim().split("\n").at(-1)!)
      expect(steps.typed).toEqual({ [A]: TYPED, [B]: "" })
      expect(steps.refreshed).toEqual({ [A]: TYPED, [B]: "" })
      expect(steps.reordered).toEqual({ [A]: TYPED, [B]: "", [C]: "" })
    },
    120_000,
  )
})
