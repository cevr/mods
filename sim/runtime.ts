// The world's runtime: every fiber of a simulated run on one scheduler, one
// clock and one seed, all of it synchronous.
//
// - The scheduler keeps each fiber's tasks in order. Effect's own scheduler
//   gives each fiber its own dispatcher, so this is the only order Effect
//   promises. The seed chooses which fiber's next task runs among those that
//   are ready, so one seed replays one interleaving and other seeds try
//   others. Nothing runs until the world drains the queue.
// - The clock moves only when `advance` moves it. A sleep is a timer in the
//   world's list. `advance` fires the due timers one at a time, in time order,
//   with timers due at the same instant ordered by the seed, and settles after
//   each one.
// - `settle` drains the scheduler until no fiber has a task left. A fiber that
//   waits on something outside the world (a real timer, a promise, a file, the
//   network) never gets its answer inside a drain, so `run` says it waits
//   instead of hanging.
//
// The plugins see the same clock and a seeded `Random` (Effect's
// `Random.withSeed`); the world's own choices draw from a second generator on
// the same seed, so a plugin's ids do not move when the world draws.
import { Array as Arr, Clock, Context, Data, Duration, Effect, type Exit, type Fiber, Logger, Option, Predicate, Random, References, Scheduler, Schema } from "effect"
import { bumpWork, copyWorkCounters, emptyWorkCounters, type WorkCounterKey, type WorkCounters } from "./counters.ts"
import { isDigestActive, recordScheduleDecision } from "./digest.ts"

/** A run the world cannot finish: it waits outside the world, it does not settle, or it failed. */
export class SimError extends Data.TaggedError("SimError")<{ readonly message: string }> {}

/** A seeded generator: Effect's `Random` on the seed. */
export const generator = (seed: string | number): Random.Random =>
  Effect.runSync(
    Effect.gen(function* () {
      return yield* Random.Random
    }).pipe(Random.withSeed(seed)),
  )

/** A whole number in [0, n). */
export const below = (random: Random.Random, n: number) => Math.min(n - 1, Math.floor(random.nextDoubleUnsafe() * n))

/** The platform's own macrotask queue, as Effect's default scheduler reaches it: outside the world's. */
const platform = new Scheduler.MixedScheduler().makeDispatcher()

/** One turn of the JS event loop: every promise already settling settles in it; no clock is read. */
const eventLoopTurn = Effect.callback<void>((resume) => {
  platform.scheduleTask(() => resume(Effect.void), 0)
})

/** How many tasks one drain may run before the world calls it a livelock. */
export const DRAIN_LIMIT = 2_000_000

class Dispatcher implements Scheduler.SchedulerDispatcher {
  readonly tasks: Array<() => void> = []
  constructor(
    private readonly scheduler: SimScheduler,
    readonly id: number,
  ) {}
  scheduleTask(task: () => void, _priority: number) {
    this.tasks.push(task)
    if (this.tasks.length === 1) this.scheduler.ready.push(this)
  }
  flush() {
    this.scheduler.drain()
  }
}

class SimScheduler implements Scheduler.Scheduler {
  readonly executionMode = "async" as const
  readonly ready: Array<Dispatcher> = []
  private nextId = 0
  constructor(
    private readonly random: Random.Random,
    private readonly bump: (key: WorkCounterKey, delta?: number) => void,
  ) {}
  shouldYield(fiber: Fiber.Fiber<unknown, unknown>) {
    return fiber.currentOpCount >= 2048
  }
  makeDispatcher() {
    this.nextId += 1
    return new Dispatcher(this, this.nextId)
  }
  /** Runs ready tasks, one task of a dispatcher the seed picks at a time, until none is left; false past the limit. */
  drain(): boolean {
    for (let ran = 0; this.ready.length > 0; ran += 1) {
      if (ran > DRAIN_LIMIT) return false
      const readyCount = this.ready.length
      if (readyCount > 1) this.bump("nondetBranches")
      const index = below(this.random, readyCount)
      const dispatcher = this.ready[index]
      if (isDigestActive()) recordScheduleDecision(`d:${readyCount}:${index}:${dispatcher.id}`)
      const task = dispatcher.tasks.shift()
      if (dispatcher.tasks.length === 0) this.ready.splice(index, 1)
      this.bump("schedulerTasks")
      task?.()
    }
    return true
  }
}

interface Timer {
  readonly at: number
  /** The plugin copy whose fiber set it; 0 for the host's own. */
  readonly owner: number
  readonly resume: () => void
}

/** Which plugin copy a fiber works for: the world provides it under each copy's start, and its fibers inherit it. */
export const Owner = Context.Reference<number>("dotfiles-opencode/sim/Owner", { defaultValue: () => 0 })

