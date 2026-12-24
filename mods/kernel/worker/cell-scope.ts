/**
 * How a Bun cell that can outlive its turn is compiled (CELL-OUTLIVES-TURN.md (c), "The scope Bun needs"):
 *
 * - each name it declares is the global of that name, as in any cell, until a newer cell declares it; from then the older
 *   cell keeps its own, and the global is the newer cell's;
 * - a `const`, `class`, `function`, `import` or `let` with a value whose line has not run is no global yet: reading it
 *   throws, here and in any other cell. (The transpiler's hoisted `var` would make it `undefined`, so those are dropped.)
 *
 * A cell with a top-level await runs inside a generator that waits at a direct `eval`. A newer cell's name is given to the
 * older one there, as a `var` of the function around its code: every reference in it, and in the functions it made, finds
 * that one from then. Until one is given, a name is read as any global is: the engine compiles it as such. (A `with` would
 * do the same, but each read through one is a search: a function that read one name took over 50 times as long.)
 *
 * A `var`, and a `let` without a value, for which the transpiler leaves no code, are globals from the cell's start.
 *
 * Before each top-level statement that leaves code stands a mark (`Marks`). A cell with no top-level await cannot be left
 * waiting by its own code, so it has neither.
 *
 * It runs in the worker.
 *
 * @module
 */
import { Array as Arr, Option, Predicate } from "effect"
import { setAfterWait, topLevelOf, type TopLevel } from "./declarations.ts"

// Taken at load: a cell may replace them later.
const { get: reflectGet, set: reflectSet } = Reflect
const { hasOwn, is } = Object

/** The names the compiled cell reads its marks and its scope by. */
const [LINE, HEARD, GIVE, TAKE, HELD] = ["$kernelLine", "$kernelHeard", "$kernelGive", "$kernelTake", "$kernelHeld"]

/** What a mark does: `line` says the cell starts line `line`, and whether it is to wait first; `heard` is that wait. */
export interface Marks {
  readonly line: (line: number) => boolean
  readonly heard: (line: number) => Promise<void>
}

/** The names one running cell declares, as its own code reaches them. */
export interface CellScope {
  /** A newer cell declares `names`: this one keeps its own of each from now. */
  readonly yields: (names: ReadonlyArray<string>) => void
  /** Whether the global `name` is still this cell's, and set by it. */
  readonly holds: (name: string) => boolean
  /** The cell's code ran to its end: every name it declares is set. */
  readonly ended: () => void
}

/** A cell ready to run: the names it declares, the line it ends on, its scope when it has one, and its run. */
export interface Compiled<A> {
  readonly names: ReadonlyArray<string>
  readonly lines: number
  readonly scope: Option.Option<CellScope>
  readonly run: () => A
}

/** The `var` lines the transpiled cell opens with. */
const HOISTED = /^(?:var [^;=]+;\n)*/

/** The transpiled cell in two: the names its first `var` lines hoist, and the rest. */
const hoistedOf = (compiled: string) => {
  const rest = compiled.replace(HOISTED, "")
  const lines = compiled.slice(0, compiled.length - rest.length).split(";\n")
  return { names: lines.flatMap((line) => line.slice("var ".length).split(",")).map((name) => name.trim()).filter((name) => name !== ""), rest }
}

/** `source` with a mark before each statement that runs, on the statement's own line, so no line number moves. */
const markedOf = (source: string, top: TopLevel): string => {
  const parts: Array<string> = []
  let from = 0
  for (const [index, { at, line }] of top.marks.entries()) {
    parts.push(source.slice(from, at), `;${LINE}(${line},${index})&&await ${HEARD}(${line});`)
    from = at
  }
  return [...parts, source.slice(from)].join("")
}

/** One declared name: whether the cell set it, and whether a newer cell declared it too, so that this cell keeps its own. */
interface Name {
  readonly name: string
  set: boolean
  own: boolean
}

