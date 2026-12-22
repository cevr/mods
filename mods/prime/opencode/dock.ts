// The Host's dock read (tui/host.ts): the units of the root's repository as the host's ledger holds them, over the
// orchestrate plugin's dock RPC (decider/dock-record.ts `DOCK`), read as reading.ts says (at once, on every `changed`
// event for the session and every 2 seconds, the last reading kept when a read fails). An answer that does not read is
// none, as no answer is: the dock then shows its rows with no land.
import { decodeDockUnits, DOCK, type DockUnits } from "@dotfiles/decider/dock-record"
import type { Plugin } from "@opencode/plugin/tui"
import { Option } from "effect"
import type { Accessor } from "solid-js"
import { readSession } from "./reading.ts"

export function readDock(context: Plugin.Context, sessionID: Accessor<Option.Option<string>>, again: Accessor<ReadonlyArray<string>>): Accessor<Option.Option<DockUnits>> {
  return readSession(context, sessionID, (id, signal) =>
    context.client
      .rpc(DOCK)
      .units({ sessionID: id }, { location: context.location, signal })
      .then(decodeDockUnits, () => Option.none<DockUnits>()),
    { again },
  )
}