/** What a log line keeps: no time, the world's trace holds that. */
export interface LogLine {
  readonly level: string
  readonly message: string
  readonly annotations: { readonly [key: string]: Schema.Json }
}

export type JsonObject = { readonly [key: string]: Schema.Json }

/** JSON's null value, computed once at module load for fast wire cloning. */
const JSON_NULL = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Null))("null")
const callToJson = Option.liftThrowable(<A>(fn: (...args: ReadonlyArray<string>) => ReturnType<typeof Object.prototype.valueOf>, target: A, key: string) =>
  fn.call(target, key),
)

const isOmitted = <A>(value: A): boolean => value === void 0 || Predicate.isFunction(value) || Predicate.isSymbol(value)

const hasToJson = <A>(value: A): value is A & { readonly toJSON: (key: string) => ReturnType<typeof Object.prototype.valueOf> } =>
  Predicate.hasProperty(value, "toJSON") && Predicate.isFunction(value.toJSON)

const unwrapToJson = <A>(value: A, key: string): Option.Option<A | ReturnType<typeof Object.prototype.valueOf>> => {
  if (!Predicate.isObject(value) && !Array.isArray(value)) return Option.some(value)
  if (!hasToJson(value)) return Option.some(value)
  return callToJson(value.toJSON, value, key)
}

const cloneNumber = (value: number): Schema.Json => {
  if (!Number.isFinite(value)) return JSON_NULL
  if (value === 0) return 0
  return value
}

const clonePrimitive = <A>(value: A): Option.Option<Schema.Json> => {
  if (Predicate.isString(value) || Predicate.isBoolean(value)) return Option.some(value)
  if (Predicate.isNull(value)) return Option.some(JSON_NULL)
  if (Predicate.isNumber(value)) return Option.some(cloneNumber(value))
  return Option.none()
}

const unboxPrimitive = <A>(value: A): Option.Option<Schema.Json> => {
  if (value instanceof Number) return Option.some(cloneNumber(Number(value)))
  if (value instanceof String) return Option.some(String(value))
  if (value instanceof Boolean) return Option.some(Boolean(value))
  return Option.none()
}

const cloneArray = <A>(items: ReadonlyArray<A>, seen: Set<object>): Option.Option<Schema.Json> => {
  if (seen.has(items)) return Option.none()
  seen.add(items)
  const out: Array<Schema.Json> = []
  for (let index = 0; index < items.length; index += 1) {
    const unwrapped = unwrapToJson(items[index], String(index))
    if (Option.isNone(unwrapped)) {
      seen.delete(items)
      return Option.none()
    }
    if (isOmitted(unwrapped.value)) {
      out.push(JSON_NULL)
      continue
    }
    const cloned = cloneNode(unwrapped.value, seen)
    if (Option.isNone(cloned)) {
      seen.delete(items)
      return Option.none()
    }
    out.push(cloned.value)
  }
  seen.delete(items)
  return Option.some(out)
}

interface CloneEntry {
  readonly keep: boolean
  readonly value: Schema.Json
}
const OMIT_FIELD = Option.some<CloneEntry>({ keep: false, value: JSON_NULL })

const cloneField = <A>(
  raw: A,
  key: string,
  ensureSeen: () => Set<object>,
): Option.Option<CloneEntry> => {
  const primitive = clonePrimitive(raw)
  if (Option.isSome(primitive)) return Option.some({ keep: true, value: primitive.value })
  if (isOmitted(raw)) return OMIT_FIELD
  const unwrapped = unwrapToJson(raw, key)
  if (Option.isNone(unwrapped)) return Option.none()
  if (isOmitted(unwrapped.value)) return OMIT_FIELD
  const unwrappedPrimitive = clonePrimitive(unwrapped.value)
  if (Option.isSome(unwrappedPrimitive)) return Option.some({ keep: true, value: unwrappedPrimitive.value })
  const cloned = cloneNode(unwrapped.value, ensureSeen())
  if (Option.isNone(cloned)) return Option.none()
  return Option.some({ keep: true, value: cloned.value })
}

