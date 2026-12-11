/**
 * Live handles across the psychoscript boundary (psycho.ts). What a tool call answers in this process is data, or a
 * live handle (shell-handle.ts, call-handle.ts, subagent-handle.ts: an object with methods). The program gets data as
 * it is, and a handle as an object of getters over the live one and of host methods; a snapshot keeps a handle as its
 * data and its method names, and a restore builds the live one again from its id at its first method call.
 *
 * @module
 */
import { Data, Effect, Option, Predicate, Schema } from "effect"
import { Host } from "psychoscript/effect"

/** Keys a live handle's methods never cross as: JavaScript reads them on its own. */
const NOT_METHODS = new Set(["constructor", "toJSON", "toString", "valueOf", "then", "inspect"])
/** Fields a handle gains as it runs (shell-handle.ts, call-handle.ts, subagent-handle.ts): a getter each, from the start. */
const LATER_FIELDS = ["exitCode", "signal", "timedOut", "backgrounded", "value", "error", "message", "note"]

/** A host object as a tool's answer holds it: each field as the live object gives it when read. */
export interface HostObject {
  readonly [key: string]: HostValue
}
/** A live handle's method: it answers a value, a promise of one, or an Effect (a handle a restore brought back). */
export type HostMethod = (this: HostObject, ...args: ReadonlyArray<Schema.Json>) => HostValue | PromiseLike<HostValue> | Effect.Effect<HostValue, Thrown>
/** What a tool's answer holds: JSON data, a method, a host object or a list. A method that answers nothing gives undefined. */
export type HostValue = Schema.Json | HostMethod | HostObject | ReadonlyArray<HostValue>

/** What crosses to the program for a host value: data, a host function or getter, or an object or a list of them. */
export type Lifted = HostValue | Host.Fn<never> | Host.Getter<never> | { readonly [key: string]: Lifted } | ReadonlyArray<Lifted>

/** A host value is anything a tool answers but a symbol or a bigint; undefined crosses as it is. */
export const isHostValue = (value: unknown): value is HostValue =>
  Predicate.isObjectKeyword(value) || Predicate.isString(value) || Predicate.isNumber(value) || Predicate.isBoolean(value) || Predicate.isNull(value)

/** A handle read for a method it lacks. */
export class NotAMethod extends Data.TaggedError("NotAMethod")<{ readonly message: string }> {}

/** What a method or a call threw, as it threw it. */
export class Thrown extends Data.TaggedError("Thrown")<{ readonly cause: unknown }> {}

/** A host object with methods: a live handle. */
interface Live {
  readonly host: HostObject
  readonly methods: ReadonlyArray<string>
}

/** The methods `value` and its prototypes hold, by name. */
const methodsOf = (value: HostObject): ReadonlyArray<string> => {
  const names = new Set<string>()
  let at = Option.some(value)
  while (Option.isSome(at) && at.value !== Object.prototype) {
    const here = at.value
    for (const key of Object.getOwnPropertyNames(here))
      if (!NOT_METHODS.has(key) && Predicate.isFunction(Object.getOwnPropertyDescriptor(here, key)?.value)) names.add(key)
    at = Option.fromNullishOr(Object.getPrototypeOf(here))
  }
  return [...names]
}

/** A host value that is an object: not a list, not a function. */
export const isHostObject = (value: HostValue): value is HostObject => Predicate.isObject(value) && !Array.isArray(value) && !Predicate.isFunction(value)

/** `value` as a live handle: a host object with methods. */
const liveOf = (value: HostValue): Option.Option<Live> =>
  Option.filter(
    Option.map(Option.liftPredicate(value, isHostObject), (host) => ({ host, methods: methodsOf(host) })),
    (live) => live.methods.length > 0,
  )

/** A host object's own data fields: every own enumerable one but a function. */
const dataOf = (value: HostObject): HostObject => Object.fromEntries(Object.entries(value).filter(([, each]) => !Predicate.isFunction(each)))

/** A value a method answered, awaited: its promise or its Effect settled, a failure as `Thrown`. */
export const settled = (value: HostValue | PromiseLike<HostValue> | Effect.Effect<HostValue, Thrown>): Effect.Effect<HostValue, Thrown> => {
  if (Effect.isEffect(value)) return value
  if (Predicate.isPromiseLike(value)) return Effect.tryPromise({ try: () => value, catch: (cause) => new Thrown({ cause }) })
  return Effect.succeed(value)
}

