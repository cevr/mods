// The variables a terminal multiplexer's pane gives the processes in it: Rex's (`REX_SESSION`,
// `REX_BLOCK`, …) and the terminal's `TERM_PROGRAM`. The TUI decides by them, among other things,
// whether its own tab strip shows (`tabs.mode` "auto"). A scenario run inherits them from wherever it
// started, so its TUI drew one way from a Rex pane and another from a plain shell. Runs drop the ones
// they inherited (`outsidePanes`) and keep the ones a test sets for its child: a scenario that wants
// a pane sets it itself.

/**
 * Whether `name` is a variable a multiplexer pane sets: Rex's, `TERM_PROGRAM`, and the terminal's
 * resume token (`OSC7577_TOKEN`), which a run's TUI would otherwise sign reports with for a pane it
 * does not draw in.
 */
export const isPaneVariable = (name: string): boolean => /^REX_/.test(name) || name === "TERM_PROGRAM" || name === "OSC7577_TOKEN"

/**
 * `env` without the pane variables it inherited from `parent`: one whose value is the parent's own
 * came from the pane the run started in; one the caller set to something else is the child's. A
 * caller that sets a pane variable to the very value its own pane has loses it: a run from a Rex
 * pane that wants `TERM_PROGRAM=rex` for its child sets it in the scenario instead.
 */
export const outsidePanes = <Value>(env: Readonly<Record<string, Value>>, parent: Readonly<Partial<Record<string, Value>>>): Record<string, Value> =>
  Object.fromEntries(Object.entries(env).filter(([name, value]) => !isPaneVariable(name) || parent[name] !== value))
