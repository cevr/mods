/**
 * A cell's top-level functions, classes and imports, kept as source so a new
 * worker can declare them again. A function or class value cannot be cloned,
 * and `toString` loses its types and what it closes over; the cell's own text
 * keeps both, since every top-level name it reads is a global the restore
 * brings back too.
 *
 * - `declarationsOf` parses a cell's original TypeScript with oxc and takes
 *   each top-level `function` and `class` declaration, each `const`, `let` or
 *   `var` bound to a function or class expression, and each import, one
 *   statement per name it binds.
 * - `makeDeclarations` keeps them in the order they ran. The latest cell to
 *   bind a name owns it: a new declaration replaces the old one, and a value a
 *   cell binds by any other means drops it.
 *
 * @module
 */
import { types } from "node:util"
import { parseSync, Visitor, type Expression, type Node, type Program, type Statement } from "oxc-parser"
import { Option, Predicate } from "effect"
import type { Json, SnapshotBinding } from "../frame.ts"

/** The key that marks a stored declaration; the codec's clones share it. */
const SOURCE_TAG = "$kernel"

// Taken at load: the snapshot side runs after cells that may have replaced them.
const { apply, getPrototypeOf, defineProperty } = Reflect
const { getOwnPropertyDescriptor, hasOwn, is } = Object
const { isProxy } = types
const ObjectPrototype = Object.prototype
const SafeMap = Map
const { get: mapGet, set: mapSet, has: mapHas } = Map.prototype
const byteLength = Buffer.byteLength
/** A function's own `prototype` object, read from its descriptor. */
const prototypeOf = (fn: unknown): object | undefined => {
  if (typeof fn !== "function" || isProxy(fn)) return undefined
  const descriptor = getOwnPropertyDescriptor(fn, "prototype")
  if (descriptor === undefined || !hasOwn(descriptor, "value")) return undefined
  return typeof descriptor.value === "object" && descriptor.value !== null ? descriptor.value : undefined
}
const KINDS = ["import", "declaration"] as const
/** Puts `item` at the end of `list` by definition: no setter a cell put on Array.prototype runs. */
export const append = <T>(list: T[], item: T) => void defineProperty(list, list.length, { __proto__: null, value: item, writable: true, enumerable: true, configurable: true } as PropertyDescriptor)

/** One top-level statement a new worker runs again. */
export interface Declared {
  /** Imports run first on restore, then declarations. */
  readonly kind: "import" | "declaration"
  /** TypeScript as the cell wrote it; an import is made of the cell's own spans, one name each. */
  readonly code: string
  /** The global it binds; none for a bare `import "x"`. */
  readonly name: string | undefined
  /** A class with private members: its instances cannot be rebuilt from their own properties. */
  readonly sealed: boolean
  /** The globals the transpiler adds for an import, such as `import_node_path`: running it again makes them. */
  readonly helpers: ReadonlyArray<string>
}

/** What a cell wrote around a function or class: parentheses and type assertions. */
const unwrap = (expression: Expression): Expression => {
  let inner = expression
  while (
    inner.type === "ParenthesizedExpression" ||
    inner.type === "TSAsExpression" ||
    inner.type === "TSSatisfiesExpression" ||
    inner.type === "TSNonNullExpression" ||
    inner.type === "TSTypeAssertion"
  )
    inner = inner.expression
  return inner
}

/** Private members and `accessor` fields live in slots no own property shows. */
const isSealed = (node: Node): boolean =>
  (node.type === "ClassDeclaration" || node.type === "ClassExpression") &&
  node.body.body.some((member) => member.type === "AccessorProperty" || ("key" in member && member.key.type === "PrivateIdentifier"))

