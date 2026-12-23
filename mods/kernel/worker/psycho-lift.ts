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

/**
 * A host failure as the program catches it: an Error of the failure's own name and message. psychoscript gives the
 * program an Effect's failure by its `name` and `message` (a tagged error crosses as a nameless, wordless Error), so
 * every failure a host function answers crosses as one of these (`crossing`).
 */
export class Crossing extends Data.Error<{ readonly name: string; readonly message: string }> {}

/** A handle read for a method it lacks, in JavaScript's words for one. */
export const notAMethod = (message: string) => new Crossing({ name: "TypeError", message })

/** What a method or a call threw, as it threw it. */
export class Thrown extends Data.TaggedError("Thrown")<{ readonly cause: unknown }> {}

/** Text of a thrown value that is not an Error. */
const textOf = (cause: unknown): string => {
  if (Predicate.isString(cause)) return cause
  return Option.getOrElse(Option.map(Option.liftPredicate(cause, Predicate.hasProperty("message")), (each) => String(each.message)), () => String(cause))
}

/** `cause` as it crosses to the program: its own name and message; what a call threw, as it threw it. */
export const crossing = (cause: unknown): Crossing => {
  if (cause instanceof Thrown) return crossing(cause.cause)
  if (cause instanceof Crossing) return cause
  if (cause instanceof Error) return new Crossing({ name: cause.name, message: cause.message })
  return new Crossing({ name: "Error", message: textOf(cause) })
}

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

/** Runs host code as the cell's whose program asks for it, so the calls it makes are that cell's; what it throws is `Thrown`. */
export type AsCell = <A>(work: () => A) => Effect.Effect<A, Thrown>

