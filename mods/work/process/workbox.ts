// Workbox over its own scripts, run as child processes: `workrift <command>`
// and `workbox-rift-storage --check` with `df -h` of the Rift file system
// (WORKBOX_RIFT_MOUNT, else /workspaces). Without `workrift` (the Mac) every
// command fails NotOnWorkbox; without `workbox-rift-storage` the storage
// action says the check is not available on this host. `prune` only ever runs as `--dry-run`.
import { Effect, Layer, Option } from "effect"
import { NotOnWorkbox, Workbox, type WorkboxCommand } from "../service.ts"
import { answer, commands, type Ran } from "./command.ts"

/** What the storage action says on a host without `workbox-rift-storage`. */
const NOT_AVAILABLE = "workbox-rift-storage is not available on this host: no storage check ran"

export interface Options {
  /** Whether this host has the workbox's scripts on PATH. */
  readonly workrift: boolean
  /** Variables added to every command's environment (a test's PATH). */
  readonly env?: Readonly<Record<string, string>>
}

/** The `workrift` arguments for `command`; `storage` is not a workrift command. */
export const argv = (command: Exclude<WorkboxCommand, { readonly _tag: "storage" }>): ReadonlyArray<string> => {
  switch (command._tag) {
    case "init":
      return ["workrift", "init", command.repository, ...(command.path === undefined ? [] : [command.path])]
    case "prune":
      return ["workrift", "prune", "--dry-run"]
    default:
      return ["workrift", command._tag]
  }
}

export const layer = (options: Options) => {
  const { run, spawn } = commands(options.env)
  const mount = options.env?.["WORKBOX_RIFT_MOUNT"] ?? process.env["WORKBOX_RIFT_MOUNT"] ?? "/workspaces"

  const runCommand = Effect.fn("Workbox.run")(function* (command: WorkboxCommand, cwd: string, source?: string) {
    if (!options.workrift) return yield* new NotOnWorkbox({ command: command._tag })
    if (command._tag === "storage") {
      // A workbox made without the storage script (a new host) cannot start it: it says so, never a spawn error.
      const storage = ["workbox-rift-storage", "--check"]
      const checked = yield* spawn(storage, cwd).pipe(
        Effect.map(Option.some),
        Effect.orElseSucceed(() => Option.none<Ran>()),
        Effect.flatMap(Option.match({ onNone: () => Effect.succeed(NOT_AVAILABLE), onSome: answer(storage) })),
      )
      const used = yield* run(["df", "-h", mount], cwd)
      return `${checked.trimEnd()}\n${used.trimEnd()}\n`
    }
    return yield* run(argv(command), cwd, source === undefined ? {} : { WORKRIFT_SOURCE: source })
  })

  return Layer.succeed(Workbox, Workbox.of({ run: runCommand }))
}
