// The cells the conformance suite runs, one column per engine. The suite's
// tests name a cell by its purpose and read only this table, so a new engine
// is a new column (and a command), never a change to a test body. Every
// source and every engine-specific expected text lives here.
import { join } from "node:path"
import type { Command } from "./driver.ts"

export interface Cells {
  /** Prints "hello" through the engine's console, then ends on the value 42. */
  readonly printAndValue: { readonly source: string; readonly display: string }
  /** Writes `text` to the process's stdout outside the console. */
  readonly rawStdout: { readonly source: string; readonly text: string }
  /** Binds `name` to 41. */
  readonly bind: { readonly source: string; readonly name: string }
  /** Ends on the binding `bind` made plus one: displays "42". */
  readonly readBind: { readonly source: string; readonly display: string }
  /** Binds `name` to 7, then throws an error whose text has `message`. */
  readonly throwAfterBind: { readonly source: string; readonly name: string; readonly message: string }
  /** Ends on that binding: displays "7". */
  readonly readThrown: { readonly source: string; readonly display: string }
  /** Calls tool `tool` with `input`, awaits it and ends on its result's `n` field. */
  readonly callTool: { readonly source: string; readonly tool: string; readonly input: unknown }
  /** Calls `tool`, catches its failure and ends on the failure's message. */
  readonly callFails: { readonly source: string; readonly tool: string }
  /** Starts `count` calls of `tool` (input `{ i }`) without awaiting any, then awaits them all; ends on their count. */
  readonly parallel: { readonly source: (count: number) => string; readonly tool: string }
  /** Calls a tool the listing lacks and catches the error: ends on whether it threw ("true"). */
  readonly unknownTool: { readonly source: string; readonly display: string }
  /** Ends on a record of two un-awaited calls of `tool`: the display shows both results. */
  readonly settledValue: { readonly source: string; readonly tool: string }
  /** Attaches a.png, b.png, then a.png again. */
  readonly attach: { readonly source: string; readonly files: ReadonlyArray<string> }
  /** Binds `kept` to plain data and `live` to something live (a promise or a coroutine) the store cannot carry. */
  readonly keptAndLive: { readonly source: string; readonly kept: string; readonly live: string }
  /** Ends on `kept`'s data: displays `display`. */
  readonly readKept: { readonly source: string; readonly display: string }
  /** Awaits a call of `tool` the host replies `running` (held past its hold); catches and ends on the handle's id. */
  readonly held: { readonly source: string; readonly tool: string }
  /** Awaits one call of `tool` that the host never answers. */
  readonly awaitForever: { readonly source: string; readonly tool: string }
  /** Computes forever without yielding. */
  readonly spin: { readonly source: string }
}

const bun: Cells = {
  printAndValue: { source: 'console.log("hello"); 6 * 7', display: "hello\n42" },
  rawStdout: { source: 'process.stdout.write("raw\\n"); 1', text: "raw\n" },
  bind: { source: "let answer = 41", name: "answer" },
  readBind: { source: "answer + 1", display: "42" },
  throwAfterBind: { source: 'let before = 7; throw new Error("boom")', name: "before", message: "boom" },
  readThrown: { source: "before", display: "7" },
  callTool: { source: "(await tools.echo({ n: 5 })).n", tool: "echo", input: { n: 5 } },
  callFails: { source: "let failed; try { await tools.echo({}) } catch (error) { failed = error.message }; failed", tool: "echo" },
  parallel: {
    source: (count) => `const all = Array.from({ length: ${count} }, (_, i) => tools.echo({ i })); (await Promise.all(all)).length`,
    tool: "echo",
  },
  unknownTool: { source: "let threw = false; try { await tools.missing({}) } catch { threw = true }; threw", display: "true" },
  settledValue: { source: "({ a: tools.echo({ n: 1 }), b: tools.echo({ n: 2 }) })", tool: "echo" },
  attach: { source: 'attach("a.png", "b.png", "a.png")', files: ["a.png", "b.png"] },
  keptAndLive: { source: "let kept = { list: [1, 2] }; let live = new Promise(() => {})", kept: "kept", live: "live" },
  readKept: { source: "kept.list.join(',')", display: "1,2" },
  held: { source: "let id; try { await tools.echo({}) } catch (error) { id = error.handle.id }; id", tool: "echo" },
  awaitForever: { source: "await tools.echo({})", tool: "echo" },
  spin: { source: "for (;;) {}" },
}

/** The columns: one per engine. */
export const ENGINES: Readonly<Record<string, Cells>> = { bun }

/** The Bun worker, started as the plugin starts it (worker/workers.ts `spawn`). */
export const BUN_WORKER: Command = {
  argv: [process.execPath, "--config=/dev/null", "--no-env-file", join(import.meta.dir, "..", "worker", "program.ts")],
  engine: "bun",
}

/**
 * The worker under test: `KERNEL_WORKER` (a JSON array: the program and its arguments) and
 * `KERNEL_WORKER_ENGINE` (its column), else the Bun worker.
 */
export const commandFromEnv = (): Command => {
  const argv = process.env.KERNEL_WORKER
  if (argv === undefined || argv === "") return BUN_WORKER
  const parsed: unknown = JSON.parse(argv)
  if (!Array.isArray(parsed) || !parsed.every((each) => typeof each === "string")) throw new Error("KERNEL_WORKER must be a JSON array of strings")
  return { argv: parsed, engine: process.env.KERNEL_WORKER_ENGINE ?? "bun" }
}

export const cellsOf = (command: Command): Cells => {
  const cells = ENGINES[command.engine]
  if (cells === undefined) throw new Error(`no cells for the engine ${command.engine}`)
  return cells
}