/** Calls method `name` of `target` with `args`, as the asking cell's, and awaits what it answers. */
const invoke = (asCell: AsCell, target: HostObject, name: string, args: ReadonlyArray<Schema.Json>): Effect.Effect<HostValue, Thrown> => {
  const method = target[name]
  if (!Predicate.isFunction(method)) return Effect.fail(new Thrown({ cause: notAMethod(`${name} is not a method of this handle`) }))
  return Effect.flatMap(asCell(() => method.call(target, ...args)), settled)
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

/** A restored handle a batch revive answers for: live again, or gone, with the words its registry gives for it. */
export type Revived = { readonly found: HostObject } | { readonly gone: string }

/** How a restore's handles are built again: each by `one`, from its id; the ids `many` takes, all from one call. */
export interface Reviving {
  readonly one: (id: string) => Effect.Effect<HostObject, Thrown>
  readonly many: {
    readonly takes: (id: string) => boolean
    /** Each id it answers for, by id; one it leaves out, and every one when it fails, builds itself at its first use, from a call of this for itself, then by `one`. */
    readonly revive: (ids: ReadonlyArray<string>) => Effect.Effect<ReadonlyMap<string, Revived>, Thrown>
  }
}

/** A handle a restore brought back and no cell has checked yet. */
interface Unchecked {
  readonly id: string
  /** Builds it again by its id, or marks it lost. */
  readonly check: Effect.Effect<void>
  /** What a batch revive found of it. */
  readonly settle: (revived: Revived) => void
}

/**
 * The lifting of one evaluator: `lift` gives the program a host value, and `codec` keeps the handles inside a host
 * call's result across a snapshot (psychoscript's `snapshot` option), building each again by `reviving`, from its id.
 * Every handle's methods, of whichever kind, run by `asCell`: a call belongs to the cell that makes it, not to the one
 * that made the handle, nor to the one that is open.
 */
export const makeLifting = (reviving: Reviving, asCell: AsCell) => {
  const hostOf = new WeakMap<object, HostObject>()
  /** Each handle a restore brought back and no cell has checked yet. */
  let unchecked: Array<Unchecked> = []
  /** The ids of the handles a check found gone: the registry no longer knows them. */
  const lost = new Set<string>()
  /** A value of a field or a method's answer as the program reads it. */
  const liftField = (value: HostValue) => Option.getOrUndefined(Option.map(Option.liftPredicate(value, isHostValue), lift))
  const handleOf = (live: Live) => {
    const out: { [key: string]: Lifted } = {}
    for (const key of new Set([...Object.keys(dataOf(live.host)), ...LATER_FIELDS])) out[key] = Host.getter(() => liftField(live.host[key]))
    for (const name of live.methods)
      out[name] = Host.fn((args) => Effect.mapError(Effect.map(invoke(asCell, live.host, name, args), liftField), crossing), { type: "async" })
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
    let gone = Option.none<Crossing>()
    const id = handleIdOf(data)
    // Given the data it had, so its next read goes on from where the saved one was.
    const found = (host: HostObject) => {
      live = Option.some(Object.assign(host, dataOf(holder)))
      return host
    }
    const lose = (words: string) => {
      lost.add(id)
      gone = Option.some(new Crossing({ name: "Error", message: `The handle ${id} was lost: its server went, and the work it ran with it (${words})` }))
    }
    // Built again from its id, by the list where its kind has one: a list is no look at the work, so the method that
    // follows is the first (a check here would make a `refresh` the second look, which ends the turn: ../second-look.ts)
    // and shows what is new since the cell's own last look. A list that fails leaves the check.
    const listed = Effect.flatMap(Effect.option(reviving.many.revive([id])), (revived) =>
      Option.match(Option.flatMap(revived, (each) => Option.fromUndefinedOr(each.get(id))), {
        onNone: () => reviving.one(id),
        onSome: (each) => {
          if ("found" in each) return Effect.succeed(each.found)
          return Effect.fail(new Thrown({ cause: new Crossing({ name: "Error", message: each.gone }) }))
        },
      }),
    )
    const rebuilt = Effect.suspend(() => {
      if (reviving.many.takes(id)) return listed
      return reviving.one(id)
    })
    const liveNow = Effect.map(rebuilt, found)
    // Checked as the next cell starts, when its calls are served: one the registry lost is named by that cell, and its
    // methods say it was lost, with its id.
    unchecked.push({
      id,
      check: Effect.matchEffect(liveNow, { onSuccess: () => Effect.void, onFailure: (thrown) => Effect.sync(() => lose(crossing(thrown).message)) }),
      settle: (revived) => {
        if ("found" in revived) found(revived.found)
        else lose(revived.gone)
      },
    })
    for (const name of methods) {
      const method: HostMethod = (...args) =>
        Effect.gen(function* () {
          for (const words of Option.toArray(gone)) return yield* Effect.fail(new Thrown({ cause: words }))
          const host = yield* Option.match(live, { onSome: Effect.succeed, onNone: () => liveNow })
          const result = yield* invoke(asCell, host, name, args)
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
  /**
   * Checks each handle a restore brought back, once, in the cell that runs first after it: the kinds `many` takes
   * from one call for them all (a failed one leaves them as they were: each builds itself at its first use), each other
   * by its own.
   */
  const checkRestored = Effect.suspend(() => {
    const restored = unchecked
    unchecked = []
    const batched = restored.filter((each) => reviving.many.takes(each.id))
    const single = restored.filter((each) => !reviving.many.takes(each.id))
    const singles = Effect.all(single.map((each) => each.check), { concurrency: 4 })
    if (batched.length === 0) return Effect.asVoid(singles)
    const settleAll = (revived: ReadonlyMap<string, Revived>) =>
      Effect.sync(() => {
        for (const each of batched) for (const answer of Option.toArray(Option.fromUndefinedOr(revived.get(each.id)))) each.settle(answer)
      })
    const batch = Effect.ignore(Effect.flatMap(reviving.many.revive(batched.map((each) => each.id)), settleAll))
    return Effect.asVoid(Effect.all([batch, singles], { concurrency: 2 }))
  })
  return { lift, liftField, codec, checkRestored, isLost: (id: string) => lost.has(id) }
}
