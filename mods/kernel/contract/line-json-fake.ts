// A worker that speaks the line-JSON protocol (line-json.ts), small enough to
// read whole: the suite's stand-in for the Luau worker until that worker can be
// dropped in by command. A cell is a JSON array of steps (the "fake" column of
// engines.ts), run in order; its tool calls are real call frames, settled by
// the host's results in any order, at most 32 unanswered. The clock and the
// random numbers come from `open` alone, so a replay of the host's frames gives
// the same frames back. It reacts to each host line fully before it reads the
// next, exits 0 on `close` or when its stdin ends. Its one argument,
// `no-ready`, makes it a mutant that never answers `open` (W1); `old` makes it
// a worker from before the protocol's additive fields (no `ended.values`, no
// `ready.snapshot`: it answers `snapshot` and `restore` as frames it does not know). It takes the
// steps after the host's Luau prelude (line-json.ts ATTACH_PRELUDE), exactly
// those words, as the Luau worker runs them: an `attach` step then fails with
// the prelude's words, and without the prelude as calling an undefined
// function does.
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Array as Arr, Cause, Deferred, Effect, Exit, Fiber, Option, Queue, Ref, Schema, Semaphore, Stdio, Stream } from "effect"
import { ATTACH_PRELUDE, ATTACH_REFUSED, decodeHost, encodeWorker, type HostFrame, NIL, type WorkerFrame } from "../line-json.ts"

const Json = Schema.Json
// The steps of data: JSON text in and out (as Luau's json global), a function the store cannot keep, a string of a size.
const DataStep = Schema.Union([
  Schema.Struct({ decode: Schema.String, as: Schema.String }),
  Schema.Struct({ encode: Schema.String, as: Schema.String }),
  Schema.Struct({ function: Schema.String }),
  Schema.Struct({ fill: Schema.String, bytes: Schema.Number }),
])
const isDataStep = Schema.is(DataStep)
const Step = Schema.Union([
  Schema.Struct({ print: Schema.String }),
  Schema.Struct({ let: Schema.String, value: Json }),
  Schema.Struct({ let: Schema.String, plus: Schema.Tuple([Schema.String, Schema.Number]) }),
  Schema.Struct({ show: Json }),
  Schema.Struct({ showMany: Schema.Array(Json) }),
  Schema.Struct({ showVar: Schema.String }),
  Schema.Struct({ showField: Schema.Tuple([Schema.String, Schema.String]) }),
  Schema.Struct({ showVars: Schema.Array(Schema.String) }),
  Schema.Struct({ throw: Schema.String }),
  Schema.Struct({ call: Schema.String, input: Json, as: Schema.String, onError: Schema.optionalKey(Schema.Literals(["message", "flag"])) }),
  Schema.Struct({ fanout: Schema.String, count: Schema.Number, as: Schema.String }),
  Schema.Struct({ gather: Schema.String, inputs: Schema.Array(Json) }),
  Schema.Struct({ now: Schema.String }),
  Schema.Struct({ random: Schema.String }),
  Schema.Struct({ attach: Schema.Array(Schema.String) }),
  DataStep,
])
type Step = typeof Step.Type
const decodeCell = Schema.decodeUnknownExit(Schema.fromJsonString(Schema.Array(Step)))
const decodeJson = Schema.decodeUnknownExit(Schema.fromJsonString(Schema.Json))
const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

/** A value as JSON text with each object's keys in byte order, as the Luau worker's json.encode writes it. */
const encodeSorted = (value: Schema.Json): string => {
  if (Array.isArray(value)) return `[${value.map(encodeSorted).join(",")}]`
  if (Schema.is(Schema.Record(Schema.String, Schema.Json))(value))
    return `{${Object.keys(value)
      .sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
      .map((key) => `${jsonText(key)}:${encodeSorted(value[key]!)}`)
      .join(",")}}`
  return jsonText(value)
}