/** The globals a statement's compiled code declares, other than `name`. */
const helpersOf = (code: string, name: string | undefined, compile: (code: string) => string): ReadonlyArray<string> => {
  try {
    const parsed = parseSync("compiled.js", compile(code), { lang: "js", sourceType: "script" })
    return (parsed.program.body as ReadonlyArray<Statement>).flatMap((node) =>
      node.type === "VariableDeclaration"
        ? node.declarations.flatMap((declarator) => (declarator.id.type === "Identifier" && declarator.id.name !== name ? [declarator.id.name] : []))
        : [],
    )
  } catch {
    return []
  }
}

/** The top-level statements of a cell's `source`; none when it does not parse. */
const statementsOf = (source: string): Option.Option<ReadonlyArray<Statement>> =>
  Option.map(
    Option.filter(Option.liftThrowable(() => parseSync("cell.ts", source, { lang: "ts", sourceType: "module" }))(), (parsed) => parsed.errors.length === 0),
    ({ program }) => program.body as ReadonlyArray<Statement>,
  )

/**
 * The statements of `source` a new worker runs again; none when it does not
 * parse. `compile` is the cells' own transpile, to name the globals an import adds.
 */
export const declarationsOf = (source: string, compile: (code: string) => string): ReadonlyArray<Declared> => {
  const body = Option.getOrElse(statementsOf(source), (): ReadonlyArray<Statement> => [])
  const text = (node: { readonly start: number; readonly end: number }) => source.slice(node.start, node.end)
  const out: Declared[] = []
  for (const node of body) {
    if (node.type === "ImportDeclaration") {
      if (node.importKind === "type" || node.phase !== null) continue
      const from = `${text(node.source)}${node.attributes.length > 0 ? ` with { ${node.attributes.map(text).join(", ")} }` : ""}`
      const imported = (code: string, name: string | undefined) => out.push({ kind: "import", code, name, sealed: false, helpers: helpersOf(code, name, compile) })
      if (node.specifiers.length === 0) imported(`import ${from}`, undefined)
      for (const specifier of node.specifiers) {
        if (specifier.type === "ImportSpecifier" && specifier.importKind === "type") continue
        const clause =
          specifier.type === "ImportSpecifier" ? `{ ${text(specifier)} }` : specifier.type === "ImportNamespaceSpecifier" ? text(specifier) : specifier.local.name
        imported(`import ${clause} from ${from}`, specifier.local.name)
      }
    } else if ((node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") && node.id && !node.declare) {
      if (node.type === "FunctionDeclaration" && node.body === null) continue
      out.push({ kind: "declaration", code: text(node), name: node.id.name, sealed: isSealed(node), helpers: [] })
    } else if (node.type === "VariableDeclaration" && !node.declare && (node.kind === "const" || node.kind === "let" || node.kind === "var")) {
      for (const declarator of node.declarations) {
        if (declarator.id.type !== "Identifier" || declarator.init === null) continue
        const init = unwrap(declarator.init)
        if (init.type !== "ArrowFunctionExpression" && init.type !== "FunctionExpression" && init.type !== "ClassExpression") continue
        out.push({ kind: "declaration", code: `${node.kind} ${text(declarator.id)} = ${text(declarator.init)}`, name: declarator.id.name, sealed: isSealed(init), helpers: [] })
      }
    }
  }
  return out
}

/** A cell's top level, as a cell that can outlive its turn is compiled by (cell-scope.ts, psycho.ts): where each line that runs starts, and what it declares. */
export interface TopLevel {
  /** Each statement that runs: its offset in the source, its line (from 1), and the names of `unset` it declares. */
  readonly marks: ReadonlyArray<{ readonly at: number; readonly line: number; readonly names: ReadonlyArray<string> }>
  /** The names `const`, `class`, `function`, `import` and a `let` with a value declare: unset, and no binding, until their line runs. */
  readonly unset: ReadonlySet<string>
  readonly functions: ReadonlyArray<string>
  /** Whether it is strict: such code cannot set a name that nothing declares. */
  readonly strict: boolean
  /** The line its last statement ends on. */
  readonly lines: number
}

/** The names a declaration's pattern binds. */
const namesIn = (pattern: Node): ReadonlyArray<string> => {
  if (pattern.type === "Identifier") return [pattern.name]
  if (pattern.type === "ObjectPattern") return pattern.properties.flatMap((each) => namesIn(boundBy(each)))
  if (pattern.type === "ArrayPattern") return pattern.elements.flatMap((each) => namesOf(Option.fromNullishOr(each)))
  if (pattern.type === "RestElement") return namesIn(pattern.argument)
  if (pattern.type === "AssignmentPattern") return namesIn(pattern.left)
  return []
}

/** The names of a pattern that may be left out: a hole in an array's, a default export's name. */
const namesOf = (pattern: Option.Option<Node>): ReadonlyArray<string> => Option.match(pattern, { onNone: () => [], onSome: namesIn })

/** What a part of an object pattern binds: the rest's name, or the property's own pattern. */
const boundBy = (part: Extract<Node, { type: "ObjectPattern" }>["properties"][number]): Node => {
  if (part.type === "RestElement") return part.argument
  return part.value
}

/** The names statement `node` declares that hold nothing until it runs. A `var`'s, an enum's and those of a `let` without a value, which no code sets, are there from the start. */
const unsetBy = (node: Statement): ReadonlyArray<string> => {
  if (node.type === "ImportDeclaration") return node.specifiers.map((each) => each.local.name)
  if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") return namesOf(Option.fromNullishOr(node.id))
  if (node.type === "VariableDeclaration" && node.kind !== "var") return node.declarations.filter((each) => !Predicate.isNull(each.init)).flatMap((each) => namesIn(each.id))
  return []
}

/** Statements no code is left of. */
const TYPES = new Set(["TSDeclareFunction", "TSTypeAliasDeclaration", "TSInterfaceDeclaration", "EmptyStatement"])
/** Whether code is left of statement `node`: none is of a type, or of declarations without a value. */
const leavesCode = (node: Statement): boolean => {
  if (TYPES.has(node.type) || ("declare" in node && node.declare)) return false
  if (node.type === "ExportNamedDeclaration") return Option.exists(Option.fromNullishOr(node.declaration), leavesCode)
  return node.type !== "VariableDeclaration" || node.declarations.some((each) => !Predicate.isNull(each.init))
}

/** No line starts at a function (a mark would part its overloads), nor where no code is left: a mark after the last code would be the cell's value. */
const isStill = (node: Statement) => node.type === "FunctionDeclaration" || !leavesCode(node)

/** `source`'s top level; none when it does not parse. */
export const topLevelOf = (source: string): Option.Option<TopLevel> =>
  Option.map(statementsOf(source), (body) => {
    let [line, read] = [1, 0]
    /** The line at `offset`; asked in order, so the source is read once. */
    const lineAt = (offset: number) => {
      for (; read < offset; read++) if (source.charCodeAt(read) === 10) line++
      return line
    }
    const marks: Array<TopLevel["marks"][number]> = []
    let lines = 1
    for (const node of body) {
      const starts = lineAt(node.start)
      // A directive stays first: a mark before it would make it a plain string.
      if (!isStill(node) && !("directive" in node && Predicate.isString(node.directive))) marks.push({ at: node.start, line: starts, names: unsetBy(node) })
      lines = lineAt(node.end)
    }
    const functions = body.filter((node) => node.type === "FunctionDeclaration").flatMap(unsetBy)
    const strict = body.some((node) => "directive" in node && node.directive === "use strict")
    return { marks, strict, unset: new Set(body.flatMap(unsetBy)), functions, lines }
  })

/** One change to a text: what stood from `start` to `end`, and what stands there instead. */
interface Change {
  readonly start: number
  readonly end: number
  readonly text: string
}

/** The names a pattern sets whose default waits, each as its target and default. */
type Default = Extract<Node, { type: "AssignmentPattern" }>
const defaultsIn = (pattern: Node): ReadonlyArray<{ readonly at: Default; readonly shorthand: boolean }> => {
  if (pattern.type === "ObjectPattern")
    return pattern.properties.flatMap((each) => defaultsIn(boundBy(each)).map((found) => ({ at: found.at, shorthand: found.shorthand || (each.type === "Property" && each.shorthand) })))
  if (pattern.type === "ArrayPattern") return pattern.elements.flatMap((each) => Option.match(Option.fromNullishOr(each), { onNone: () => [], onSome: defaultsIn }))
  if (pattern.type === "RestElement") return defaultsIn(pattern.argument)
  if (pattern.type === "AssignmentPattern") return [{ at: pattern, shorthand: false }, ...defaultsIn(pattern.left)]
  return []
}

/**
 * `code`, a transpiled cell, with each of `names` it sets to a value it waits for (`r = await call()`) looked up once that
 * value is there. JavaScript looks the name up first; a name a newer cell declared during the wait would be set for that
 * cell. `held` is a variable the code can reach, free for the value: nothing runs between its two uses.
 */
export const setAfterWait = (code: string, names: ReadonlyArray<string>, held: string): string => {
  const parsed = Option.liftThrowable(() => parseSync("cell.js", code, { lang: "js", sourceType: "script" }))()
  const waits: Array<number> = []
  const functions: Array<Node> = []
  const sets: Array<Extract<Node, { type: "AssignmentExpression" }>> = []
  const wait = (node: Node) => void waits.push(node.start)
  const inner = (node: Node) => void functions.push(node)
  for (const { program } of Option.toArray(parsed))
    new Visitor({ AwaitExpression: wait, YieldExpression: wait, FunctionExpression: inner, ArrowFunctionExpression: inner, FunctionDeclaration: inner, AssignmentExpression: (node) => void sets.push(node) }).visit(program)
  const within = (at: number, node: Node) => node.start <= at && at < node.end
  /** Whether the code around `node` waits in it: a function in it that waits is its own. */
  const waitsIn = (node: Node) => waits.some((at) => within(at, node) && !functions.some((each) => within(each.start, node) && within(at, each)))
  const changes = sets.flatMap(({ left, operator, right, end }): ReadonlyArray<Change> => {
    if (left.type !== "Identifier")
      return defaultsIn(left).flatMap(({ at, shorthand }) => {
        if (at.left.type !== "Identifier" || !names.includes(at.left.name) || !waitsIn(at.right)) return []
        const { name, start, end: after } = at.left
        const key = [`${name}: `].filter(() => shorthand).join("")
        return [{ start, end: after, text: `${key}({ set it(${held}) { ${name} = ${held} } }).it` }]
      })
    if (!names.includes(left.name) || !waitsIn(right)) return []
    const value = code.indexOf(operator, left.end) + operator.length
    const sign = operator.slice(0, -1)
    const [before, after] = [`(${held} = (`, `), ${left.name} = ${held})`]
    if (["&&", "||", "??"].includes(sign)) return [{ start: left.start, end: value, text: `(${left.name} ${sign} ${before}` }, { start: end, end, text: `${after})` }]
    return [{ start: left.start, end: value, text: before + [`${left.name} ${sign} (`].filter(() => sign !== "").join("") }, { start: end, end, text: [")"].filter(() => sign !== "").join("") + after }]
  })
  const parts: Array<string> = []
  let from = 0
  // Where two end together, the inner one's end was found later, and stands first.
  for (const { start, end, text } of changes.toReversed().toSorted((one, other) => one.start - other.start)) {
    parts.push(code.slice(from, start), text)
    from = end
  }
  return [...parts, code.slice(from)].join("")
}

/** A declaration that ran, with the value it bound. */
export interface Entry extends Declared {
  readonly value: unknown
}

/** The declarations a new worker runs again, in the order they ran. */
export const makeDeclarations = () => {
  let entries: Entry[] = []
  return {
    /**
     * After a cell: what it declared and did bind joins the end; any other name it
     * bound is no longer a declaration. A bare import is kept once the cell ends well.
     * `valueOf` reads a global as the cell left it.
     */
    record: (declared: ReadonlyArray<Declared>, bound: ReadonlyArray<string>, ok: boolean, valueOf: (name: string) => unknown) => {
      const rebound = new Set(bound)
      const latest = new Map<string, Declared>()
      const bare: Declared[] = []
      for (const item of declared) {
        if (item.name === undefined) {
          if (ok && !bare.some((other) => other.code === item.code)) bare.push(item)
          continue
        }
        if (!rebound.has(item.name)) continue
        // An import binds what it imports; a declaration counts only when it left a function or class.
        if (item.kind === "declaration" && typeof valueOf(item.name) !== "function") continue
        latest.delete(item.name)
        latest.set(item.name, item)
      }
      entries = entries.filter((entry) =>
        entry.name === undefined ? !bare.some((item) => item.code === entry.code) : !rebound.has(entry.name),
      )
      for (const item of [...bare, ...latest.values()]) entries.push({ ...item, value: item.name === undefined ? undefined : valueOf(item.name) })
    },
    /** The snapshot's side of the declarations, against the globals as they are now (`snapshotOf`). */
    snapshot: (globals: ReadonlyMap<string, unknown>) => snapshotOf(entries, globals),
  }
}

/** What a snapshot keeps of the declarations. */
export interface DeclarationSnapshot {
  /** Imports first, then declarations, each in the order it ran. */
  readonly bindings: ReadonlyArray<SnapshotBinding>
  /** The names whose value is the one their declaration made, and the globals imports add: their source carries them. */
  readonly carried: ReadonlyMap<string, true>
  /** The prototypes whose instances restore can rebuild, each by its class's name. */
  readonly classes: ReadonlyMap<object, string>
  /** The sources' bytes. */
  readonly bytes: number
}

/**
 * The declarations as stored bindings, and what they carry, with no code a
 * cell wrote run: loops by index, built-ins taken at load, descriptors read.
 * A declared function's instances are rebuilt when every prototype above
 * theirs, up to `Object.prototype`, is a declared function's too, and no class
 * on the way has private members.
 */
const snapshotOf = (entries: ReadonlyArray<Entry>, globals: ReadonlyMap<string, unknown>): DeclarationSnapshot => {
  const bindings: SnapshotBinding[] = []
  const carried = new SafeMap<string, true>()
  const classes = new SafeMap<object, string>()
  const prototypes = new SafeMap<object, Entry>()
  let bytes = 0
  for (let pass = 0; pass < KINDS.length; pass++)
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!
      if (entry.kind !== KINDS[pass]) continue
      append(bindings, { name: entry.name ?? "", value: { [SOURCE_TAG]: "source", kind: entry.kind, code: entry.code } })
      bytes += byteLength(entry.code)
      for (let helper = 0; helper < entry.helpers.length; helper++) apply(mapSet, carried, [entry.helpers[helper], true])
      if (entry.name === undefined || !apply(mapHas, globals, [entry.name]) || !is(apply(mapGet, globals, [entry.name]), entry.value)) continue
      apply(mapSet, carried, [entry.name, true])
      const prototype = entry.kind === "declaration" ? prototypeOf(entry.value) : undefined
      if (prototype !== undefined) apply(mapSet, prototypes, [prototype, entry])
    }
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!
    const own = prototypeOf(entry.value)
    if (entry.name === undefined || own === undefined || apply(mapGet, prototypes, [own]) !== entry) continue
    let proto: object | null = own
    let rebuilt = true
    while (proto !== null && proto !== ObjectPrototype) {
      const owner = apply(mapGet, prototypes, [proto]) as Entry | undefined
      if (owner === undefined || owner.sealed || isProxy(proto)) {
        rebuilt = false
        break
      }
      proto = getPrototypeOf(proto)
    }
    if (rebuilt) apply(mapSet, classes, [own, entry.name])
  }
  return { bindings, carried, classes, bytes }
}

