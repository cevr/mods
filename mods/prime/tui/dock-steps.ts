// The steps the dock has from the ledger, kept from one answer to the next. An answer carries the steps of the root's
// children that have not ended and of those the dock named (decider/dock-record.ts `DOCK`), so a child that ends leaves
// the answers and keeps here the step it had. The dock names a row it shows once: the ledger's answer to it, a step or
// none, holds until the child runs again, and a running child is in every answer.
import { ASK_MAX, type DockStep, type DockUnits, stepsOf } from "@dotfiles/decider/dock-record"
import { Equal, Option } from "effect"

export interface DockSteps {
  /** The steps known with `answer`'s, by child: the same map while it says nothing new. */
  readonly take: (answer: Option.Option<DockUnits>) => ReadonlyMap<string, DockStep>
  /** The rows of `shown` to name in the next ask, at most `ASK_MAX`: no step known, none answered, no start loaded. */
  readonly ask: (shown: ReadonlyArray<string>, loaded: (child: string) => boolean) => ReadonlyArray<string>
  /** The ledger answered an ask that named these. */
  readonly answered: (children: ReadonlyArray<string>) => void
}

export function dockSteps(): DockSteps {
  const kept = { known: stepsOf({ units: [] }) }
  const told = new Set<string>()
  return {
    take: (answer) => {
      const given = Option.match(answer, { onNone: () => [], onSome: (each) => [...stepsOf(each)] })
      const fresh = given.filter(([child, step]) => !Equal.equals(kept.known.get(child), step))
      if (fresh.length > 0) kept.known = new Map([...kept.known, ...fresh])
      return kept.known
    },
    ask: (shown, loaded) => shown.filter((child) => !kept.known.has(child) && !told.has(child) && !loaded(child)).slice(0, ASK_MAX),
    answered: (children) => children.forEach((child) => told.add(child)),
  }
}
