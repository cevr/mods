// The orchestrate plugin's dock RPC (decider/dock-record.ts `DOCK`) stood in for on the double's server: the units the
// host's ledger holds, landed as a test says a land landed them, and the steps it says children run or ran, an ended child's given only to an ask that names it. The dock reads them as it reads the real plugin's.
import { DOCK, DockAsk, type DockStep, type DockUnit } from "../decider/dock-record.ts"
import { Option, Schema } from "effect"
import type { Rpc } from "./server.ts"

/** A land as the plugin writes it: the workspace it pushed, and when (epoch ms). */
export interface Landed {
  readonly path: string
  readonly at: number
}

const decodeAsk = Schema.decodeUnknownOption(DockAsk)

/** A ledger the dock reads: its RPC, its lands and its children's steps; or none answering, as a ledger that is down says `unavailable`. */
export const dockLedger = (down: Option.Option<string> = Option.none()) => {
  const units: Array<DockUnit> = []
  const steps: Array<DockStep> = []
  const past: Array<DockStep> = []
  const answer = ({ input }: Parameters<Rpc>[0]) =>
    Option.match(down, {
      onNone: () => {
        const named = Option.getOrElse(Option.flatMap(decodeAsk(input), (ask) => Option.fromUndefinedOr(ask.children)), (): ReadonlyArray<string> => [])
        return { units: [...units], steps: [...steps, ...past.filter((step) => named.includes(step.child))] }
      },
      onSome: (unavailable) => ({ unavailable }),
    })
  const rpc: Rpc = (call) => Option.map(Option.liftPredicate(call, (each) => each.rpcID === DOCK.id && each.method === "units"), answer)
  const landed = (lands: ReadonlyArray<Landed>) => {
    for (const land of lands)
      units.push({ unit: land.path.split("/").at(-1) ?? land.path, run: "run", lane: land.path, phase: "verify", round: 1, status: "landed", landedAt: land.at })
  }
  const runs = (step: DockStep) => void steps.push(step)
  const ran = (step: DockStep) => void past.push(step)
  return { rpc, landed, runs, ran }
}