/** A stored declaration's kind and source; `undefined` for any other stored value. */
export const decodeDeclaration = (stored: Json): { readonly kind: Declared["kind"]; readonly code: string } | undefined => {
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return undefined
  const record = stored as { readonly [key: string]: Json }
  const { kind, code } = record
  if (record[SOURCE_TAG] !== "source" || (kind !== "import" && kind !== "declaration") || typeof code !== "string") return undefined
  return { kind, code }
}

/** A dictionary without a prototype: no setter a cell put on Object.prototype runs on it. */
const dictionary = (): Record<string, true> => Object.create(null)

/** `code` parsed as a statement, an expression or an object's member, whichever parses first. */
const parsedAsAny = (code: string): Option.Option<Program> => {
  const tries = [code, `(${code})`, `({${code}})`]
  for (let index = 0; index < tries.length; index++) {
    const parsed = parseSync("read.ts", tries[index]!, { lang: "ts", sourceType: "module" })
    if (parsed.errors.length === 0) return Option.some(parsed.program)
  }
  return Option.none()
}

/**
 * The names `code` reads (a statement, an expression or a method), every identifier but a property's or a key's.
 * Loops by index into prototype-less dictionaries, so a cell's hooks on the built-ins do not run. A key is skipped by
 * its offset, which its parent marks before the walk reaches it; a shorthand's key is its value, so it is read.
 */