/** What a cell's code runs in: the names it declares, and its own of those a newer cell took. */
const makeScope = <A>(names: ReadonlyArray<string>, top: TopLevel, marks: Marks) => {
  const held = names.map((name): Name => ({ name, set: !top.unset.has(name), own: false }))
  const ofName = (name: string) => Arr.findFirst(held, (each) => each.name === name)
  const valueOf = (name: string) => reflectGet(globalThis, name)
  /** The names the statement that runs declares, each as it was when that started. */
  let running: ReadonlyArray<{ readonly name: string; readonly had: boolean; readonly value: unknown }> = []
  const isRunning = (name: string) => running.some((each) => each.name === name)
  /** Whether the cell set `each`: its statement ran, or runs and changed it. */
  const isSet = (each: Name) =>
    each.set || running.some(({ name, had, value }) => name === each.name && hasOwn(globalThis, name) && !(had && is(valueOf(name), value)))
  /** The statement that ran is over (at the next one's start, and at the cell's end), and the names it declares are set. */
  const settle = () => {
    for (const each of held) if (isRunning(each.name)) each.set = true
    running = []
  }
  /** Sets `name` for the cell: its own, or the global. */
  const give = <V>(name: string, value: V) =>
    Option.map(ofName(name), (each) => {
      each.set = true
      if (each.own) inject(name, value)
      else reflectSet(globalThis, name, value)
    })
  /** The value the `eval` takes for the name it declares. */
  let taken = Option.none<unknown>()
  let inject = <V>(_name: string, _value: V) => {}
  /** The run of `body`, the cell's compiled code, in the generator `evaluate` makes of it. */
  const enter = (body: string, evaluate: (code: string) => A): A => {
    const made = evaluate(`(function* (${LINE}, ${HEARD}, ${GIVE}, ${TAKE}, ${HELD}) { yield () => { return ${body} }; for (;;) eval(yield) })`)
    const line = (at: number, index: number) => {
      settle()
      running = Option.match(Arr.get(top.marks, index), { onNone: () => [], onSome: (mark) => mark.names }).map((name) => ({ name, had: hasOwn(globalThis, name), value: valueOf(name) }))
      return marks.line(at)
    }
    const room: Generator<() => A, void, string> = Option.getOrThrow(Option.liftPredicate(made, Predicate.isFunction)).call(globalThis, line, marks.heard, give, () => Option.getOrUndefined(taken))
    const start = Option.getOrThrow(Option.liftPredicate(room.next().value, Predicate.isFunction))
    room.next("")
    inject = (name, value) => {
      taken = Option.some(value)
      room.next(`var ${name} = ${TAKE}()`)
      taken = Option.none()
    }
    return start()
  }
  const scope: CellScope = {
    yields: (names) => {
      for (const each of held) {
        if (each.own || !names.includes(each.name)) continue
        const kept = (isSet(each) || isRunning(each.name)) && hasOwn(globalThis, each.name)
        each.own = true
        inject(each.name, Option.getOrUndefined(Option.map(Option.liftPredicate(each.name, () => kept), valueOf)))
      }
    },
    holds: (name) => Option.exists(ofName(name), (each) => !each.own && isSet(each)),
    ended: settle,
  }
  return { enter, scope }
}

/** A function's own line in the transpiled cell sets the global through `this`; given to the scope, it follows the name's owner. */
const throughScope = (body: string, functions: ReadonlyArray<string>) =>
  functions.reduce((text, name) => text.replace(`\n  this.${name} = ${name};\n`, () => `\n  ${GIVE}("${name}", ${name});\n`), body)

/**
 * `source` as a cell runs it. `transpile` is the cells' own, and throws what it cannot read; `evaluate` is the realm's
 * indirect eval, taken before any cell.
 */
export const compileCell = <A>(source: string, transpile: (code: string) => string, evaluate: (code: string) => A, marks: Marks): Compiled<A> => {
  const read = topLevelOf(source)
  const plain = transpile(source)
  const { names: hoisted, rest } = hoistedOf(plain)
  // A `var` declared twice is hoisted twice.
  const names = Arr.dedupe(hoisted)
  const top = Option.filter(read, () => rest.startsWith("(async () => {"))
  const asIs: Compiled<A> = { names, lines: source.trimEnd().split("\n").length, scope: Option.none(), run: () => evaluate(plain) }
  return Option.match(top, {
    onNone: () => asIs,
    onSome: (level) => {
      const marked = hoistedOf(transpile(markedOf(source, level)))
      if (!marked.rest.startsWith("(async () => {")) return asIs
      const { enter, scope } = makeScope<A>(names, level, marks)
      const kept = names.filter((name) => level.strict || !level.unset.has(name))
      return {
        names,
        lines: level.lines,
        scope: Option.some(scope),
        run: () => {
          // A `var` is set from the start, for every cell: its global stands before the first line runs.
          if (kept.length > 0) evaluate(`var ${kept.join(", ")};`)
          return enter(setAfterWait(throughScope(marked.rest, level.functions), names, HELD), evaluate)
        },
      }
    },
  })
}
