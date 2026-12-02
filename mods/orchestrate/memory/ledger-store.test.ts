import { Effect } from "effect"
import { ledgerStoreLaws } from "../laws.ts"
import * as MemoryLedgerStore from "./ledger-store.ts"

ledgerStoreLaws("memory LedgerStore", Effect.succeed(MemoryLedgerStore.layer))
