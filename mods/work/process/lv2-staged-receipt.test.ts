// LV-2 T4a (mods/work/process): a receipt written in a bare terminal with no
// server stages a JSON file under `<git-common-dir>/opencode-receipts/<head>-<tree>.json`
// keyed by the checkout's git `head` and tracked `tree`.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, test } from "bun:test"
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { expect, it } from "effect-bun-test"
import * as ProcessLanding from "./landing.ts"

const GIT_ENV = {
  GIT_AUTHOR_NAME: "LV2 Receipt Test",
  GIT_AUTHOR_EMAIL: "lv2@example.invalid",
  GIT_COMMITTER_NAME: "LV2 Receipt Test",
  GIT_COMMITTER_EMAIL: "lv2@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
}

const gitRun = Effect.fn("Lv2StagedReceipt.gitRun")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const out = yield* spawner.string(
    ChildProcess.make("git", [...args], {
      cwd,
      env: GIT_ENV,
      extendEnv: true,
      forceKillAfter: "5 seconds",
    }),
  )
  return out.trim()
})

const StagedHeader = Schema.Struct({
  head: Schema.String,
  tree: Schema.String,
})
const decodeStagedJson = Schema.decodeUnknownOption(Schema.fromJsonString(StagedHeader))

describe("LV-2 T4 bare-terminal staged receipt writer", () => {
  it.scopedLive(
    "T4a: scriptReceipts with no server writes <git-common-dir>/opencode-receipts/<head>-<tree>.json",
    () =>
      Effect.gen(function* () {
        const files = yield* FileSystem.FileSystem
        const paths = yield* Path.Path
        const root = yield* files.makeTempDirectoryScoped({ prefix: "lv2-t4a-" })
        const homeDir = paths.join(root, "home")
        const laneDir = paths.join(root, "lane")
        yield* files.makeDirectory(homeDir, { recursive: true })
        yield* files.makeDirectory(laneDir, { recursive: true })

        yield* gitRun(laneDir, ["init", "-q", "-b", "feat/u1"])
        yield* files.writeFileString(paths.join(laneDir, "app.txt"), "hello lv-2\n")
        yield* gitRun(laneDir, ["add", "app.txt"])
        yield* gitRun(laneDir, ["commit", "-q", "-m", "init lane"])

        const bareEnv = {
          ...GIT_ENV,
          HOME: homeDir,
          ORCHESTRATE_BIN: paths.join(root, "no-orchestrate-binary"),
          ORCHESTRATE_STORE: paths.join(root, "no-ledger.db"),
        }

        const snap = yield* ProcessLanding.receipts("", bareEnv).snapshot(laneDir)
        const commonDir = yield* gitRun(laneDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
        const stagedPath = paths.join(commonDir, "opencode-receipts", `${snap.head}-${snap.tree}.json`)

        const outcome = yield* Effect.promise(() =>
          ProcessLanding.scriptReceipts(
            laneDir,
            "round",
            [{ command: "attested: focused unit checks", exit: 0 }],
            { env: bareEnv },
          ),
        )
        expect(outcome.checks).toHaveLength(1)
        expect(outcome.checks[0]?.code).toBe(0)

        const stagedExists = yield* files.exists(stagedPath)
        expect(stagedExists).toBe(true)

        if (stagedExists) {
          const text = yield* files.readFileString(stagedPath)
          const parsed = decodeStagedJson(text)
          expect(Option.isSome(parsed)).toBe(true)
          expect(parsed).toEqual(Option.some({ head: snap.head, tree: snap.tree }))
        }
      }).pipe(Effect.provide(BunServices.layer)),
  )

  test.todo(
    "LV-2 open question (mods/work): do post-land bare-terminal receipts (kind 'accept' or 'deep' run after land completes) also stage under <git-common-dir>/opencode-receipts/ or stay outside the session log?",
  )
})
