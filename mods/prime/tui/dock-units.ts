// The dock's units from a family's kept rows (kept-family.ts): the subagents' rows with the ledger's steps, then the
// pane workers', taken by units.ts `keptUnits`. A change that replaced some rows hands on those alone; rows that
// started, left or moved, other steps, or a pane worker come or gone hands on every row.
import { changedSince, type Change } from "@dotfiles/opencode-subagents/kept-family"
import { steppedRow, type Row } from "@dotfiles/opencode-subagents/subagent-row"
import type { StepShown } from "@dotfiles/opencode-subagents/family"
import { Option } from "effect"
import { keptUnits, type Batch, type Land, type Units } from "../units.ts"

type Steps = ReadonlyMap<string, StepShown>
type Taken = { readonly change: Change; readonly steps: Steps; readonly panes: ReadonlyArray<Row> }

export type TakeDock = (change: Change, steps: Steps, panes: ReadonlyArray<Row>, lands: ReadonlyArray<Land>, batches: ReadonlyArray<Batch>) => Units

export function dockUnits(): TakeDock {
  const take = keptUnits()
  let taken: Option.Option<Taken> = Option.none()
  /** The rows that are others than at the last take, none when all must be read. */
  const since = (change: Change, steps: Steps, panes: ReadonlyArray<Row>): Option.Option<ReadonlyArray<Row>> =>
    Option.flatMap(
      Option.filter(taken, (last) => last.steps === steps && last.panes.length === panes.length && last.panes.every((row, at) => row.id === panes[at]?.id)),
      (last) =>
        Option.map(Option.filter(Option.some(changedSince(last.change, change)), (since) => !since.every), ({ ids }) => [
          ...[...ids].flatMap((id) => Option.toArray(Option.fromUndefinedOr(change.rows.get(id)))).map((row) => steppedRow(row, steps, change.rows.loaded)),
          ...panes.filter((row, at) => row !== last.panes[at]),
        ]),
    )
  return (change, steps, panes, lands, batches) => {
    const changed = since(change, steps, panes)
    taken = Option.some({ change, steps, panes })
    return Option.match(changed, {
      onSome: (rows) => take.changed(rows, lands, batches),
      onNone: () => take([...change.rows.list().map((row) => steppedRow(row, steps, change.rows.loaded)), ...panes], lands, batches),
    })
  }
}
