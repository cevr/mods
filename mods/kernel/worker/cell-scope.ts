/**
 * How a Bun cell that can outlive its turn is compiled (CELL-OUTLIVES-TURN.md (c), "The scope Bun needs"). A cell with a
 * top-level await runs inside `with (scope)`, an object that answers for the names the cell declares:
 *
 * - each is the global of that name, as in any cell, until a newer cell declares it; from then the older cell keeps
 *   its own, and the global is the newer cell's;
 * - a `let`, `const`, `class`, `function` or `import` whose line has not run is unset: reading it throws, here and in
 *   any other cell. (The transpiler's hoisted `var` would make it `undefined`, so those lines are dropped.)
 *
 * A `let` without a value sets `undefined` when its line runs, as in JavaScript: the transpiler leaves no code for it, so
 * in any cell it is given that value in the source (`valuesOf`).
 *
 * Before each top-level statement stands a mark (`Marks`). A cell with no top-level await cannot be left waiting by its
 * own code, so it has neither.
 *
 * It runs in the worker.
 *
 * @module
 */
import { Array as Arr, Option, Predicate } from "effect"
import { topLevelOf, type TopLevel } from "./declarations.ts"

// Taken at load: a cell may replace them later.
const { get: reflectGet, set: reflectSet } = Reflect
const { defineProperty, hasOwn } = Object

/** The names the compiled cell reads its scope and its marks by. */
const [SCOPE, LINE, HEARD] = ["$kernelScope", "$kernelLine", "$kernelHeard"]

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

/** Text put into a cell's source at offset `at`. */
interface Insert {
  readonly at: number
  readonly text: string
}

/** `source` with each insert at its offset, on the line already there, so no line number moves. */
const withInserts = (source: string, inserts: ReadonlyArray<Insert>): string => {
  const parts: Array<string> = []
  let from = 0
  for (const { at, text } of inserts.toSorted((one, other) => one.at - other.at)) {
    parts.push(source.slice(from, at), text)
    from = at
  }
  return [...parts, source.slice(from)].join("")
}

/** A value for each name a `let` gives none, and the statement's end: a next line that starts with a bracket would go on from the value. */
const valuesOf = (top: TopLevel): ReadonlyArray<Insert> =>
  top.bare.flatMap(({ names, end }) => [...names.map((at) => ({ at, text: " = void 0" })), { at: end, text: ";" }])

/** A mark before each statement that runs. */
const marksIn = (top: TopLevel): ReadonlyArray<Insert> => top.marks.map(({ at, line }) => ({ at, text: `;${LINE}(${line})&&await ${HEARD}(${line});` }))

/** A name read before its line ran. */
class Unset extends ReferenceError {
  constructor(name: string) {
    super(`Cannot access '${name}' before initialization.`)
    this.name = "ReferenceError"
  }
}

/** One declared name: whether the cell set it, and, once a newer cell declared it too, the cell's own value. */
interface Name {
  readonly name: string
  set: boolean
  own: boolean
  value: Option.Option<unknown>
}

/** The scope of a cell that declares `names`; those of `unset` hold nothing until its code sets them. */
const makeScope = (names: ReadonlyArray<string>, unset: ReadonlySet<string>, marks: Marks) => {
  const held = names.map((name): Name => ({ name, set: !unset.has(name), own: false, value: Option.none() }))
  const ofName = (name: string) => Arr.findFirst(held, (each) => each.name === name)
  // No prototype: no name but the cell's own is found in it.
  const reach: object = Object.create(null)
  defineProperty(reach, LINE, { value: marks.line })
  defineProperty(reach, HEARD, { value: marks.heard })
  for (const each of held)
    defineProperty(reach, each.name, {
      get: () => {
        if (each.own) return Option.getOrThrowWith(each.value, () => new Unset(each.name))
        // The global of an earlier cell stands until this one's line runs, as it always has.
        if (hasOwn(globalThis, each.name)) return reflectGet(globalThis, each.name)
        return Option.getOrThrowWith(Option.none(), () => new Unset(each.name))
      },
      set: (value) => {
        each.set = true
        if (each.own) each.value = Option.some(value)
        else reflectSet(globalThis, each.name, value)
      },
    })
  const scope: CellScope = {
    yields: (taken) => {
      for (const each of held) {
        if (each.own || !taken.includes(each.name)) continue
        each.own = true
        if (each.set && hasOwn(globalThis, each.name)) each.value = Option.some(reflectGet(globalThis, each.name))
      }
    },
    holds: (name) => Option.exists(ofName(name), (each) => each.set && !each.own),
  }
  return { reach, scope }
}

/** A function's own line in the transpiled cell sets the global through `this`; through the scope it follows the name's owner. */
const throughScope = (body: string, functions: ReadonlyArray<string>) =>
  functions.reduce((text, name) => text.replace(`\n  this.${name} = ${name};\n`, () => `\n  ${SCOPE}.${name} = ${name};\n`), body)

/**
 * `source` as a cell runs it. `transpile` is the cells' own, and throws what it cannot read; `evaluate` is the realm's
 * indirect eval, taken before any cell.
 */
export const compileCell = <A>(source: string, transpile: (code: string) => string, evaluate: (code: string) => A, marks: Marks): Compiled<A> => {
  const read = topLevelOf(source)
  const values = Option.match(read, { onNone: () => [], onSome: valuesOf })
  const plain = transpile(withInserts(source, values))
  const { names, rest } = hoistedOf(plain)
  const top = Option.filter(read, () => rest.startsWith("(async () => {"))
  const asIs: Compiled<A> = { names, lines: source.trimEnd().split("\n").length, scope: Option.none(), run: () => evaluate(plain) }
  return Option.match(top, {
    onNone: () => asIs,
    onSome: (level) => {
      const marked = hoistedOf(transpile(withInserts(source, [...values, ...marksIn(level)])))
      if (!marked.rest.startsWith("(async () => {")) return asIs
      const { reach, scope } = makeScope(names, level.unset, marks)
      const kept = names.filter((name) => !level.unset.has(name))
      return {
        names,
        lines: level.lines,
        scope: Option.some(scope),
        run: () => {
          // A `var` is set from the start, for every cell: its global stands before the first line runs.
          if (kept.length > 0) evaluate(`var ${kept.join(", ")};`)
          const cell = evaluate(`(function (${SCOPE}) { with (${SCOPE}) { return ${throughScope(marked.rest, level.functions)} } })`)
          return Option.getOrThrow(Option.liftPredicate(cell, Predicate.isFunction)).call(globalThis, reach)
        },
      }
    },
  })
}
