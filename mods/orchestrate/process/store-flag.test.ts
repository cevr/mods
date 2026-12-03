// No call of the `orchestrate` binary names no store: one that does opens, and migrates, the host's own ledger
// (`--help` included). Every way the tests and the plugin start it (tests/ledger-store-flag.driver.ts: the test seam,
// the scenario runner's options, the plugin's client) runs under a scratch HOME, through a binary that records its
// arguments: each call names `--store`, and nothing appears in HOME.
import { describe, expect, test } from "bun:test"
import { env } from "bun"
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { LEDGER_BINARY, ledgerKnowsProjects } from "../../../tests/ledger.ts"

const real = ledgerKnowsProjects(LEDGER_BINARY)
const decodeCall = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))

if (!real) test.skip(`SKIPPED the --store law: no orchestrate binary that knows projects at ${LEDGER_BINARY}`, () => {})

describe.skipIf(!real)("every call of the orchestrate binary names its store", () => {
  platformTest(
    "the test seam, the scenario runner's options and the plugin's client, under a scratch HOME: --store on each call, nothing in HOME",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "ledger-store-flag-" })
      const home = path.join(scratch, "home")
      yield* fs.makeDirectory(home)
      const log = path.join(scratch, "argv.log")
      const wrapper = path.join(scratch, "orchestrate")
      yield* fs.writeFileString(
        wrapper,
        [
          "#!/usr/bin/env bun",
          `require("node:fs").appendFileSync("${log}", JSON.stringify(Bun.argv.slice(2)) + "\\n")`,
          `const child = Bun.spawn(["${LEDGER_BINARY}", ...Bun.argv.slice(2)], { stdin: "inherit", stdout: "inherit", stderr: "inherit" })`,
          "process.exit(await child.exited)",
        ].join("\n"),
      )
      yield* fs.chmod(wrapper, 0o755)
      const driver = path.join(path.dirname(path.dirname(path.dirname(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url)))))), "tests/ledger-store-flag.driver.ts")
      // The child's own HOME, no XDG_STATE_HOME, and no bun cache: nothing of its own lands in HOME but what the binary makes.
      const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => key !== "XDG_STATE_HOME" && key !== "NODE_ENV"))
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const said = yield* spawner.string(
        ChildProcess.make("bun", [driver, path.join(scratch, "work")], { env: { ...childEnv, HOME: home, ORCHESTRATE_BIN: wrapper, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }, forceKillAfter: "5 seconds" }),
      )
      const calls = (yield* fs.readFileString(log)).trim().split("\n").map((line) => Option.getOrElse(decodeCall(line), (): ReadonlyArray<string> => [line]))
      const inHome = yield* fs.readDirectory(home, { recursive: true })
      expect({
        ran: said.includes('"sessions":["ses_flag"]') && said.includes('"knows":true'),
        enough: calls.length >= 5,
        unnamed: calls.filter((args) => !args.includes("--store")),
        inHome,
      }).toEqual({ ran: true, enough: true, unnamed: [], inHome: [] })
    }),
    hangGuard("local-pair"),
  )
})
