// The home prepares a box's Codex request as the fork prepares a local one (cmd/pool/chatgpt/box.ts), by a copy: the fork's
// preparing acts on OpenCode's own session request, which a box's wire request never passes through. This test holds the
// copy to the fork: it reads the linked fork's OpenAI plugin (OPENCODE_DEV) and finds each fact the copy mirrors in it.
// A fork that changes one turns this red, naming the fact to mirror again.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Config, Effect, FileSystem, Path } from "effect"
import { describe, expect, it } from "effect-bun-test"
import { MIRRORED } from "../cmd/pool/chatgpt/box-facts.ts"
import { externalInput } from "./read-path.ts"
import { forkRuns } from "./scratch.ts"

const PLUGIN = "packages/core/src/plugin/provider/openai.ts"

describe.skipIf(!forkRuns)("a box's Codex request is prepared as the linked fork prepares a local one", () => {
  it.live.layer(BunServices.layer)("each fact the home's preparer mirrors still stands in the fork's OpenAI plugin", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const fork = yield* Config.String("OPENCODE_DEV")
      const source = yield* fs.readFileString(externalInput(path.join(fork, PLUGIN)))
      const missing = MIRRORED.filter((each) => !source.includes(each.forkText)).map((each) => `${each.fact}: ${PLUGIN} no longer says ${each.forkText}; mirror it again in cmd/pool/chatgpt/box.ts`)
      expect(missing).toEqual([])
    }))
})
