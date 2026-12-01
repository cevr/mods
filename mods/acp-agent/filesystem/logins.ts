// The logins' homes on disk: one folder per login under `parent`, each one mode
// 700 and used as agy's HOME. agy writes its sign-in inside the folder, and this
// code never opens a file there: it only lists the folders, names a label's
// folder, and makes a new one.
import { Effect, FileSystem, Layer, Path } from "effect"
import * as TuiDirs from "@dotfiles/decider/tui-dirs"
import { LABEL } from "../logins.ts"
import { LoginHomes, LoginsFailed } from "../service.ts"

/** The logins' parent folder beneath the user's state folder: `~/.local/state/opencode-agy`. */
export const PARENT = "opencode-agy"

/** The logins' parent folder when none is named: PARENT in the user's state folder. */
export const defaultParent = Effect.gen(function* () {
  const path = yield* Path.Path
  return path.join(TuiDirs.dirs().state, PARENT)
})

export const layer = (parent: string) =>
  Layer.effect(
    LoginHomes,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = (label: string) => path.join(parent, label)
      const failed = (what: string) => (error: { readonly message: string }) => new LoginsFailed({ message: `${what}: ${error.message}` })

      const labels = Effect.gen(function* () {
        if (!(yield* fs.exists(parent))) return []
        const names = yield* fs.readDirectory(parent)
        const dirs = yield* Effect.filter(names.filter((name) => LABEL.test(name)), (name) =>
          fs.stat(home(name)).pipe(
            Effect.map((info) => info.type === "Directory"),
            Effect.orElseSucceed(() => false),
          ),
        )
        return dirs.toSorted()
      }).pipe(Effect.mapError(failed("the agy logins could not be listed")))

      const made = (label: string) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(parent, { recursive: true, mode: 0o700 })
          yield* fs.chmod(parent, 0o700)
          yield* fs.makeDirectory(home(label), { recursive: true, mode: 0o700 })
          yield* fs.chmod(home(label), 0o700)
          return home(label)
        }).pipe(Effect.mapError(failed(`the agy login ${label} could not be made`)))

      const make = (label: string) =>
        Effect.succeed(label).pipe(
          Effect.filterOrFail(
            (wanted) => LABEL.test(wanted),
            () => new LoginsFailed({ message: `"${label}" is not a login label (lower-case letters, digits and dashes)` }),
          ),
          Effect.flatMap(made),
        )

      return LoginHomes.of({ labels, home, make })
    }),
  )
