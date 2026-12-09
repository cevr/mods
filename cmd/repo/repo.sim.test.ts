// The repo plugin on the simulated host (sim/world.ts): `cmd/repo/server.ts`'s `make` over okra's memory store
// (mods/repo/memory/okra.ts), driven by the verify model (sim/verify-world.ts `worldScript`). The agent fetches a
// repository with `repo` and asks its path: both answer the one directory, which the store holds.
import { describe } from "bun:test"
import { Effect } from "effect"
import * as MemoryOkra from "@dotfiles/opencode-repo/memory/okra"
import * as Read from "../../sim/readings.ts"
import { simulationRunner } from "../../sim/seed.ts"
import { worldScript } from "../../sim/verify-world.ts"
import * as World from "../../sim/world.ts"
import { make } from "./server.ts"

const { seeded } = simulationRunner("cmd/repo/repo.sim.test.ts")

const FETCH = 'verify: call repo {"action":"fetch","spec":"cevr/okra"}'
const PATH = 'verify: call repo {"action":"path","spec":"cevr/okra"}'

describe("the repo plugin on the world", () => {
  seeded("the agent fetches a repository with repo and its path answers the same directory", ({ seed, expect }) =>
    Effect.gen(function* () {
      const world = World.make({ seed, script: worldScript })
      const cache = MemoryOkra.world(30)
      yield* world.load(make(() => MemoryOkra.layer(cache)), { directory: "/code/app" })
      const root = yield* world.session("/code/app", { title: "Repo root" })

      yield* world.prompt(root, FETCH)
      yield* world.until(() => Read.texts(world, root).length === 1 && Read.idle(world, root), 60_000)
      const directory = "/cache/repo/cevr/okra"
      expect(Read.answers(world, root, "repo")[0]).toStartWith(`${directory}\ncevr/okra: fetched;`)
      expect([...cache.entries.values()].map((held) => held.cached.path)).toEqual([directory])

      yield* world.prompt(root, PATH)
      yield* world.until(() => Read.texts(world, root).length === 2 && Read.idle(world, root), 60_000)
      expect(Read.answers(world, root, "repo")[1]).toStartWith(`${directory}\n`)
    }),
  )
})
