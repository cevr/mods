// The seam every plugin's ledger adapter codes against: the host's one ledger (Ergo's `orchestrate` binary) called
// directly, one command at a time. The real one is process/ledger-store.ts `callsLayer`: the server process's one
// shared child, the same child the plugin's own writes and reads go through.
// - `call(tool, args)`: one MCP call of the binary's, made as the adapter's checkout (its `cwd`, unless `args` names
//   one); its answer parsed as JSON. The binary refusing the command is `LedgerRefused`, typed by the binary's kind
//   (`refusal._tag`); a ledger that does not answer, a tool the binary lacks, or a fault of its store or host is
//   `LedgerUnavailable` with the reason.
// - `needs(tools)`: whether the binary offers every one of `tools`. One it lacks fails naming it, and downs only the
//   adapter that asked: the plugin's own tools (ledger-store.ts `NEEDED_TOOLS`) decide whether the ledger is up.
// Fire-and-forget reports go through `LedgerStore.write` with the generic write `Ledger.call(id, tool, args)`, kept
// and tried again as every write is.
import { Context, type Effect, type Schema } from "effect"
import type { LedgerRefused } from "./ledger-store.ts"
import type { LedgerUnavailable } from "./service.ts"

export { LedgerRefused } from "./ledger-store.ts"

/** The host's ledger, called directly. */
export class LedgerCalls extends Context.Service<
  LedgerCalls,
  {
    readonly call: (tool: string, args: Readonly<Record<string, Schema.Json>>) => Effect.Effect<Schema.Json, LedgerRefused | LedgerUnavailable>
    readonly needs: (tools: ReadonlyArray<string>) => Effect.Effect<void, LedgerUnavailable>
  }
>()("dotfiles-opencode/orchestrate/LedgerCalls") {}
