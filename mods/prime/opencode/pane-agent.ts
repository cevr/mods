// The Host's pane-agent read (tui/host.ts): the session's pane workers over the pane-agent plugin's `rows` RPC, read
// as reading.ts says; none while the plugin does not answer.
import { CHANGED, PANE_AGENT, type PaneWorkerView, RowsReply } from "@dotfiles/opencode-pane-agent/worker"
import type { Plugin } from "@opencode/plugin/tui"
import { Equal, Option, Schema } from "effect"
import type { Accessor } from "solid-js"
import { readSession } from "./reading.ts"

type Workers = ReadonlyArray<PaneWorkerView>
const EMPTY: Workers = []

const decodeReply = Schema.decodeUnknownOption(RowsReply)

/** `next`, each worker that reads as it did the object it was, so its row is too (tui/live.tsx). */
export const keptWorkers = (last: Workers, next: Workers): Workers => {
  const held = new Map(last.map((worker) => [worker.id, worker] as const))
  return next.map((worker) => Option.getOrElse(Option.filter(Option.fromUndefinedOr(held.get(worker.id)), (was) => Equal.equals(was, worker)), () => worker))
}

export function readPaneAgents(context: Plugin.Context, sessionID: Accessor<Option.Option<string>>): Accessor<Workers> {
  const workers = readSession<Workers>(
    context,
    sessionID,
    (id, signal) =>
      context.client
        .rpc(PANE_AGENT)
        .rows({ sessionID: id }, { location: context.location, signal })
        .then((reply) => Option.map(decodeReply(reply), (answer) => answer.workers), () => Option.none<Workers>()),
    { changed: CHANGED, keep: keptWorkers },
  )
  return () => Option.getOrElse(workers(), () => EMPTY)
}
