// The orchestrate plugin's dock RPC (decider/dock-record.ts `DOCK`) stood in for on the double's server: the units the
// host's ledger holds, landed as a test says a land landed them. The dock reads them as it reads the real plugin's.
import { DOCK, type DockUnit } from "../decider/dock-record.ts"
import { Option } from "effect"
import type { Rpc } from "./server.ts"

/** A land as the plugin writes it: the workspace it pushed, and when (epoch ms). */
export interface Landed {
  readonly path: string
  readonly at: number
}

/** A ledger the dock reads: its RPC, and its lands; or none answering, as a ledger that is down says `unavailable`. */
export const dockLedger = (down: Option.Option<string> = Option.none()) => {
  const units: Array<DockUnit> = []
  const answer = () =>
    Option.match(down, {
      onNone: () => ({ units: [...units] }),
      onSome: (unavailable) => ({ unavailable }),
    })
  const rpc: Rpc = (call) => Option.map(Option.liftPredicate(call, (each) => each.rpcID === DOCK.id && each.method === "units"), answer)
  const landed = (lands: ReadonlyArray<Landed>) => {
    for (const land of lands)
      units.push({ unit: land.path.split("/").at(-1) ?? land.path, run: "run", lane: land.path, phase: "verify", round: 1, status: "landed", landedAt: land.at })
  }
  return { rpc, landed }
}
