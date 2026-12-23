/**
 * What a cell that runs on has set since the last save that stands, by name, so that a cell lost with its worker or its
 * server can say what went with it (CELL-OUTLIVES-TURN.md, "What a lost cell set"). It runs in the worker, for either
 * engine, and copies no value: a line's names are known before the line runs, from the cell's own text.
 *
 * - A line sets the names it declares and assigns, those whose object it writes into, calls a method of or hands to a
 *   function, and those the cells' functions it calls do. A name made from another (`const row = rows[0]`) that is
 *   written into stands for both.
 * - A line that ran may still set names later through work it did not await; its callbacks count until the cell ends.
 * - What no text shows (`globalThis[key] = …`, an `eval`) is found by comparing the globals with those of the last save,
 *   as a line starts or a call goes out.
 *
 * A set or a map is read by its own `values()`: a cell may have replaced the iterator of either, and a save runs none of its
 * code.
 *
 * A name too many is only a name whose saved value is the latest; the letter's words are true of it too.
 *
 * @module
 */
import { parseSync, Visitor, type ArrowFunctionExpression, type Function as FunctionNode, type Node } from "oxc-parser"
import { Match, Option, Predicate, Result } from "effect"
import { namesRead } from "./declarations.ts"

/** A global as the engine has it now: `stamp` differs once it was set again; `fixed` when nothing can change inside it. */
export interface Global {
  readonly stamp: unknown
  readonly fixed: boolean
}

/** What a piece of code does to the names it reaches. */
interface Sets {
  /** Set as a whole. */
  readonly writes: ReadonlySet<string>
  /** Its object written into, or perhaps so. */
  readonly touches: ReadonlySet<string>
  /** Handed to `by`, which may write into it when a cell made it. */
  readonly handed: ReadonlyArray<{ readonly by: string; readonly name: string }>
  readonly calls: ReadonlySet<string>
}
interface Line {
  readonly line: number
  /** What it does as it runs, and what work it leaves behind may do after. */
  readonly now: Array<Sets>
  readonly later: Array<Sets>
}
interface Read {
  readonly lines: ReadonlyArray<Line>
  readonly declared: ReadonlySet<string>
  /** The names each name was made from. */
  readonly from: ReadonlyMap<string, ReadonlyArray<string>>
}
interface Fn extends Sets {
  readonly async: boolean
}

/** Methods that leave their object as it was, or a live handle's, whose next use reads it anew. */
const STILL = new Set(
  "at charAt charCodeAt codePointAt concat endsWith entries every filter find findIndex findLast findLastIndex flat flatMap forEach get has includes indexOf join keys lastIndexOf localeCompare map match matchAll normalize padEnd padStart reduce reduceRight repeat replace replaceAll search slice some split startsWith substring test then catch finally toFixed toISOString toJSON toLocaleString toLowerCase toReversed toSorted toSpliced toString toUpperCase trim trimEnd trimStart valueOf values wait refresh read".split(" "),
)
/** The built-ins whose functions write into what they are handed. */
const WRITERS = new Set(["Object", "Reflect", "Array"])
const GLOBAL = "globalThis"

/** One function's code, or one statement's, as it is read. */
class Frame {
  readonly writes = new Set<string>()
  readonly touches = new Set<string>()
  readonly calls = new Set<string>()
  readonly handed: Array<{ readonly by: string; readonly name: string }> = []
  readonly locals = new Set<string>()
  readonly from = new Map<string, ReadonlyArray<string>>()
  readonly name: Option.Option<string>
  readonly later: boolean
  readonly async: boolean
  constructor(name: Option.Option<string>, later: boolean, async: boolean) {
    this.name = name
    this.later = later
    this.async = async
  }
}

/** `names` with every name they were made from. */
const withSources = (names: Iterable<string>, from: ReadonlyMap<string, ReadonlyArray<string>>): Set<string> => {
  const all = new Set(names)
  for (const name of all.values()) for (const source of from.get(name) ?? []) all.add(source)
  return all
}

