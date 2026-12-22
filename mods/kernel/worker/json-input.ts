/**
 * What a cell hands a tool, as the JSON the tool receives: `undefined` goes as `JSON.stringify` treats it (an object's
 * field is dropped, a list's item is null), so `tools.shell({ command, workdir: options.workdir })` is a call. Any
 * other value that is not JSON is refused, by the tool and the value's place in the input.
 *
 * @module
 */
import { Option, Predicate, Result, Schema } from "effect"
import { Host } from "psychoscript/effect"
import type { Json } from "../frame.ts"
import { toolPath } from "./program.ts"
import { Crossing } from "./psycho-lift.ts"

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/
const quoted = Schema.encodeSync(Schema.fromJsonString(Schema.Union([Schema.String, Schema.Number])))
const isLeaf = Schema.is(Schema.Union([Schema.Null, Schema.String, Schema.Boolean, Schema.Finite]))
const keysOf = Schema.decodeUnknownSync(Schema.Array(Schema.Union([Schema.String, Schema.Number])))

/** The source that reaches field or item `key` of the value at `path`. */
const fieldOf = (path: string, key: string | number) => {
  if (Predicate.isString(key) && IDENTIFIER.test(key)) return `${path}.${key}`
  return `${path}[${quoted(key)}]`
}
/** The source that reaches a value of the input by its keys, as the program found them. */
export const pathOfKeys = (keys: Schema.Json | Uint8Array): string => keysOf(keys).reduce<string>(fieldOf, "input")

/** The refusal of a call of tool `id` for the value at `path` of its input. */
export const notJsonAt = (id: string, path: string, what: string) => `${toolPath(id)}: ${path} is ${what}, which is not JSON`

const prototypeOf = <A>(value: A) => Option.fromNullishOr(Object.getPrototypeOf(value))
/** Whether an object is a plain one: one of a class (a Date, a Map, bytes) is not JSON. */
const isPlain = <A>(value: A) => Option.isNone(Option.flatMap(prototypeOf(value), prototypeOf))

/** What a value that is not JSON is, as the refusal says it. */
const kindOf = <A>(value: A): string => {
  if (Predicate.isFunction(value) || Object.is(value, Host.functionMarker)) return "a function"
  if (Predicate.isObjectKeyword(value)) return `a ${value.constructor.name}`
  return String(value)
}

/** The input of a call of tool `id` as JSON (no input is `{}`), or the TypeError that names the value that is not. */
export const jsonInputOf = <A>(id: string, input: A): Result.Result<Json, Crossing> => {
  const refuse = (path: string, what: string) => Result.fail(new Crossing({ name: "TypeError", message: notJsonAt(id, path, what) }))
  /** `value` as JSON; `holders` are the objects it is inside of, so one met again is a cycle. */
  const jsonOf = <V>(value: V, path: string, holders: ReadonlyArray<object>): Result.Result<Json, Crossing> => {
    if (isLeaf(value)) return Result.succeed(value)
    if (!Predicate.isObjectKeyword(value) || Predicate.isFunction(value)) return refuse(path, kindOf(value))
    if (holders.includes(value)) return refuse(path, "a circular value")
    const inside = [...holders, value]
    if (Array.isArray(value))
      return Result.all(Array.from(value, (item, index) => jsonOf(Option.getOrNull(Option.fromNullishOr(item)), fieldOf(path, index), inside)))
    if (!isPlain(value)) return refuse(path, kindOf(value))
    const fields = Object.entries(value).filter(([, field]) => !Predicate.isUndefined(field))
    return Result.map(
      Result.all(fields.map(([key, field]) => Result.map(jsonOf(field, fieldOf(path, key), inside), (json) => [key, json] as const))),
      Object.fromEntries,
    )
  }
  return jsonOf(input ?? {}, "input", [])
}