const cloneObject = <V>(target: Readonly<Record<string, V>>, seen: Option.Option<Set<object>>): Option.Option<JsonObject> => {
  if (Option.isSome(seen) && seen.value.has(target)) return Option.none()
  const keys = Object.keys(target)
  if (keys.length === 0) return Option.some({})
  let active = seen
  const ensureSeen = () => {
    if (Option.isSome(active)) {
      active.value.add(target)
      return active.value
    }
    const created = new Set<object>([target])
    active = Option.some(created)
    return created
  }
  const out: Record<string, Schema.Json> = {}
  for (const key of keys) {
    const field = cloneField(target[key], key, ensureSeen)
    if (Option.isNone(field)) {
      if (Option.isSome(active)) active.value.delete(target)
      return Option.none()
    }
    if (field.value.keep) out[key] = field.value.value
  }
  if (Option.isSome(active)) active.value.delete(target)
  return Option.some(out)
}

const cloneNode = <A>(value: A, seen: Set<object>): Option.Option<Schema.Json> => {
  const primitive = clonePrimitive(value)
  if (Option.isSome(primitive)) return primitive
  if (Array.isArray(value)) return cloneArray(value, seen)
  if (Predicate.isObject(value)) {
    const unboxed = unboxPrimitive(value)
    if (Option.isSome(unboxed)) return unboxed
    return cloneObject(value, Option.some(seen))
  }
  return Option.none()
}

const cloneRoot = Option.liftThrowable(<A>(value: A): Option.Option<Schema.Json> => {
  const primitive = clonePrimitive(value)
  if (Option.isSome(primitive)) return primitive
  const unwrapped = unwrapToJson(value, "")
  if (Option.isNone(unwrapped)) return Option.none()
  const current = unwrapped.value
  const unwrappedPrimitive = clonePrimitive(current)
  if (Option.isSome(unwrappedPrimitive)) return unwrappedPrimitive
  if (Array.isArray(current)) return cloneArray(current, new Set<object>())
  if (Predicate.isObject(current)) {
    const unboxed = unboxPrimitive(current)
    if (Option.isSome(unboxed)) return unboxed
    return cloneObject(current, Option.none())
  }
  return Option.none()
})

const ESCAPE_TABLE = new Map<number, string>([
  [0x08, "\\b"],
  [0x09, "\\t"],
  [0x0a, "\\n"],
  [0x0c, "\\f"],
  [0x0d, "\\r"],
  [0x22, '\\"'],
  [0x5c, "\\\\"],
])

const needsJsonEscape = (code: number): boolean => code < 0x20 || code === 0x22 || code === 0x5c || (code >= 0xd800 && code <= 0xdfff)

const escapeCodeUnit = (code: number): string => {
  const fixed = ESCAPE_TABLE.get(code)
  if (fixed !== void 0) return fixed
  return `\\u${code.toString(16).padStart(4, "0")}`
}

const quoteJsonString = (text: string): string => {
  let first = -1
  for (let index = 0; index < text.length; index += 1) {
    if (needsJsonEscape(text.charCodeAt(index))) {
      first = index
      break
    }
  }
  if (first === -1) return `"${text}"`
  let out = `"${text.slice(0, first)}`
  let start = first
  for (let index = first; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (!needsJsonEscape(code)) continue
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1
        continue
      }
    }
    if (index > start) out += text.slice(start, index)
    out += escapeCodeUnit(code)
    start = index + 1
  }
  if (start < text.length) out += text.slice(start)
  return `${out}"`
}

const isJsonArray = (value: Schema.Json): value is ReadonlyArray<Schema.Json> => Array.isArray(value)

const formatJson = (value: Schema.Json): string => {
  if (Predicate.isString(value)) return quoteJsonString(value)
  if (Predicate.isNumber(value) || Predicate.isBoolean(value)) return String(value)
  if (Predicate.isNull(value)) return "null"
  if (isJsonArray(value)) return `[${value.map(formatJson).join(",")}]`
  const parts: Array<string> = []
  for (const key of Object.keys(value)) {
    const field = value[key]
    if (field !== void 0) parts.push(`${quoteJsonString(key)}:${formatJson(field)}`)
  }
  return `{${parts.join(",")}}`
}

/** A value as one line of JSON text; what JSON cannot hold (a bigint, a lone undefined) as its text. */
export const line = <A>(value: A): string => formatJson(plain(value))

/** A value as plain JSON, as it would cross the wire: what JSON drops dropped. */
export const plain = <A>(value: A): Schema.Json => {
  const primitive = clonePrimitive(value)
  if (Option.isSome(primitive)) return primitive.value
  const cloned = Option.flatten(cloneRoot(value))
  if (Option.isSome(cloned)) return cloned.value
  return String(value)
}

const recordRoot = Option.liftThrowable(<A>(value: A): Option.Option<JsonObject> => {
  const unwrapped = unwrapToJson(value, "")
  if (Option.isNone(unwrapped)) return Option.none()
  const current = unwrapped.value
  if (!Predicate.isObject(current)) return Option.none()
  if (Option.isSome(unboxPrimitive(current))) return Option.none()
  return cloneObject(current, Option.none())
})

