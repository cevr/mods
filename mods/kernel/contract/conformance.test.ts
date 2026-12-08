// @reads all
// @reads-reason computed read at mods/kernel/contract/driver.ts: for await (const chunk of Bun.file(responses).stream())
// The worker conformance suite (WORKER-CONTRACT.md): one test per obligation,
// run against a real worker process over the real frames. The worker is
// `KERNEL_WORKER` (a JSON argv) with its cells from the `KERNEL_WORKER_ENGINE`
// column of engines.ts; by default the Bun worker the plugin starts.
import { describe, test } from "bun:test"
import { commandFromEnv } from "./engines.ts"
import { inScratch, OBLIGATIONS } from "./obligations.ts"

const command = commandFromEnv()

describe(`the ${command.engine} worker`, () => {
  for (const each of OBLIGATIONS) test(`${each.id} ${each.title}`, () => inScratch(command, each.check), 30_000)
})
