// The eval's pool over a login store in today's layout (`<dir>/.slots/anthropic/<label>`, each slot as the store's
// own `encodeRefresh` writes it, at the path its own `slotPath` names): the accounts it may use are the store's from
// the moment it opens, before any pace or request, so a run can count them first (kernel-eval's --check).
import { BunServices } from "@effect/platform-bun"
import { Effect, FileSystem, Path } from "effect"
import { expect, it } from "effect-bun-test"
import { encodeRefresh, slotPath } from "../../mods/pool/anthropic/store/store.ts"
import { Pool, storeSource } from "./pool.ts"

const NOW = Date.UTC(2026, 11, 9, 12)
const HOUR = 3_600_000

/** A sign-in the store owns, as a slot file holds it. */
const owned = (label: string) =>
  encodeRefresh(
    { type: "oauth", access: `access-${label}`, refresh: `refresh-${label}`, expires: NOW + HOUR, metadata: { owner: "eval" }, signedInAt: NOW },
    { access: `access-${label}`, refresh: `refresh-${label}`, expires: NOW + HOUR },
  )

it.live.layer(BunServices.layer)("a pool opened on a login store lists its accounts at once", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "eval-store-" })
      yield* Effect.forEach(
        ["work", "home"],
        (label) => {
          const file = slotPath(dir, label)
          return fs.makeDirectory(path.dirname(file), { recursive: true }).pipe(Effect.andThen(fs.writeFileString(file, owned(label))))
        },
        { discard: true },
      )
      expect(storeSource(dir).list()).toEqual(["store:home", "store:work"])
      expect(new Pool({ source: storeSource(dir), now: () => NOW }).accounts).toEqual(["store:home", "store:work"])
    }),
  ),
)