export const namesRead = (code: string): ReadonlyArray<string> => {
  const names = dictionary()
  const keys = dictionary()
  const found: string[] = []
  const key = (node: { readonly computed: boolean; readonly key: { readonly start: number } }) => {
    if (!node.computed) keys[node.key.start] = true
  }
  const visitor = new Visitor({
    MemberExpression: (node) => {
      if (!node.computed) keys[node.property.start] = true
    },
    Property: (node) => {
      if (!node.shorthand) key(node)
    },
    MethodDefinition: key,
    PropertyDefinition: key,
    Identifier: (node) => {
      if (keys[node.start] === true || names[node.name] === true) return
      names[node.name] = true
      append(found, node.name)
    },
  })
  Option.map(parsedAsAny(code), (program) => visitor.visit(program))
  return found
}

/**
 * The bindings a restore would give back dead because a function they hold reads one that is: each function's free
 * names (`namesRead`) against `dead`, until no more join. Each comes back as `uses <the dead name it reads>`.
 */
export const reaching = (functions: ReadonlyArray<{ readonly name: string; readonly sources: ReadonlyArray<string> }>, dead: ReadonlyArray<string>): ReadonlyArray<{ readonly name: string; readonly uses: string }> => {
  const known = dictionary()
  for (let index = 0; index < dead.length; index++) known[dead[index]!] = true
  const reads: Array<{ readonly name: string; readonly read: ReadonlyArray<string> }> = []
  for (let index = 0; index < functions.length; index++) {
    const read: string[] = []
    const sources = functions[index]!.sources
    for (let at = 0; at < sources.length; at++) {
      const names = namesRead(sources[at]!)
      for (let each = 0; each < names.length; each++) append(read, names[each]!)
    }
    append(reads, { name: functions[index]!.name, read })
  }
  const found: Array<{ readonly name: string; readonly uses: string }> = []
  for (let grew = true; grew; ) {
    grew = false
    for (let index = 0; index < reads.length; index++) {
      const { name, read } = reads[index]!
      if (known[name] === true) continue
      for (let at = 0; at < read.length; at++) {
        if (read[at] === name || known[read[at]!] !== true) continue
        known[name] = true
        append(found, { name, uses: read[at]! })
        grew = true
        break
      }
    }
  }
  return found
}