const setsOf = (frame: Frame): Sets => ({
  writes: frame.writes.difference(frame.locals),
  touches: withSources(frame.touches.values(), frame.from).difference(frame.locals),
  handed: frame.handed.flatMap(({ by, name }) => [...withSources([name], frame.from).difference(frame.locals).values()].map((each) => ({ by, name: each }))),
  calls: frame.calls,
})

interface Bound {
  readonly names: ReadonlyArray<string>
  readonly into: ReadonlyArray<string>
}
const UNBOUND: Bound = { names: [], into: [] }

/** The names a pattern binds or assigns, and the objects it writes into. */
const boundIn = (node: Node): Bound => {
  const all = (nodes: ReadonlyArray<Node>): Bound => {
    const parts = nodes.map(boundIn)
    return { names: parts.flatMap((each) => each.names), into: parts.flatMap((each) => each.into) }
  }
  if (node.type === "Identifier") return { names: [node.name], into: [] }
  if (node.type === "ObjectPattern") return all(node.properties)
  if (node.type === "ArrayPattern") return all(node.elements.flatMap((each) => Option.toArray(Option.fromNullishOr(each))))
  if (node.type === "Property") return boundIn(node.value)
  if (node.type === "TSParameterProperty") return boundIn(node.parameter)
  if (node.type === "RestElement") return boundIn(node.argument)
  if (node.type === "AssignmentPattern") return boundIn(node.left)
  if (node.type !== "MemberExpression") return UNBOUND
  const root = rootOf(node)
  const own = Option.filter(keyOf(node), () => Option.contains(root, GLOBAL) && node.object.type === "Identifier")
  return Option.match(own, { onSome: (name) => ({ names: [name], into: [] }), onNone: () => ({ names: [], into: Option.toArray(root) }) })
}

/** The property a member expression names in its text. */
const keyOf = (node: Extract<Node, { type: "MemberExpression" }>): Option.Option<string> => {
  if (!node.computed && node.property.type === "Identifier") return Option.some(node.property.name)
  if (node.property.type === "Literal" && Predicate.isString(node.property.value)) return Option.some(node.property.value)
  return Option.none()
}

/** The name an expression starts at: `rows` of `rows[0].x`. */
const rootOf = (node: Node): Option.Option<string> => {
  if (node.type === "Identifier") return Option.some(node.name)
  if (node.type === "MemberExpression") return rootOf(node.object)
  if (node.type === "CallExpression") return rootOf(node.callee)
  if (node.type === "ChainExpression" || node.type === "ParenthesizedExpression" || node.type === "TSNonNullExpression" || node.type === "TSAsExpression") return rootOf(node.expression)
  return Option.none()
}

/** The name a function or class statement declares. */
const ownId = (node: Node) => {
  if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") return Option.fromNullishOr(node.id)
  return Option.none()
}

const isFunction = (node: Node) => node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression"

