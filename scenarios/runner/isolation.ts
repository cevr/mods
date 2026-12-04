// The run's proof that its scenarios ran apart: each server start's home, store and ports, by scenario, and the clashes
// among them. Two scenarios that shared a home, a store or a port could see each other's sessions, rows or requests, so
// a run with a clash fails (main.ts), whatever its scenarios said.
import { Option } from "effect"

/** One server start of a scenario: what it must hold alone. */
export interface Isolation {
  readonly scenario: string
  readonly home: string
  readonly store: string
  readonly ports: ReadonlyArray<number>
}

/** Every home, store or port two different scenarios' starts shared, one line each. */
export const isolationClashes = (starts: ReadonlyArray<Isolation>): ReadonlyArray<string> => {
  const owners = new Map<string, ReadonlySet<string>>()
  const claim = (what: string, scenario: string) => owners.set(what, new Set([...(owners.get(what) ?? []), scenario]))
  starts.forEach((start) => [`home ${start.home}`, `store ${start.store}`, ...start.ports.map((port) => `port ${port}`)].forEach((what) => claim(what, start.scenario)))
  return [...owners].flatMap(([what, scenarios]) => Option.toArray(Option.liftPredicate(`${what} shared by ${[...scenarios].join(", ")}`, () => scenarios.size > 1)))
}
