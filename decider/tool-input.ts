// A tool's input as a model sends it. Models send a number as a numeric string
// (`{ "id": "16" }`) and a list as a JSON-array string (`{ "tags": "[\"a\"]" }`)
// often enough that a plain struct refuses calls whose meaning is clear.
// `toolInput` wraps a tool's input struct: its JSON Schema (what the model sees)
// is the struct's own, and decoding first reads such a string as what its field
// takes, then decodes with the struct, so anything else fails as before. A model
// also writes `null` for a field it means to leave out: on an optional field
// that takes no null (a list's items included) it reads as the field left out.
//
// Number fields take `Schema.Finite` or `Schema.Int`, never `Schema.Number`: the
// JSON Schema of `Schema.Number` adds a string branch (`"Infinity"`, `"NaN"`) that
// invites the model to send numbers as strings.
import { Array as Arr, Option, Predicate, Schema, SchemaAST, SchemaParser, SchemaTransformation } from "effect"

const NUMERIC = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/

/** A member that takes no value: `undefined`, `null` or `void`. */
const isAbsent = (ast: SchemaAST.AST) => Predicate.isTagged(ast, "Undefined") || Predicate.isTagged(ast, "Null") || Predicate.isTagged(ast, "Void")

/** The members a field's encoded side takes, unions flattened, `undefined` and `null` dropped. */
const kindsOf = (ast: SchemaAST.AST): ReadonlyArray<SchemaAST.AST> =>
  ast._tag === "Union"
    ? ast.types.flatMap(kindsOf)
    : isAbsent(ast)
      ? []
      : [ast]

const jsonArray = (text: string): ReadonlyArray<unknown> | undefined => {
  if (!text.startsWith("[")) return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    return Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * A field's value read as what the field takes: a JSON-array string as the array
 * when the field takes an array, a numeric string as its number when the field
 * takes only a number. Any other value is left as it is, for the field to judge.
 */
export const coerceField = (field: SchemaAST.AST, value: unknown): unknown => {
  if (typeof value !== "string") return value
  const kinds = kindsOf(SchemaAST.toEncoded(field))
  const text = value.trim()
  if (kinds.some((kind) => kind._tag === "Arrays")) {
    const array = jsonArray(text)
    if (array !== undefined) return array
  }
  if (kinds.length > 0 && kinds.every((kind) => kind._tag === "Number") && NUMERIC.test(text)) return Number(text)
  return value
}

/** Every member of a field's encoded side, unions flattened. */
const membersOf = (ast: SchemaAST.AST): ReadonlyArray<SchemaAST.AST> => {
  if (SchemaAST.isUnion(ast)) return ast.types.flatMap(membersOf)
  return [ast]
}

/** A field `null` leaves out: one whose key may be absent, or that takes `undefined`, and that takes no `null`. */
const nullLeavesOut = (field: SchemaAST.AST) => {
  const members = membersOf(SchemaAST.toEncoded(field))
  return (SchemaAST.isOptional(field) || members.some(SchemaAST.isUndefined)) && !members.some(SchemaAST.isNull)
}

/** The struct a list field's items take, when it takes one. */
const itemObjectsOf = (field: SchemaAST.AST): Option.Option<SchemaAST.Objects> =>
  Arr.findFirst(membersOf(SchemaAST.toEncoded(field)), (member) => SchemaAST.isArrays(member) && member.elements.length === 0 && member.rest.length === 1).pipe(
    Option.filter(SchemaAST.isArrays),
    Option.flatMap((list) => Arr.head(list.rest)),
    Option.filter(SchemaAST.isObjects),
  )

/** One field of an object as `coerceObject` reads it: its name and its schema. */
interface Property {
  readonly name: PropertyKey
  readonly type: SchemaAST.AST
}

/**
 * An input object with each field read by `coerceField`, a null that leaves a field out dropped, and a list's struct
 * items read alike; anything not an object is left as it is.
 */
const coerceObject = (properties: ReadonlyArray<Property>, input: unknown) => {
  if (!Predicate.isObject(input) || Array.isArray(input)) return input
  const record = input as Record<string, unknown>
  const next = { ...record }
  let changed = false
  for (const { name, type } of properties) {
    const key = String(name)
    if (!Object.hasOwn(record, key)) continue
    const value = record[key]
    if (Predicate.isNull(value) && nullLeavesOut(type)) {
      delete next[key]
      changed = true
      continue
    }
    const coerced = coerceField(type, value)
    const items = itemObjectsOf(type)
    let read = coerced
    if (Option.isSome(items) && Array.isArray(coerced)) read = coerceList(items.value, coerced)
    if (read === value) continue
    next[key] = read
    changed = true
  }
  if (!changed) return input
  return next
}

const coerceList = (items: SchemaAST.Objects, list: ReadonlyArray<unknown>): ReadonlyArray<unknown> => {
  const read = list.map((item) => coerceObject(items.propertySignatures, item))
  if (read.every((item, index) => item === list[index])) return list
  return read
}

/** The type `toolInput` gives: the struct's own `Type` and `Encoded`. */
export interface toolInput<S extends Schema.Struct<Schema.Struct.Fields>>
  extends Schema.declareConstructor<S["Type"], S["Encoded"], readonly [S]> {
  readonly "Rebuild": toolInput<S>
}

/**
 * A tool's input that reads a numeric string as a number field's number and a
 * JSON-array string as an array field's array before it decodes with `struct`.
 * Its JSON Schema is `struct`'s, unchanged.
 */
export const toolInput = <S extends Schema.Struct<Schema.Struct.Fields>>(struct: S): toolInput<S> =>
  Schema.declareConstructor<S["Type"], S["Encoded"]>()(
    [struct],
    ([codec]) =>
      (input, _ast, options) =>
        SchemaParser.decodeUnknownEffect(codec)(coerceObject(Object.entries(struct.fields).map(([name, field]) => ({ name, type: field.ast })), input), options),
    {
      expected: "object",
      toCodecJson: () => Schema.link<S["Type"]>()(struct, SchemaTransformation.passthrough({ strict: false })),
    },
  ) as toolInput<S>
