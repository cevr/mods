// The contract of a kept scenario (scenarios/kept/): a name, the repository paths it covers (a `--changed` run picks it
// when the diff touches one), and a run that answers pass or fail with evidence lines. A scenario reaches the scratch
// server through `Scratch` (built and started on the first ask, shared by every scenario of the run), and writes
// anything else it makes under its own scratch folder.
import { Context, Data, Effect, FileSystem, Option, Path, PubSub, type Scope } from "effect"
import { HttpClient } from "effect/http"
import { ChildProcessSpawner } from "effect/process"
import type { Server } from "./server.ts"

/** A scenario's answer: whether it passed, and what it saw, one line each. */
export interface Outcome {
  readonly pass: boolean
  readonly evidence: ReadonlyArray<string>
}

/** A step of a scenario that could not be taken (not a check that came out red). */
export class ScenarioFailed extends Data.TaggedError("ScenarioFailed")<{ readonly step: string; readonly reason: string }> {}

/** What a scenario is given: its own scratch folder, the run's evidence folder, and the scratch server on demand. */
export class Scratch extends Context.Service<
  Scratch,
  {
    readonly dir: string
    /** The run's whole scratch (the server's home among it): a process naming it is the run's. */
    readonly root: string
    readonly evidence: string
    /** The fork checkout the run was given (read only). */
    readonly fork: string
    /** The repository the runner runs from. */
    readonly repo: string
    readonly server: Effect.Effect<Server, ScenarioFailed>
    /**
     * The scenario's change signals: its server's events and every file written under its scratch or its server's
     * log folder. `until` (drive.ts) subscribes and reads again on each, in place of a timer.
     */
    readonly changes: PubSub.PubSub<true>
    /** Starts another server for the scenario (its own home, project and ports) whose ledger store is the one in `store`. */
    readonly another: (store: string) => Effect.Effect<Server, ScenarioFailed>
  }
>()("scenarios/Scratch") {}

/** What a scenario's run may use besides `Scratch`. */
/** What a scenario's run may use besides `Scratch`; its scope ends with the scenario (a gate, a second server). */
export type Needs = Scratch | FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient | Scope.Scope

export interface Scenario {
  readonly name: string
  /** Path prefixes from the repository's root, e.g. `mods/kernel/`. */
  readonly covers: ReadonlyArray<string>
  /** Picked by every `--changed` run, whatever the diff. */
  readonly always: boolean
  /** Whether it needs the scratch server: those run one at a time; the rest beside them. */
  readonly server: boolean
  /**
   * The owner's skills (by folder name under ~/.claude/skills) the scratch server must list: linked into its home
   * before it starts, which it scans then. One linked after the start is never certain to be listed (it waits on the
   * host's file watcher), so a scenario never links one itself.
   */
  readonly skills?: ReadonlyArray<string>
  /** How long its run may take, minutes; absent, the runner's 4. */
  readonly limitMinutes?: number
  readonly run: Effect.Effect<Outcome, ScenarioFailed, Needs>
}

const MARKS = ["FAIL", "PASS"] as const

/** One evidence line for a check. */
export const line = (ok: boolean, what: string): string => `${MARKS[Number(ok)]} ${what}`

/** An outcome from checks, each `[passed, what]`, and the notes beside them. */
export const outcomeOf = (checks: ReadonlyArray<readonly [boolean, string]>, notes: ReadonlyArray<string> = []): Outcome => ({
  pass: checks.length > 0 && checks.every(([ok]) => ok),
  evidence: [...checks.map(([ok, what]) => line(ok, what)), ...notes],
})

/** Whether `file` falls under one of `covers`. */
export const coversFile = (covers: ReadonlyArray<string>, file: string): boolean => covers.some((prefix) => file === prefix || file.startsWith(prefix))

/**
 * The scenarios a run takes: the named ones (all when none are named), then, with a diff, only those it touches (a
 * changed path under its `covers`, or among the files its module reaches by import: `reaches`) and the always ones.
 */
export const pick = (
  all: ReadonlyArray<Scenario>,
  named: ReadonlyArray<string>,
  changed: Option.Option<ReadonlyArray<string>>,
  reaches: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): ReadonlyArray<Scenario> => {
  const byName = all.filter((each) => named.length === 0 || named.includes(each.name))
  const reached = (each: Scenario, file: string) => Option.exists(Option.fromUndefinedOr(reaches.get(each.name)), (files) => files.has(file))
  return Option.match(changed, {
    onNone: () => byName,
    onSome: (files) => byName.filter((each) => each.always || files.some((file) => coversFile(each.covers, file) || reached(each, file))),
  })
}

/** The names among `named` no scenario has. */
export const unknownNames = (all: ReadonlyArray<Scenario>, named: ReadonlyArray<string>): ReadonlyArray<string> =>
  named.filter((name) => !all.some((each) => each.name === name))
