// @reads all
// @reads-reason computed read at mods/pool/anthropic/store/store.ts: names: readdirSync, read: (path) => readFileSync(path, "utf8"),
import { Effect } from "effect"
import { slotFilesLaws } from "../anthropic/store/files-laws.ts"
import * as MemorySlots from "./slots.ts"

slotFilesLaws(
  "memory slots",
  Effect.sync(() => ({ files: MemorySlots.make().files, dir: "/law/store" })),
)
