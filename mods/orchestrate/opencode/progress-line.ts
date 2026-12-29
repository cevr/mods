// A line that only says how a unit moves ("unit: implement r1", "unit: verify r1"): its root reads it once, at its next
// turn, and it starts none. `resume: false` alone does not do that. The host goes on with whatever input it finds as a
// turn ends, so a line sent from the idle hook cost a turn; and a steer left in an idle root is all that the turn a
// child's report wakes takes, so the report cost a second one. The host has one class of input that does neither, a held
// notice: kept in the inbox (a restart loses none), and given first to the next turn that other input starts. It keeps
// the newest notice of each child and drops it for that child's other news, so each line names itself where a notice
// names its child: no line, and no child's report, takes another's place.
import { WAITING } from "@dotfiles/opencode-wake/opencode/inbox"
import type { Synthetic } from "./steer.ts"

/** The line's `metadata.state`, by which a reader knows it from a child's own waiting notice. */
export const PROGRESS = "progress"

export interface ProgressLine {
  readonly sessionID: string
  readonly text: string
  /** What names this line alone. */
  readonly id: string
  /** What its reader takes from it besides the text (its record). */
  readonly metadata: Synthetic["metadata"]
}

/** The line as the host's `session.synthetic` takes it. */
export const progressLine = (line: ProgressLine): Synthetic => ({
  sessionID: line.sessionID,
  text: line.text,
  description: `orchestrate · ${line.text}`,
  metadata: { ...line.metadata, source: WAITING, childID: `progress:${line.id}`, state: PROGRESS },
  delivery: "steer",
  resume: false,
})
