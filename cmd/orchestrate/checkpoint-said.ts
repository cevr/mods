// What a checkpoint says of the ledger, read back from its text (the grammar: mods/log-view/checkpoint-grammar.ts), so
// the note after it says only the rest (mods/orchestrate/ledger.ts `Said`). A row counts only when it is whole: one the
// bound cut to a head or left out, a section that stands UNREAD, and a model's summary say nothing here.
import type { QueueItem, Said, WakeItem } from "@dotfiles/opencode-orchestrate/ledger"
import { DateTime, Option } from "effect"
import { linesUnder, SECTIONS, storedHeading } from "../../mods/log-view/checkpoint-grammar.ts"

/** The checkpoint's section of the wakes, read from their store. */
export const WAKES_SECTION = "Alarms, monitors and latches"

/** A queue row: its id, the turn it cites (none when read from the store), its state, and its words. */
const QUEUE_ROW = /^- queue:\S+ (?:\[[^\]\s]*\/[^\]\s]*\] )?\[[^\]\s]+\] (.*)$/

export const saidBy = (checkpoint: string): Said => {
  const queue = [SECTIONS.queue, storedHeading(SECTIONS.queue.slice("## ".length))]
    .flatMap((heading) => linesUnder(checkpoint, heading))
    .flatMap((line) => Option.toArray(Option.flatMap(Option.fromNullishOr(QUEUE_ROW.exec(line)), (row) => Option.fromUndefinedOr(row[1]))))
  const wakes = linesUnder(checkpoint, storedHeading(WAKES_SECTION))
  const running = linesUnder(checkpoint, SECTIONS.running)
  return {
    // The item's state may have changed since: the root's own call or the owner's says so after the checkpoint.
    queue: (item: QueueItem) => queue.some((words) => words === item.text || words.startsWith(`${item.text} (waits on his answer to `)),
    wake: (wake: WakeItem) => wakes.some((line) => line.endsWith(`${wake.kind} due ${DateTime.formatIso(DateTime.makeUnsafe(wake.dueAt))}: ${wake.note.split("\n", 1).join("")}`)),
    running: (child) => running.some((line) => line.startsWith(`- subagent:${child} `)),
  }
}