/** Reads `source`: what each of its lines sets. Its named functions go to `functions`, for this cell and the later ones. */
const readCell = (source: string, functions: Map<string, Fn>): Read => {
  const { program } = parseSync("cell.ts", source, { lang: "ts", sourceType: "module" })
  const lines: Array<Line> = []
  const declared = new Set<string>()
  const from = new Map<string, ReadonlyArray<string>>()
  const frames: Array<Frame> = [new Frame(Option.none(), false, false)]
  const top = new Set<number>()
  /** The functions given a name, or parameters made from a call's own values, by where they start. */
  const named = new Map<number, string>()
  const params = new Map<number, ReadonlyArray<string>>()
  /** How many awaits, and calls that run a callback before they answer, hold the code being read. */
  let held = 0
  const frame = () => frames.at(-1) ?? new Frame(Option.none(), false, false)
  const textOf = (node: Node) => source.slice(node.start, node.end)
  const made = (names: ReadonlyArray<string>, value: Node) => {
    const sources = namesRead(textOf(value))
    for (const name of names) {
      const into = frame().from
      into.set(name, [...(into.get(name) ?? []), ...sources])
      if (frames.length === 1) from.set(name, [...(from.get(name) ?? []), ...sources])
    }
  }
  /** `value` goes to `names`: a function takes the name, and what another value is made from stands for them. */
  const given = (names: ReadonlyArray<string>, value: Node) => {
    if (isFunction(value)) for (const name of names) named.set(value.start, name)
    else made(names, value)
  }
  const sets = (target: Node) => {
    const { names, into } = boundIn(target)
    for (const name of names) frame().writes.add(name)
    for (const name of into) frame().touches.add(name)
    return names
  }
  const enter = (node: FunctionNode | ArrowFunctionExpression) => {
    const own = Option.orElse(Option.map(Option.fromNullishOr(node.id), (id) => id.name), () => Option.fromUndefinedOr(named.get(node.start)))
    if (node.type === "FunctionDeclaration") {
      const name = Option.toArray(own)
      for (const each of name) {
        frame().writes.add(each)
        if (!top.has(node.start)) frame().locals.add(each)
      }
    }
    const inner = new Frame(own, held === 0, node.async)
    for (const param of node.params) for (const name of boundIn(param).names) {
      inner.locals.add(name)
      inner.from.set(name, params.get(node.start) ?? [])
    }
    frames.push(inner)
  }
  const left = (inner: Frame) => {
    const read = setsOf(inner)
    if (Option.isSome(inner.name)) {
      functions.set(inner.name.value, { ...read, async: inner.async })
      return
    }
    // Code with no name runs where it stands, as far as its text shows, and again later when nothing waits for it.
    const outer = frame()
    for (const name of read.writes.values()) outer.writes.add(name)
    for (const name of read.touches.values()) outer.touches.add(name)
    for (const name of read.calls.values()) outer.calls.add(name)
    outer.handed.push(...read.handed)
    if (inner.later && frames.length === 1) lines.at(-1)?.later.push(read)
  }
  const leave = () => void Option.map(Option.fromUndefinedOr(frames.pop()), left)
  const called = (node: Extract<Node, { type: "CallExpression" | "NewExpression" }>) => {
    const root = rootOf(node.callee)
    const still = node.callee.type === "MemberExpression" && Option.exists(keyOf(node.callee), (key) => STILL.has(key))
    const plain = node.callee.type === "Identifier"
    for (const by of Option.toArray(root)) {
      if (plain) frame().calls.add(by)
      else if (!still) frame().touches.add(by)
      if (plain && held === 0 && frames.length === 1) lines.at(-1)?.later.push({ writes: new Set(), touches: new Set(), handed: [], calls: new Set([`async ${by}`]) })
    }
    const given = node.arguments.filter((each) => !isFunction(each))
    const names = given.flatMap((each) => {
      if (each.type === "Identifier" || each.type === "ArrayExpression" || each.type === "ObjectExpression" || each.type === "SpreadElement") return namesRead(`[${textOf(each)}]`)
      return []
    })
    for (const each of node.arguments) {
      if (isFunction(each)) params.set(each.start, [...Option.toArray(root), ...names])
      // A function handed on by name may run: `rows.forEach(add)`.
      if (each.type === "Identifier") frame().calls.add(each.name)
    }
    if (!still) for (const by of Option.toArray(root)) for (const name of names) frame().handed.push({ by, name })
  }
  const isStill = (node: Extract<Node, { type: "CallExpression" }>) =>
    node.callee.type === "MemberExpression" && Option.exists(keyOf(node.callee), (key) => STILL.has(key) && key !== "then" && key !== "catch" && key !== "finally")
  const visitor = new Visitor({
    FunctionDeclaration: enter,
    "FunctionDeclaration:exit": leave,
    FunctionExpression: enter,
    "FunctionExpression:exit": leave,
    ArrowFunctionExpression: enter,
    "ArrowFunctionExpression:exit": leave,
    AwaitExpression: () => void held++,
    "AwaitExpression:exit": () => void held--,
    CallExpression: (node) => {
      called(node)
      if (isStill(node)) held++
    },
    "CallExpression:exit": (node) => {
      if (isStill(node)) held--
    },
    NewExpression: called,
    VariableDeclaration: (node) => {
      const isTop = top.has(node.start) || (node.kind === "var" && frames.length === 1)
      for (const each of node.declarations) {
        const { names } = boundIn(each.id)
        const init = Option.fromNullishOr(each.init)
        for (const name of names) {
          if (isTop) declared.add(name)
          else frame().locals.add(name)
          if (Option.isSome(init) || isTop) frame().writes.add(name)
        }
        for (const value of Option.toArray(init)) given(names, value)
      }
    },
    ForOfStatement: (node) => made(loopNames(node.left), node.right),
    ForInStatement: (node) => made(loopNames(node.left), node.right),
    AssignmentExpression: (node) => {
      const names = sets(node.left)
      given(names, node.right)
    },
    UpdateExpression: (node) => void sets(node.argument),
    UnaryExpression: (node) => {
      if (node.operator === "delete") sets(node.argument)
    },
  })
  const loopNames = (left: Node) => {
    if (left.type !== "VariableDeclaration") return sets(left)
    return left.declarations.flatMap((each) => boundIn(each.id).names)
  }
  let [line, offset] = [1, 0]
  for (const node of program.body) {
    for (; offset < node.start; offset++) if (source.charCodeAt(offset) === 10) line++
    const each: Line = { line, now: [], later: [] }
    lines.push(each)
    top.add(node.start)
    if (node.type === "ImportDeclaration") for (const one of node.specifiers) declared.add(one.local.name)
    const ids = Option.toArray(ownId(node))
    for (const id of ids) declared.add(id.name)
    const own = new Frame(Option.none(), false, false)
    frames.splice(0, frames.length, own)
    visitor.visit({ ...program, body: [node], start: node.start, end: node.end })
    if (node.type === "ClassDeclaration") for (const id of ids) own.writes.add(id.name)
    each.now.push(setsOf(own))
  }
  return { lines, declared, from }
}