/** A value as a JSON object: `plain`, and an empty object for anything that is not one. */
export const record = <A>(value: A): JsonObject => Option.getOrElse(Option.flatten(recordRoot(value)), () => ({}))

export interface RuntimeOptions {
  readonly seed: number
  /** The epoch ms the clock starts at. */
  readonly start: number
  /** Each log line a fiber writes, with the plugin copy the fiber works for (`Owner`). */
  readonly log: (line: LogLine, owner: number) => void
  /** Each timer as it fires, by the copy that set it. */
  readonly fired: (owner: number) => void
  /** Opt-in Effect span tracing in simulated runs; off by default to avoid per-call span/stack overhead. */
  readonly tracing?: boolean
}

export const makeRuntime = (options: RuntimeOptions) => {
  const counters: WorkCounters = emptyWorkCounters()
  const bump = (key: WorkCounterKey, delta = 1) => bumpWork(counters, key, delta)
  const world = generator(`world:${options.seed}`)
  const plugins = generator(options.seed)
  const scheduler = new SimScheduler(world, bump)
  let now = options.start
  const timers = new Set<Timer>()

  const nanos = () => BigInt(now) * 1_000_000n
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep: (duration) =>
      Effect.withFiber((fiber) => {
        const owner = fiber.getRef(Owner)
        return Effect.callback<void>((resume) => {
          const millis = Duration.toMillis(duration)
          if (!(millis > 0)) return resume(Effect.void)
          if (!Number.isFinite(millis)) return Effect.void
          // A clock reads whole milliseconds, as the host's does: a fractional sleep (a sunset's end) wakes at the next one.
          const timer: Timer = { at: now + Math.ceil(millis), owner, resume: () => resume(Effect.void) }
          timers.add(timer)
          return Effect.sync(() => void timers.delete(timer))
        })
      }),
  }

  const logger = Logger.make((entry) => {
    bump("wireClones")
    options.log(
      {
        level: entry.logLevel,
        message: Arr.ensure(entry.message).map(String).join(" "),
        annotations: record(entry.fiber.getRef(References.CurrentLogAnnotations)),
      },
      entry.fiber.getRef(Owner),
    )
  })

  const loggers = new Set<Logger.Logger<unknown, unknown>>([logger])
  const tracing = options.tracing === true
  const baseContext = Context.empty().pipe(
    Context.add(Clock.Clock, clock),
    Context.add(Random.Random, plugins),
    Context.add(References.MinimumLogLevel, "Debug"),
    Context.add(Logger.CurrentLoggers, loggers),
    Context.add(References.TracerEnabled, tracing),
    Context.add(References.TracerTimingEnabled, tracing),
    Context.add(References.Scheduler, scheduler),
  )
  const runFork = Effect.runForkWith(baseContext)

  /** The world's services under an effect: its prebuilt clock, seeded random, logger and tracing policy. */
  const provide = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.updateContext(effect, (current) => Context.merge(current, baseContext))

  const asyncState = { pending: 0, turnNeeded: false, pinned: false }
  const pinEventLoop = () => {
    asyncState.pinned = true
  }
  const enterAsync = () => {
    asyncState.pending += 1
    asyncState.turnNeeded = true
  }
  const exitAsync = () => {
    asyncState.pending = Math.max(0, asyncState.pending - 1)
    asyncState.turnNeeded = true
  }
  const noteAsync = () => {
    asyncState.turnNeeded = true
  }
  const trackPromise = <A, P extends PromiseLike<A>>(promise: P): P => {
    enterAsync()
    void promise.then(exitAsync, exitAsync)
    return promise
  }

  /** Runs the ready fibers until none has work left at this instant. */
  const drain = Effect.suspend(() => {
    if (scheduler.drain()) return Effect.void
    return Effect.fail(new SimError({ message: `livelock: ${DRAIN_LIMIT} tasks ran without the world settling` }))
  })

  const turn = Effect.suspend(() => {
    bump("eventLoopTurns")
    return eventLoopTurn
  })

  const needsTurn = () => {
    if (asyncState.pinned || asyncState.pending > 0) return true
    if (asyncState.turnNeeded) {
      asyncState.turnNeeded = false
      return true
    }
    return false
  }

  /**
   * Drains ready fibers synchronously, yielding to the JS event loop only while
   * a tracked in-world promise is pending or just settled (for follow-up body reads).
   */
  const settleInner: Effect.Effect<void, SimError> = drain.pipe(
    Effect.andThen(
      Effect.suspend(() => {
        if (!needsTurn()) return Effect.void
        return turn.pipe(
          Effect.andThen(
            Effect.suspend(() => {
              if (scheduler.ready.length > 0) return settleInner
              return Effect.void
            }),
          ),
        )
      }),
    ),
  )

  /**
   * Full settle at an external boundary (such as advance/stall entry, where outer
   * test code may have offered into an outer-scheduler Queue): drains, takes one
   * platform turn so outer-scheduler tasks deliver, then settles conditionally.
   */
  const settle: Effect.Effect<void, SimError> = drain.pipe(
    Effect.andThen(turn),
    Effect.andThen(
      Effect.suspend(() => {
        if (scheduler.ready.length > 0) return settleInner
        return Effect.void
      }),
    ),
  )

  /** Starts `effect` as a fiber of the world; it runs when the world settles. */
  const fork = <A, E>(effect: Effect.Effect<A, E>) => {
    bump("runtimeForks")
    return runFork(effect)
  }

  /** The exit of `effect` run to its end at this instant, the world settling around it; none while it waits. */
  const exitOf = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const fiber = fork(effect)
      yield* settleInner
      let exit = Option.fromNullishOr(fiber.pollUnsafe())
      if (Option.isNone(exit)) {
        yield* turn
        if (scheduler.ready.length > 0) yield* settleInner
        exit = Option.fromNullishOr(fiber.pollUnsafe())
      }
      if (Option.isNone(exit)) {
        fiber.interruptUnsafe()
        yield* settleInner
      }
      return exit
    })

  /** Runs `effect` to its end at this instant; it fails as the effect does, or with a SimError when it waits on time or on the outside. */
  const run = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E | SimError> =>
    exitOf(effect).pipe(
      Effect.flatMap(
        Option.match({
          onNone: (): Effect.Effect<A, E | SimError> =>
            Effect.fail(new SimError({ message: "the effect waits on time or on something outside the world: advance the clock, or it reached real I/O" })),
          onSome: (exit: Exit.Exit<A, E>): Effect.Effect<A, E | SimError> => exit,
        }),
      ),
    )

  /** The earliest instant a timer is due at, at or before `target`. */
  const nextDue = (target: number) => {
    let first = Option.none<number>()
    for (const timer of timers)
      if (timer.at <= target && Option.match(first, { onNone: () => true, onSome: (at) => timer.at < at })) first = Option.some(timer.at)
    return first
  }

  /** Fires one of the timers due at `at`, the seed choosing among them. */
  const fire = (at: number) => {
    const due = [...timers].filter((timer) => timer.at === at)
    if (due.length > 1) bump("nondetBranches")
    const picked = below(world, due.length)
    const timer = due[picked]
    if (isDigestActive()) recordScheduleDecision(`t:${at}:${due.length}:${picked}:${timer.owner}`)
    timers.delete(timer)
    // A timer a stall made late fires at the time the stall ended: the clock never goes back.
    now = Math.max(now, at)
    bump("timersFired")
    options.fired(timer.owner)
    timer.resume()
  }

  /** Moves the clock by `ms`, firing each timer due on the way in order, ties by the seed, settling after each. */
  const advance = (ms: number) =>
    Effect.gen(function* () {
      const target = now + Math.max(0, ms)
      yield* settle
      for (let at = nextDue(target); Option.isSome(at); at = nextDue(target)) {
        fire(at.value)
        yield* settleInner
      }
      now = target
      if (asyncState.pinned || asyncState.pending > 0 || asyncState.turnNeeded) yield* settleInner
    })

  /**
   * The event loop stalls for `ms`: the clock jumps on and nothing runs meanwhile; then every timer that fell due in
   * the stall fires late, in time order (ties by the seed), settling after each.
   */
  const stall = (ms: number) =>
    Effect.gen(function* () {
      yield* settle
      now += Math.max(0, ms)
      for (let at = nextDue(now); Option.isSome(at); at = nextDue(now)) {
        fire(at.value)
        yield* settleInner
      }
    })

  return {
    clock,
    /** The plugins' seeded random. */
    random: plugins,
    /** The world's own seeded random: delays, orders. */
    world,
    now: () => now,
    /** The owners of the timers set and not yet fired. */
    timers: () => [...timers].map((timer) => timer.owner),
    provide,
    fork,
    run,
    settle,
    advance,
    stall,
    /** Snapshot of deterministic work counters for this runtime. */
    counters: () => copyWorkCounters(counters),
    bump,
    enterAsync,
    exitAsync,
    noteAsync,
    trackPromise,
    pinEventLoop,
  }
}

export type Runtime = ReturnType<typeof makeRuntime>
