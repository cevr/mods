// The documents' `Look` over the host's file system: a path exists when the file system says so; one it cannot stat
// is taken as absent, as a nudge names only what it saw.
import { Effect, type FileSystem } from "effect"
import type { Look } from "../documents.ts"

/** Whether a path exists, file or folder, on `fs`. */
export const lookOn = (fs: FileSystem.FileSystem): Look => ({ exists: (target) => fs.exists(target).pipe(Effect.orElseSucceed(() => false)) })