/** Calls method `name` of `target` with `args`, and awaits what it answers. */
export const invoke = (target: HostObject, name: string, args: ReadonlyArray<Schema.Json>): Effect.Effect<HostValue, Thrown> => {
  const method = target[name]
  if (!Predicate.isFunction(method)) return Effect.fail(new Thrown({ cause: new NotAMethod({ message: `${name} is not a method of this handle` }) }))
  return Effect.try({ try: () => method.call(target, ...args), catch: (cause) => new Thrown({ cause }) }).pipe(Effect.flatMap(settled))
}

/** A live handle's data as a snapshot keeps it: its JSON fields, and its method names. */
const Kept = Schema.Struct({ __live: Schema.Struct({ data: Schema.Record(Schema.String, Schema.Json), methods: Schema.Array(Schema.String) }) })
const keptOf = Schema.decodeUnknownOption(Kept)
const isJson = Schema.is(Schema.Json)
const idOf = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }))
const sessionIdOf = Schema.decodeUnknownOption(Schema.Struct({ sessionID: Schema.String }))
/** The id a handle's data names it by: a shell's or a call's `id`, a subagent's `sessionID`. */
const handleIdOf = (data: HostObject): string =>
  Option.getOrElse(Option.orElse(Option.map(idOf(data), (each) => each.id), () => Option.map(sessionIdOf(data), (each) => each.sessionID)), () => "")

/**
 * The lifting of one evaluator: `lift` gives the program a host value, and `codec` keeps the handles inside a host
 * call's result across a snapshot (psychoscript's `snapshot` option), building each again by `revive`, from its id.
 */
export const makeLifting = (revive: (id: string) => Effect.Effect<HostObject, Thrown>) => {
  const hostOf = new WeakMap<object, HostObject>()
  /** A value of a field or a method's answer as the program reads it. */
  const liftField = (value: HostValue) => Option.getOrUndefined(Option.map(Option.liftPredicate(value, isHostValue), lift))
  const handleOf = (live: Live) => {
    const out: { [key: string]: Lifted } = {}
    for (const key of new Set([...Object.keys(dataOf(live.host)), ...LATER_FIELDS])) out[key] = Host.getter(() => liftField(live.host[key]))
    for (const name of live.methods) out[name] = Host.fn((args) => Effect.map(invoke(live.host, name, args), liftField), { type: "async" })
    hostOf.set(out, live.host)
    return out
  }
  const lift = (value: HostValue): Lifted => {
    if (Array.isArray(value)) return value.map(lift)
    return Option.match(liveOf(value), { onNone: () => value, onSome: handleOf })
  }
  /** A handle kept by a snapshot: its data, and methods that build the live one again at their first use. */
  const revived = (data: HostObject, methods: ReadonlyArray<string>): HostObject => {
    const holder = { ...data }
    let live = Option.none<HostObject>()
    const id = handleIdOf(data)
    // Built again from its id, then given the data it had, so its next read goes on from where the saved one was.
    const liveNow = Option.match(live, {
      onSome: Effect.succeed,
      onNone: () => Effect.tap(Effect.map(revive(id), (host) => Object.assign(host, dataOf(holder))), (host) => Effect.sync(() => (live = Option.some(host)))),
    })
    for (const name of methods) {
      const method: HostMethod = (...args) =>
        Effect.gen(function* () {
          const host = yield* Option.match(live, { onSome: Effect.succeed, onNone: () => liveNow })
          const result = yield* invoke(host, name, args)
          Object.assign(holder, dataOf(host))
          if (result === host) return holder
          return result
        })
      Object.defineProperty(holder, name, { enumerable: false, value: method })
    }
    return holder
  }
  const codec: Host.Snapshot = {
    encode: (value) => {
      if (Array.isArray(value)) return value.map(codec.encode)
      if (!Predicate.isObject(value)) return value
      return Option.match(Option.fromUndefinedOr(hostOf.get(value)), {
        onSome: (host) => ({ __live: { data: Object.fromEntries(Object.entries(dataOf(host)).filter(([, each]) => isJson(each))), methods: methodsOf(host) } }),
        onNone: () => Object.fromEntries(Object.entries(value).map(([key, each]) => [key, codec.encode(each)])),
      })
    },
    decode: (data) => {
      if (Array.isArray(data)) return data.map(codec.decode)
      if (!Predicate.isObject(data)) return data
      return Option.match(keptOf(data), {
        onSome: (kept) => lift(revived(kept.__live.data, kept.__live.methods)),
        onNone: () => Object.fromEntries(Object.entries(data).map(([key, each]) => [key, codec.decode(each)])),
      })
    },
  }
  return { lift, liftField, codec }
}
