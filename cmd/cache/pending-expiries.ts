// `bun cmd/cache/pending-expiries.ts --since <ISO time> [--agent <name>] [--file <ledger.jsonl>] [--json]`: counts,
// read-only, the ledger's requests that rewrote a five-minute cache which expired while their session waited on work
// of its own pending at its turn's end (mods/cache/pending-expiry.ts). For an implementor it should be 0. Default
// file: ~/.cache/opencode-cache-ledger/ledger.jsonl.
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { argv } from "bun"
import { Console, Effect } from "effect"
import { command } from "@dotfiles/opencode-cache/pending-expiry"

BunRuntime.runMain(command(argv.slice(2)).pipe(Effect.flatMap(Console.log), Effect.provide(BunServices.layer)))
