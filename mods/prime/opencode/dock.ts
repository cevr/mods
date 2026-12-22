// The Host's dock read (tui/host.ts): the units of the root's repository as the host's ledger holds them, over the
// orchestrate plugin's dock RPC (decider/dock-record.ts `DOCK`), read as reading.ts says (at once, on every `changed`
// event for the session and every 2 seconds, the last reading kept when a read fails). An answer that does not read is
// none, as no answer is: the dock then shows its rows with no land.
import { decodeDockUnits, DOCK, type DockUnits } from "@dotfiles/decider/dock-record"
import type { Plugin } from "@opencode/plugin/tui"
import { Option } from "effect"
import { type Accessor, untrack } from "solid-js"
import type { DockChildren } from "../tui/host.ts"
import { readSession } from "./reading.ts"

export function readDock(context: Plugin.Context, sessionID: Accessor<Option.Option<string>>, ask: DockChildren, again: Accessor<ReadonlyArray<string>>): Accessor<Option.Option<DockUnits>> {
  return readSession(context, sessionID, (id, signal) => {
    // Untracked: the first read runs inside the effect that follows the session, which must not start over on a new ask.
    const children = untrack(ask.children)
    return context.client
      .rpc(DOCK)
      .units({ sessionID: id, children: [...children] }, { location: context.location, signal })
      .then(decodeDockUnits, () => Option.none<DockUnits>())
      .then((answer) => {
        if (children.length > 0 && Option.exists(answer, (each) => "units" in each)) ask.answered(children)
        return answer
      })
  },
    { again: () => [...again(), ...ask.children()] },
  )
}