const NOTHING: Read = { lines: [], declared: new Set(), from: new Map() }

interface Tracked {
  readonly id: string
  readonly read: Read
  /** The line it stands in, and the one it stood in as the last save was taken. */
  line: number
  base: number
  /** Its turn is over. */
  runsOn: boolean
  /** Set by code whose text does not show it. */
  readonly found: Set<string>
  /** Named as a save was taken that has not landed, or that left them out. */
  readonly owed: Set<string>
  /** The names a newer cell declared: each is that cell's now. */
  readonly yielded: Set<string>
  told: string
}

/** The names set since the last save, for each cell of a worker. */
export const makeCellSets = (globals: () => ReadonlyMap<string, Global>) => {
  const functions = new Map<string, Fn>()
  const cells = new Map<string, Tracked>()
  let saved: ReadonlyMap<string, Global> = new Map()

  /** The names `sets` reach, through the cells' functions. */
  const reached = (cell: Tracked, sets: ReadonlyArray<Sets>, now: ReadonlyMap<string, Global>): ReadonlySet<string> => {
    const writes = new Set<string>()
    const touches = new Set<string>()
    const seen = new Set<string>()
    const mine = (name: string) => now.has(name) || cell.read.declared.has(name)
    const take = (each: Sets) => {
      for (const name of each.writes.values()) writes.add(name)
      for (const name of each.touches.values()) touches.add(name)
      for (const { by, name } of each.handed) if (mine(by) || WRITERS.has(by)) touches.add(name)
      for (const call of each.calls.values()) {
        const later = call.startsWith("async ")
        const name = call.replace(/^async /, "")
        if (seen.has(name)) continue
        for (const fn of Option.toArray(Option.filter(Option.fromUndefinedOr(functions.get(name)), (one) => !later || one.async))) {
          seen.add(name)
          take(fn)
        }
      }
    }
    for (const each of sets) take(each)
    for (const name of withSources(touches.values(), cell.read.from).values()) if (mine(name) && now.get(name)?.fixed !== true) writes.add(name)
    return writes
  }
  /** Finds what was set though no text shows it: a name another cell's own line sets is that cell's. */
  const look = (now: ReadonlyMap<string, Global>) => {
    const running = [...cells.values()]
    const shown = running.map((cell) => ({ cell, names: reached(cell, cell.read.lines.flatMap((each) => each.now), now) }))
    for (const [name, { stamp }] of now.entries()) {
      if (Option.exists(Option.fromUndefinedOr(saved.get(name)), (before) => Object.is(before.stamp, stamp))) continue
      if (shown.some((each) => each.names.has(name))) continue
      for (const cell of running) cell.found.add(name)
    }
  }
  const namesOf = (cell: Tracked, now: ReadonlyMap<string, Global>): ReadonlyArray<string> => {
    const sets = cell.read.lines.flatMap((each) => {
      if (each.line > cell.line) return []
      if (each.line >= cell.base) return [...each.now, ...each.later]
      return each.later
    })
    return [...reached(cell, sets, now).union(cell.found).union(cell.owed).values()].filter((name) => !cell.yielded.has(name)).sort()
  }
  /** What cell `cell` had set by a save after which it runs no further: only what that save left out. */
  const owedBy = (cell: Tracked): ReadonlyArray<string> => [...cell.owed.values()].filter((name) => !cell.yielded.has(name)).sort()
  const quietly = <A>(work: () => A, fallback: A): A => Result.getOrElse(Result.try(work), () => fallback)

  return {
    /** Cell `id` begins: the names it declares are its own from now, and no older cell's. */
    begin: (id: string, source: string) => {
      const read = quietly(() => readCell(source, functions), NOTHING)
      for (const older of cells.values()) for (const name of read.declared.values()) older.yielded.add(name)
      cells.set(id, { id, read, line: 0, base: 0, runsOn: false, found: new Set(), owed: new Set(), yielded: new Set(), told: "" })
    },
    /** A stored declaration a restore runs again: its functions are known to the cells after it. */
    learn: (source: string) => quietly(() => void readCell(source, functions), void 0),
    end: (id: string) => void cells.delete(id),
    /** Cell `id`, which runs on, stands in `line`, or is to: what it has set, or is to set in that line, that no save has. */
    at: (id: string, line: number): ReadonlyArray<string> =>
      quietly(() => Option.match(Option.fromUndefinedOr(cells.get(id)), {
        onNone: () => [],
        onSome: (cell) => {
          cell.runsOn = true
          cell.line = line
          const now = globals()
          look(now)
          const names = namesOf(cell, now)
          cell.told = names.join()
          return names
        },
      }), []),
    /** A call of cell `id` goes out: its names, when there are others than it last said. */
    called: (id: string): Option.Option<ReadonlyArray<string>> =>
      quietly(() => Option.flatMap(Option.filter(Option.fromUndefinedOr(cells.get(id)), (cell) => cell.runsOn), (cell) => {
        const now = globals()
        look(now)
        const names = namesOf(cell, now)
        if (cell.told === names.join()) return Option.none()
        cell.told = names.join()
        return Option.some(names)
      }), Option.none()),
    /** A save is to be taken: what it takes is owed until it lands. */
    taking: () =>
      quietly(() => {
        const now = globals()
        look(now)
        for (const cell of cells.values()) {
          for (const name of namesOf(cell, now)) cell.owed.add(name)
          cell.base = cell.line
          cell.found.clear()
        }
        saved = now
      }, void 0),
    /**
     * The save landed without `omitted`: what each cell that runs on has set and no save has. `final`: they run no
     * further, so what a line had set by then is saved with the rest.
     */
    landed: (omitted: ReadonlyArray<string>, final: boolean): Readonly<Record<string, ReadonlyArray<string>>> =>
      quietly(() => {
        const out = new Set(omitted)
        const now = globals()
        const all: Record<string, ReadonlyArray<string>> = {}
        for (const cell of cells.values()) {
          for (const name of cell.owed.values()) if (!out.has(name)) cell.owed.delete(name)
          if (!cell.runsOn) continue
          const names = Match.value(final).pipe(Match.when(true, () => owedBy(cell)), Match.orElse(() => namesOf(cell, now)))
          cell.told = names.join()
          all[cell.id] = names
        }
        return all
      }, {}),
    /** What a restore gave back is what the last save has. */
    restored: () => quietly(() => void (saved = globals()), void 0),
  }
}
