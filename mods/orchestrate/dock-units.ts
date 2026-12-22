// The dock's units, as the plugin's dock RPC answers them (decider/dock-record.ts `DOCK`): every unit of the
// repository, and the step of each of the root's children a dock may have to name. A root ends thousands of children and
// runs a few dozen, and every open TUI asks every 2 seconds, so the ledger is asked for the children that run and the
// ones the dock names, never for all of them.
import { ASK_MAX, type DockAsk, type DockUnits } from "@dotfiles/decider/dock-record"
import { Array as Arr, Effect, Option } from "effect"
import { sessionsWhere } from "./ledger-store.ts"
import type { LedgerStore } from "./service.ts"
import { dockStepOf, dockUnitOf } from "./unit-moves.ts"

/** The answer to `ask`, read from `store` as `repo`'s. */
export const dockUnits = (store: Pick<LedgerStore["Service"], "units" | "sessions">, repo: string, ask: DockAsk) => {
  const named = Arr.take(Option.getOrElse(Option.fromUndefinedOr(ask.children), () => []), ASK_MAX)
  return Effect.all([store.units(repo), store.sessions(sessionsWhere({ parent: ask.sessionID, liveOr: named }))], { concurrency: "unbounded" }).pipe(
    Effect.map(([units, children]): DockUnits => ({ units: units.map(dockUnitOf), steps: children.flatMap((child) => Option.toArray(dockStepOf(child))) })),
  )
}