/** Unanswered calls at most, as today's MAX_PENDING_CALLS. */
const MAX_OPEN = 32

class CellFailed extends Schema.TaggedError<CellFailed>()("CellFailed", { message: Schema.String }) {}

const main = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const [mutation = ""] = yield* stdio.args
  const out = yield* Queue.unbounded<string, Cause.Done>()
  const writer = yield* Stream.fromQueue(out).pipe(Stream.run(stdio.stdout()), Effect.forkScoped)
  const seq = yield* Ref.make(0)
  const env = yield* Ref.make(new Map<string, Schema.Json>())
  /** The globals bound to a function: no store carries one. */
  const functions = yield* Ref.make(new Set<string>())
  const old = mutation === "old"
  const given = yield* Ref.make({ clock: 0, seed: 1 })
  const results = yield* Ref.make(new Map<string, Deferred.Deferred<Schema.Json, CellFailed>>())
  const calls = yield* Ref.make(0)
  const permits = yield* Semaphore.make(MAX_OPEN)
  const running = yield* Ref.make(Option.none<{ readonly cell: string; readonly fiber: Fiber.Fiber<void> }>())

  const emit = (frame: WorkerFrame) => Queue.offer(out, `${encodeWorker(frame)}\n`)
  const next = Ref.updateAndGet(seq, (at) => at + 1)

  /** A number from the host's seed, the same for the same frames. */
  const random = Ref.modify(given, (now) => {
    const state = (now.seed * 1_103_515_245 + 12_345) % 2_147_483_648
    return [state / 2_147_483_648, { ...now, seed: state }] as const
  })

  const runCell = (cell: string, steps: ReadonlyArray<Step>, listed: ReadonlySet<string>, refusesAttach: boolean) =>
    Effect.gen(function* () {
      const bound: Array<string> = []
      const output = (text: string) => Effect.flatMap(next, (at) => emit({ type: "output", seq: at, cell, text }))
      const bind = (name: string, value: Schema.Json) =>
        Effect.gen(function* () {
          yield* Ref.update(env, (all) => new Map(all).set(name, value))
          yield* Ref.update(functions, (all) => new Set([...all].filter((each) => each !== name)))
          if (!bound.includes(name)) bound.push(name)
        })
      const read = (name: string) => Effect.map(Ref.get(env), (all) => Option.getOrElse(Option.fromNullishOr(all.get(name)), () => NIL))
      const call = (name: string, args: Schema.Json) =>
        Effect.gen(function* () {
          if (!listed.has(name)) return yield* new CellFailed({ message: `tools.${name} is not a tool here` })
          const id = String(yield* Ref.updateAndGet(calls, (count) => count + 1))
          const done = yield* Deferred.make<Schema.Json, CellFailed>()
          yield* Ref.update(results, (all) => new Map(all).set(id, done))
          yield* emit({ type: "call", seq: yield* next, cell, call: id, name, args, mode: "await" })
          const open = [...(yield* Ref.get(results)).keys()]
          yield* emit({ type: "yielded", seq: yield* next, cell, open })
          const value = yield* Deferred.await(done)
          yield* emit({ type: "settled", seq: yield* next, cell, call: id })
          return value
        }).pipe(permits.withPermits(1))
      const data = (each: typeof DataStep.Type): Effect.Effect<void, CellFailed> =>
        Effect.gen(function* () {
          if ("decode" in each) {
            const decoded = decodeJson(each.decode)
            if (decoded._tag === "Failure") return yield* new CellFailed({ message: "json.decode: not JSON text" })
            yield* bind(each.as, decoded.value)
          } else if ("encode" in each) yield* bind(each.as, encodeSorted(yield* read(each.encode)))
          else if ("function" in each) {
            yield* bind(each.function, "function")
            yield* Ref.update(functions, (all) => new Set(all).add(each.function))
          } else yield* bind(each.fill, "x".repeat(each.bytes))
        })
      const step = (each: Step): Effect.Effect<Option.Option<ReadonlyArray<Schema.Json>>, CellFailed> =>
        Effect.gen(function* () {
          if (isDataStep(each)) return yield* Effect.as(data(each), Option.none())
          if ("print" in each) yield* output(`${each.print}\n`)
          else if ("value" in each) yield* bind(each.let, each.value)
          else if ("plus" in each) yield* bind(each.let, Number(yield* read(each.plus[0])) + each.plus[1])
          else if ("show" in each) return Option.some([each.show])
          else if ("showMany" in each) return Option.some(each.showMany)
          else if ("showVar" in each) return Option.some([yield* read(each.showVar)])
          else if ("showVars" in each) return Option.some([yield* Effect.forEach(each.showVars, read)])
          else if ("showField" in each) {
            const record = yield* read(each.showField[0])
            if (Schema.is(Schema.Record(Schema.String, Json))(record)) return Option.some([Option.getOrElse(Option.fromNullishOr(record[each.showField[1]]), () => NIL)])
          } else if ("throw" in each) return yield* new CellFailed({ message: each.throw })
          else if ("call" in each) {
            const target = each
            yield* call(target.call, target.input).pipe(
              Effect.flatMap((value) => bind(target.as, value)),
              Effect.catchTag("CellFailed", (failed) => {
                if (target.onError === "message") return bind(target.as, failed.message)
                if (target.onError === "flag") return bind(target.as, true)
                return Effect.fail(failed)
              }),
            )
          } else if ("fanout" in each) {
            const values = yield* Effect.forEach(Array.from({ length: each.count }, (_, i) => i), (i) => call(each.fanout, { i }), { concurrency: each.count })
            yield* bind(each.as, values.length)
          } else if ("gather" in each) return Option.some([yield* Effect.forEach(each.inputs, (input) => call(each.gather, input), { concurrency: each.inputs.length })])
          else if ("attach" in each) {
            if (refusesAttach) return yield* new CellFailed({ message: ATTACH_REFUSED })
            return yield* new CellFailed({ message: "attempt to call a nil value" })
          } else if ("now" in each) yield* bind(each.now, (yield* Ref.get(given)).clock)
          else yield* bind(each.random, yield* random)
          return Option.none()
        })
      yield* emit({ type: "started", seq: yield* next, cell })
      const outcome = yield* Effect.exit(
        Effect.reduce(steps, () => Option.none<ReadonlyArray<Schema.Json>>(), (last, each) => Effect.map(step(each), (shown) => Option.match(shown, { onNone: () => last, onSome: Option.some }))),
      )
      const lost: Array<string> = []
      if (Exit.isSuccess(outcome)) {
        const values = Option.getOrElse(outcome.value, (): ReadonlyArray<Schema.Json> => [])
        const value = Option.getOrElse(Arr.head(values), () => NIL)
        // `old`: a worker from before `ended.values`, which sends its first value alone.
        if (old) yield* emit({ type: "ended", seq: yield* next, cell, status: "ok", value, bindings: bound, lost })
        else yield* emit({ type: "ended", seq: yield* next, cell, status: "ok", value, values, bindings: bound, lost })
      } else {
        const message = Option.match(Exit.findErrorOption(outcome), { onNone: () => "interrupted", onSome: (failed) => failed.message })
        yield* emit({ type: "ended", seq: yield* next, cell, status: "error", value: message, bindings: bound, lost })
      }
      yield* Ref.set(running, Option.none())
    })

  /** The answer to `snapshot` (every global but a function, by value) or `restore`; `old` knows neither frame. */
  const keep = (frame: Extract<HostFrame, { readonly type: "snapshot" | "restore" }>) =>
    Effect.gen(function* () {
      if (old) return yield* emit({ type: "error", seq: yield* next, cell: "", kind: "frame", message: "not a host frame" })
      if (frame.type === "restore") {
        yield* Ref.update(env, (all) => new Map([...all, ...frame.bindings.map(({ name, value }) => [name, value] as const)]))
        return yield* emit({ type: "restored", seq: yield* next, cell: "", names: frame.bindings.map(({ name }) => name) })
      }
      const live = yield* Ref.get(functions)
      const bindings: Array<{ readonly name: string; readonly value: Schema.Json }> = []
      for (const [name, value] of yield* Ref.get(env)) if (!live.has(name)) bindings.push({ name, value })
      return yield* emit({ type: "stored", seq: yield* next, cell: "", bindings, omitted: [...live].map((name) => ({ name, reason: "function" as const })) })
    })

  const onFrame = (frame: HostFrame): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      switch (frame.type) {
        case "open": {
          yield* Ref.set(given, { clock: frame.clock, seed: frame.seed })
          // `ready` answers the session's one `open`, before any other frame; a second `open` is no frame of this session.
          const first = (yield* Ref.get(seq)) === 0
          // `old` says nothing of snapshots, so its host never asks for one.
          if (first && mutation !== "no-ready" && old) yield* emit({ type: "ready", seq: yield* next, cell: "", session: frame.session })
          if (first && mutation !== "no-ready" && !old) yield* emit({ type: "ready", seq: yield* next, cell: "", session: frame.session, snapshot: true })
          if (!first) yield* emit({ type: "error", seq: yield* next, cell: "", kind: "frame", message: "the session is open already" })
          return true
        }
        case "eval": {
          const refusesAttach = frame.code.startsWith(ATTACH_PRELUDE)
          const steps = decodeCell(frame.code.slice(Number(refusesAttach) * ATTACH_PRELUDE.length))
          if (steps._tag === "Failure") {
            yield* emit({ type: "ended", seq: yield* next, cell: frame.cell, status: "error", value: "not a cell", bindings: [], lost: [] })
            return true
          }
          const fiber = yield* Effect.forkDetach(runCell(frame.cell, steps.value, new Set(frame.tools.map((tool) => tool.id)), refusesAttach))
          yield* Ref.set(running, Option.some({ cell: frame.cell, fiber }))
          return true
        }
        case "result": {
          const waiting = Option.fromNullishOr((yield* Ref.get(results)).get(frame.call))
          yield* Ref.update(results, (all) => {
            const left = new Map(all)
            left.delete(frame.call)
            return left
          })
          for (const done of Option.toArray(waiting)) {
            if (frame.ok) yield* Deferred.succeed(done, frame.value)
            else yield* Deferred.fail(done, new CellFailed({ message: frame.error }))
          }
          return true
        }
        case "cut": {
          const cell = yield* Ref.get(running)
          for (const each of Option.toArray(cell)) yield* Fiber.interrupt(each.fiber)
          const open = [...(yield* Ref.get(results)).keys()]
          yield* emit({ type: "cut", seq: yield* next, cell: frame.cell, open, maps: [] })
          return true
        }
        case "close":
          return false
        case "snapshot":
        case "restore":
          return yield* Effect.as(keep(frame), true)
      }
    })

  yield* stdio.stdin.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.mapEffect((line) =>
      Effect.gen(function* () {
        const frame = decodeHost(line)
        if (frame._tag === "Failure") {
          yield* emit({ type: "error", seq: yield* next, cell: "", kind: "frame", message: "not a host frame" })
          return true
        }
        const more = yield* onFrame(frame.value)
        // What the line set going runs before the next line is read, so the frames out follow the frames in alone.
        yield* Effect.repeat(Effect.yieldNow, { times: 64 })
        return more
      }),
    ),
    Stream.takeWhile((more) => more),
    Stream.runDrain,
  )
  yield* Queue.end(out)
  yield* Fiber.join(writer)
})

BunRuntime.runMain(Effect.scoped(main).pipe(Effect.provide(BunServices.layer)))
