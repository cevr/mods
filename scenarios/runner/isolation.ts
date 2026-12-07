// The run's proof that its scenarios ran apart: each server start's home, store and ports, by scenario, and the clashes
// among them. Two scenarios that shared a home, a store or a port could see each other's sessions, rows or requests, so
// a run with a clash fails (main.ts), whatever its scenarios said.
//
// A port is held by the run for the life of the start that plans it (server.ts `hold`), and a start lets its numbers go
// when it ends, so the OS may hand one back to a later start: two starts clash on a port only when they were live at
// once, told by the run's turns (main.ts), which interleave for two starts alive together and never for two in turn.
import { Option } from "effect"

/** One server start of a scenario: what it must hold alone, and the run's turns it was live between. */
export interface Isolation {
  readonly scenario: string
  readonly home: string
  readonly store: string
  readonly ports: ReadonlyArray<number>
  /** The run's turn when the start planned its ports; absent, a start that dates itself nowhere and is live throughout. */
  readonly from?: number
  /** The run's turn when the scenario that made the start ended; absent likewise. */
  readonly to?: number
}

/** When the start came up: a start that says nothing of it was live throughout the run. */
const began = (start: Isolation) => start.from ?? Number.NEGATIVE_INFINITY
const ended = (start: Isolation) => start.to ?? Number.POSITIVE_INFINITY

/** Whether two starts were live together: one began before the other ended, both ways. */
const together = (one: Isolation, other: Isolation) => began(one) < ended(other) && began(other) < ended(one)

/** Every home, store or port two different scenarios' starts shared, one line each. */
export const isolationClashes = (starts: ReadonlyArray<Isolation>): ReadonlyArray<string> => {
  const owners = new Map<string, ReadonlySet<string>>()
  const claim = (what: string, scenario: string) => owners.set(what, new Set([...(owners.get(what) ?? []), scenario]))
  starts.forEach((start) => [`home ${start.home}`, `store ${start.store}`].forEach((what) => claim(what, start.scenario)))
  const holders = new Map<number, ReadonlyArray<Isolation>>()
  starts.forEach((start) => start.ports.forEach((port) => holders.set(port, [...(holders.get(port) ?? []), start])))
  return [
    ...[...owners].flatMap(([what, scenarios]) => Option.toArray(Option.liftPredicate(`${what} shared by ${[...scenarios].join(", ")}`, () => scenarios.size > 1))),
    ...[...holders].flatMap(([port, live]) => {
      const overlapping = live.filter((held) => live.some((other) => other !== held && together(held, other)))
      const names = [...new Set(overlapping.map((each) => each.scenario))]
      return Option.toArray(Option.liftPredicate(`port ${port} shared by ${names.join(", ")}`, () => overlapping.length > 0))
    }),
  ]
}
