// Where the plugin's ledger writes say they come from: the repository's name, as git names it for this checkout (its
// origin's last path segment, else the base checkout's folder for a workspace `work` made, else the checkout's own),
// and the host's name. Every checkout and workspace of one repository on a host writes under one name.
import { Effect, Layer, Option, Path } from "effect"
import { nameOfOrigin } from "../repo-key.ts"
import { LedgerPlace } from "../service.ts"
import { baseOf, gitOut } from "../sqlite/record.ts"

/** The repository's name for the checkout at `checkout`. */
export const repoNameOf = (checkout: string) =>
  Effect.gen(function* () {
    const origin = Option.flatMap(yield* gitOut(checkout, ["config", "--get", "remote.origin.url"]), nameOfOrigin)
    if (Option.isSome(origin)) return origin.value
    const path = yield* Path.Path
    const top = Option.getOrElse(yield* gitOut(checkout, ["rev-parse", "--show-toplevel"]), () => checkout)
    return path.basename(yield* baseOf(top))
  })

export const layer = (checkout: string, host: string) => Layer.effect(LedgerPlace, Effect.map(repoNameOf(checkout), (repo) => LedgerPlace.of({ repo, host })))
