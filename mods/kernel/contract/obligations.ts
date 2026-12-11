// The worker's obligations (WORKER-CONTRACT.md, "Obligations"), each a check
// run from outside the process through an adapter (adapter.ts), so the same
// check runs on today's Bun worker and on a line-JSON worker. A check fails
// with a Breach. Cell sources come from the engine table (engines.ts) alone.
import { Array as Arr, Data, Duration, Effect, type FileSystem, Option, Path, Schedule, Schema, type Scope, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { MAX_PENDING_CALLS, READY_MS } from "../limits.ts"
import { type Adapter, Answer, type Capability, type Event, type Given, is, type Missing, type Tool, type Wire, type Worker } from "./adapter.ts"
import type { Cells } from "./engines.ts"

export class Breach extends Data.TaggedError("Breach")<{ readonly message: string }> {}

export interface Context {
  readonly adapter: Adapter
  readonly argv: ReadonlyArray<string>
  readonly cells: Cells
  /** The session's working directory: a scratch one, without symlinks. */
  readonly directory: string
  readonly given: Given
  readonly differs: { readonly W20: ReadonlyArray<string>; readonly W21: ReadonlyArray<string> }
}

type Services = Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path

export interface Obligation {
  readonly id: string
  readonly title: string
  /** What a protocol must have for the check to apply; one that lacks it records the lack instead. */
  readonly needs: ReadonlyArray<Capability>
  readonly check: (context: Context) => Effect.Effect<void, Breach | Missing, Services>
}

/** How long a frame already on its way may take (its start is bounded apart, by its ready frame). */
const SOON_MS = 2_000

export const ensure = (holds: boolean, message: string) => Effect.when(Effect.fail(new Breach({ message })), Effect.succeed(!holds)).pipe(Effect.asVoid)

const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
/** Whether two JSON values are the same, as text. */
const same = (left: Schema.Json, right: Schema.Json) => jsonText(left) === jsonText(right)
const decodeN = Schema.decodeUnknownOption(Schema.Struct({ n: Schema.Number }))

const tools = (...ids: ReadonlyArray<string>): ReadonlyArray<Tool> => ids.map((id) => ({ id, description: `The ${id} tool.` }))
const echo = (input: Schema.Json) => Answer.Value({ value: input })

/** A started worker that said it is ready (where its protocol says so), in the caller's scope. */
export const started = (context: Context) =>
  Effect.gen(function* () {
    const worker = yield* context.adapter.start(context.argv, context.directory, context.given)
    if (context.adapter.capabilities.has("ready")) yield* worker.take(is("Ready"), READY_MS)
    return worker
  })

const ids = { next: 0 }
const nextCell = () => `c${++ids.next}`

/** One cell from its start to its end, each call answered by `answer` (none: the call stays in flight). */
export const runCell = (worker: Worker, source: string, listed: ReadonlyArray<Tool> = [], answer: (input: Schema.Json) => Option.Option<Answer> = () => Option.some(Answer.Failure({ message: "no tools here" }))) =>
  Effect.gen(function* () {
    const cell = nextCell()
    yield* worker.evaluate(cell, source, listed)
    const calls: Array<Extract<Event, { readonly _tag: "Call" }>> = []
    for (;;) {
      const event = yield* worker.take((each): each is Extract<Event, { readonly _tag: "Call" | "Ended" }> => is("Call")(each) || is("Ended", (ended) => ended.cell === cell)(each), READY_MS)
      if (event._tag === "Ended") return { cell, ended: event, calls }
      calls.push(event)
      for (const reply of Option.toArray(answer(event.input))) yield* worker.reply(event.call, reply)
    }
  })

const scoped = <A, E, R>(body: Effect.Effect<A, E, R>) => Effect.scoped(body)

/** What the liveness table's tools answer: a shell tool's handle data, running at first and exited once acted on. */
const SHELL_RUNNING = { id: "sh_1", state: "running", runtimeMs: 5, output: "out\n", next: 4, truncated: false }
const SHELL_EXITED = { id: "sh_1", state: "exited", runtimeMs: 5, output: "more\n", next: 9, truncated: false, exitCode: 0 }
const Acted = Schema.Struct({ action: Schema.String })
const shellAnswer = (input: Schema.Json): Option.Option<Answer> =>
  Option.some(Answer.Value({ value: Option.match(Schema.decodeUnknownOption(Acted)(input), { onNone: () => SHELL_RUNNING, onSome: () => SHELL_EXITED }) }))

const ENDED = { true: "ok", false: "failed" } as const

/** A use's outcome as W13 compares it: how the cell ended, or that it gave no end. */
const outcomeOf = (worker: Worker, source: string, listed: ReadonlyArray<Tool>) =>
  runCell(worker, source, listed, shellAnswer).pipe(
    Effect.map(({ ended }) => `${ENDED[`${ended.ok}`]}: ${ended.display}`),
    Effect.catchTag("Missing", () => Effect.succeed("no end")),
  )

/**
 * W13's liveness: each binding of the table is made in one worker, which is snapshotted and then uses each; a fresh
 * worker restores the snapshot and uses each again. A binding the snapshot leaves out must be named; one it carries
 * must use as it did before (a use that throws or hangs only after the restore is a dead binding), unless named; and
 * one it carries and names must indeed be dead, so a store that carries everything alive names nothing.
 */
const liveness = (context: Context, table: Option.Option.Value<Cells["liveness"]>) =>
  Effect.gen(function* () {
    const listed = tools(...table.tools)
    const { snapshot, before } = yield* scoped(
      Effect.gen(function* () {
        const worker = yield* started(context)
        for (const bind of table.binds) {
          const made = yield* runCell(worker, bind.make, listed, shellAnswer)
          yield* ensure(made.ended.ok, `${bind.name} was not made: ${made.ended.display}`)
        }
        yield* worker.snapshot
        const snapshot = yield* worker.take(is("Stored"), READY_MS)
        const before = new Map<string, string>()
        for (const bind of table.binds) before.set(bind.name, yield* outcomeOf(worker, bind.use, listed))
        return { snapshot, before }
      }),
    )
    yield* onWorker((_, worker) =>
      Effect.gen(function* () {
        yield* worker.restore(snapshot.bindings)
        yield* worker.take(is("Restored"), READY_MS)
        for (const bind of table.binds) {
          const named = snapshot.omitted.includes(bind.name)
          const carried = snapshot.bindings.some((each) => each.name === bind.name)
          yield* ensure(carried || named, `${bind.name} is neither carried nor named`)
          if (!carried) continue
          const was = before.get(bind.name)!
          const after = yield* outcomeOf(worker, bind.use, listed)
          if (named) yield* ensure(after !== was, `${bind.name} is named but comes back alive: ${after}`)
          else yield* ensure(after === was, `${bind.name} is carried but dead and not named: before ${was}; after ${after}`)
        }
      }),
    )(context)
  })

/** The obligations a transcript of a single worker exercises, replayed by W20. */
const single = {
  W3: (context: Context, worker: Worker) =>
    Effect.gen(function* () {
      const { ended, cell } = yield* runCell(worker, context.cells.printAndValue.source)
      yield* ensure(ended.ok, "the cell succeeded")
      yield* ensure(ended.display === context.cells.printAndValue.display, `display ${ended.display}`)
      yield* Effect.sleep(Duration.millis(100))
      const all = yield* worker.events
      yield* ensure(all.filter(is("Ended", (each) => each.cell === cell)).length === 1, "exactly one end for the cell")
    }),
  W5: (context: Context, worker: Worker) =>
    Effect.gen(function* () {
      const cell = context.cells.throwAfterBind
      const { ended } = yield* runCell(worker, cell.source)
      yield* ensure(!ended.ok, "the failed cell is not ok")
      yield* ensure(ended.display.includes(cell.message), `the error is in the display: ${ended.display}`)
      const next = yield* runCell(worker, context.cells.readThrown.source)
      yield* ensure(next.ended.ok && next.ended.display === context.cells.readThrown.display, `the binding made before the throw: ${next.ended.display}`)
    }),
  W6: (context: Context, worker: Worker) =>
    Effect.gen(function* () {
      const { ended } = yield* runCell(worker, context.cells.bind.source)
      yield* ensure(ended.bindings.includes(context.cells.bind.name), `bindings ${ended.bindings.join(",")}`)
      const next = yield* runCell(worker, context.cells.readBind.source)
      yield* ensure(next.ended.display === context.cells.readBind.display, `next cell ${next.ended.display}`)
    }),
  W7: (context: Context, worker: Worker) =>
    Effect.gen(function* () {
      const cell = context.cells.callTool
      const { ended, calls } = yield* runCell(worker, cell.source, tools(cell.tool), (input) => Option.some(echo(input)))
      yield* ensure(calls.length === 1, `one call, got ${calls.length}`)
      yield* ensure(Arr.every(calls, (call) => call.name === cell.tool && same(call.input, cell.input)), "the call names the tool and its input")
      yield* ensure(ended.ok && ended.display === cell.display, `the reply resumed the cell: ${ended.display}`)
    }),
  W9: (context: Context, worker: Worker) =>
    Effect.gen(function* () {
      const cell = context.cells.parallel
      const count = MAX_PENDING_CALLS + 8
      const id = nextCell()
      yield* worker.evaluate(id, cell.source(count), tools(cell.tool))
      const first = yield* Effect.forEach(Arr.range(1, MAX_PENDING_CALLS), () => worker.take(is("Call"), SOON_MS))
      yield* Effect.sleep(Duration.millis(300))
      const before = (yield* worker.events).filter(is("Call")).length
      yield* ensure(before === MAX_PENDING_CALLS, `${before} calls unanswered at once, the limit is ${MAX_PENDING_CALLS}`)
      yield* ensure(new Set(first.map((call) => call.call)).size === first.length, "each call has its own id")
      yield* Effect.forEach(first, (call) => worker.reply(call.call, echo(call.input)))
      yield* Effect.forEach(Arr.range(MAX_PENDING_CALLS + 1, count), () => Effect.flatMap(worker.take(is("Call"), SOON_MS), (call) => worker.reply(call.call, echo(call.input))))
      const ended = yield* worker.take(is("Ended", (each) => each.cell === id), READY_MS)
      yield* ensure(ended.display === String(count), `the cell saw ${ended.display} results`)
    }),
  W19: (context: Context, worker: Worker) =>
    Effect.gen(function* () {
      const cell = context.cells.parallel
      const id = nextCell()
      yield* worker.evaluate(id, cell.source(3), tools(cell.tool))
      const calls = yield* Effect.forEach(Arr.range(1, 3), () => worker.take(is("Call"), SOON_MS))
      // Answered last to first: each settles its own call.
      yield* Effect.forEach(Arr.reverse(calls), (call) => worker.reply(call.call, echo(call.input)))
      const ended = yield* worker.take(is("Ended", (each) => each.cell === id), READY_MS)
      yield* ensure(ended.ok && ended.display === "3", `the cell saw ${ended.display} results`)
      const settled = (yield* worker.events).filter(is("Settled"))
      yield* ensure(settled.length === 0 || new Set(settled.map((each) => each.call)).size === calls.length, "each call settled once")
    }),
} as const

const onWorker = (body: (context: Context, worker: Worker) => Effect.Effect<void, Breach | Missing>) => (context: Context) =>
  scoped(Effect.flatMap(started(context), (worker) => body(context, worker)))

/** Whether `pid` names a running process. */
const alive = (pid: number) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const code = yield* spawner.exitCode(ChildProcess.make("ps", ["-p", String(pid)], { stdout: "ignore", forceKillAfter: "1 second" }))
    return code === 0
  }).pipe(Effect.orDie)

/** The worker lines of a transcript, and its stdout as one text. */
const saidOf = (wire: ReadonlyArray<Wire>) => ({
  lines: wire.flatMap((each) => Arr.filter([each.text], () => each.way === "worker")),
  stdout: wire.flatMap((each) => Arr.filter([each.text], () => each.way === "stdout")).join(""),
})

/** Each host line of a transcript, with how many worker lines came before it. */
const sendsOf = (wire: ReadonlyArray<Wire>) => {
  const sends: Array<{ readonly after: number; readonly line: string }> = []
  let read = 0
  for (const each of wire) {
    if (each.way === "worker") read += 1
    if (each.way === "host") sends.push({ after: read, line: each.text })
  }
  return sends
}

/** Feeds a recorded transcript's host lines to a fresh worker, each once the worker lines before it in the recording are in; the paths that differ. */
export const replayDifferences = (context: Context, recorded: ReadonlyArray<Wire>, label: string) =>
  scoped(
    Effect.gen(function* () {
      const worker = yield* started(context)
      const sentAtStart = (yield* worker.wire).filter((each) => each.way === "host").length
      const expected = saidOf(recorded)
      const plan = sendsOf(recorded)
      const workerLines = Effect.map(worker.wire, (wire) => wire.filter((each) => each.way === "worker").length)
      const until = (count: number) =>
        workerLines.pipe(
          Effect.repeat({ until: (have) => have >= count, schedule: Schedule.spaced(Duration.millis(5)), times: READY_MS / 5 }),
        )
      yield* Effect.forEach(plan.slice(sentAtStart), (send) => Effect.andThen(until(send.after), worker.sendLine(send.line)))
      yield* until(expected.lines.length)
      // The stdout may trail the frames on its own pipe.
      yield* Effect.map(worker.wire, saidOf).pipe(
        Effect.repeat({ until: (said) => said.stdout.length >= expected.stdout.length, schedule: Schedule.spaced(Duration.millis(5)), times: SOON_MS / 5 }),
      )
      const said = saidOf(yield* worker.wire)
      const lines = Arr.range(0, Math.max(expected.lines.length, said.lines.length) - 1)
        .filter((index) => expected.lines[index] !== said.lines[index])
        .map((index) => `${label}.worker[${index}]`)
      return [...lines, ...Arr.match([expected.stdout === said.stdout], { onEmpty: () => [], onNonEmpty: ([same]) => Arr.filter([`${label}.stdout`], () => !same) })]
    }),
  )

const recordOf = (context: Context, body: (context: Context, worker: Worker) => Effect.Effect<void, Breach | Missing>) =>
  scoped(
    Effect.gen(function* () {
      const worker = yield* started(context)
      yield* body(context, worker)
      return yield* worker.wire
    }),
  )

/** The JSON fields at which two values differ, by path. */
const fieldsDiffering = (left: Schema.Json, right: Schema.Json): ReadonlyArray<string> => Arr.filter(["display"], () => !same(left, right))

export const OBLIGATIONS: ReadonlyArray<Obligation> = [
  {
    id: "W1",
    title: "says ready first: its first frame is ready, within READY_MS of the start",
    needs: ["ready"],
    check: (context) =>
      scoped(
        Effect.gen(function* () {
          const worker = yield* context.adapter.start(context.argv, context.directory, context.given)
          yield* worker.take(is("Ready"), READY_MS)
          const first = Arr.head((yield* worker.events).filter((event) => event._tag !== "Output"))
          yield* ensure(Option.exists(first, is("Ready")), "ready is the first frame")
        }),
      ),
  },
  {
    id: "W2",
    title: "every line it writes is one frame of its protocol (line-json: with seq from 1, no gaps)",
    needs: [],
    check: onWorker((context, worker) =>
      Effect.gen(function* () {
        yield* runCell(worker, context.cells.printAndValue.source)
        yield* runCell(worker, context.cells.callTool.source, tools(context.cells.callTool.tool), (input) => Option.some(echo(input)))
        const bad = (yield* worker.events).filter(is("Bad"))
        yield* ensure(bad.length === 0, bad.map((each) => each.reason).join("; "))
      }),
    ),
  },
  { id: "W3", title: "answers a cell with exactly one end of its id: its output, then its last value", needs: [], check: onWorker(single.W3) },
  {
    id: "W4",
    title: "the cell's output is complete before its end (bun-frames: the marker with its token, before the result frame), in write order",
    needs: [],
    check: onWorker((context, worker) =>
      Effect.gen(function* () {
        const cell = context.cells.rawOutput
        const { ended, cell: id } = yield* runCell(worker, cell.source)
        yield* worker.take(is("OutputEnded", (each) => each.cell === id), SOON_MS)
        const all = yield* worker.events
        const closed = all.findIndex(is("OutputEnded", (each) => each.cell === id))
        const written = all.findIndex(is("Output", (each) => each.text.includes(cell.text)))
        yield* ensure(written !== -1 && written < closed, "the cell's output comes before its end of output")
        yield* ensure(ended.display.includes(cell.text) === cell.inDisplay, `the display ${ended.display}`)
      }),
    ),
  },
  { id: "W5", title: "a cell that fails ends not ok with the error in its display, and keeps what it bound before", needs: [], check: onWorker(single.W5) },
  { id: "W6", title: "names the bindings a cell added, and keeps them for the next cell", needs: [], check: onWorker(single.W6) },
  { id: "W7", title: "asks the host for a listed tool with one call frame, and resumes the cell with the reply's value", needs: [], check: onWorker(single.W7) },
  {
    id: "W8",
    title: "a failed reply fails the call in the cell with the host's message, and the cell can catch it",
    needs: [],
    check: onWorker((context, worker) =>
      Effect.gen(function* () {
        const cell = context.cells.callFails
        const { ended } = yield* runCell(worker, cell.source, tools(cell.tool), () => Option.some(Answer.Failure({ message: "nope" })))
        yield* ensure(ended.ok && ended.display.includes("nope"), `display ${ended.display}`)
      }),
    ),
  },
  { id: "W9", title: "sends the calls a cell started together before any is answered, each with its own id, at most MAX_PENDING_CALLS unanswered", needs: [], check: onWorker(single.W9) },
  {
    id: "W10",
    title: "a tool the listing lacks fails in the cell and never reaches the host",
    needs: [],
    check: onWorker((context, worker) =>
      Effect.gen(function* () {
        const { ended, calls } = yield* runCell(worker, context.cells.unknownTool.source, tools("echo"), (input) => Option.some(echo(input)))
        yield* ensure(calls.length === 0, "no call frame")
        yield* ensure(ended.display === context.cells.unknownTool.display, `display ${ended.display}`)
      }),
    ),
  },
  {
    id: "W11",
    title: "calls left pending in the cell's last value are settled before the display",
    needs: [],
    check: onWorker((context, worker) =>
      Effect.gen(function* () {
        const cell = context.cells.settledValue
        const times = (input: Schema.Json) => Answer.Value({ value: { n: Option.getOrElse(Option.map(decodeN(input), ({ n }) => n), () => 0) * 100 } })
        const { ended } = yield* runCell(worker, cell.source, tools(cell.tool), (input) => Option.some(times(input)))
        yield* ensure(ended.display.includes("100") && ended.display.includes("200"), `display ${ended.display}`)
      }),
    ),
  },
  {
    id: "W12",
    title: "names attached files: absolute against the working directory, each once, in order",
    needs: ["attach"],
    check: (context) =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        for (const cell of Option.toArray(context.cells.attach))
          yield* onWorker((_, worker) =>
            Effect.gen(function* () {
              const { ended } = yield* runCell(worker, cell.source)
              const expected = cell.files.map((file) => path.join(context.directory, file))
              yield* ensure(same(ended.attached, expected), `attached ${ended.attached.join(",")}`)
            }),
          )(context)
      }),
  },
  {
    id: "W13",
    title: "a snapshot names every binding a restore cannot give back alive: each it leaves out, and each it carries that would fail on use",
    needs: ["snapshot"],
    check: (context) =>
      Effect.gen(function* () {
        for (const cell of Option.toArray(context.cells.stored))
          yield* onWorker((_, worker) =>
            Effect.gen(function* () {
              const bound = yield* runCell(worker, cell.source)
              yield* ensure(bound.ended.ok, `the cell failed: ${bound.ended.display}`)
              yield* worker.snapshot
              const stored = yield* worker.take(is("Stored"), READY_MS)
              yield* ensure(stored.bindings.some((each) => each.name === cell.kept), "the data binding is stored")
              const named = stored.omitted.includes(cell.live)
              // Without a liveness table nothing can show a stored live binding alive, so it must be left out and named.
              if (Option.isNone(context.cells.liveness)) yield* ensure(named && !stored.bindings.some((each) => each.name === cell.live), "the live binding is omitted, not stored")
              else yield* ensure(named || stored.bindings.some((each) => each.name === cell.live), "the live binding is stored or named")
            }),
          )(context)
        for (const table of Option.toArray(context.cells.liveness)) yield* liveness(context, table)
      }),
  },
  {
    id: "W14",
    title: "a fresh worker restores another's snapshot: it names the bindings, and the next cell reads their values",
    needs: ["snapshot"],
    check: (context) =>
      Effect.forEach(Option.toArray(context.cells.stored), (cell) =>
        Effect.gen(function* () {
          const stored = yield* scoped(
            Effect.gen(function* () {
              const worker = yield* started(context)
              yield* runCell(worker, cell.source)
              yield* worker.snapshot
              return (yield* worker.take(is("Stored"), READY_MS)).bindings
            }),
          )
          yield* onWorker((_, worker) =>
            Effect.gen(function* () {
              yield* worker.restore(stored)
              const restored = yield* worker.take(is("Restored"), READY_MS)
              yield* ensure(restored.names.includes(cell.kept), `restored ${restored.names.join(",")}`)
              const { ended } = yield* runCell(worker, cell.readKept)
              yield* ensure(ended.display === cell.display, `display ${ended.display}`)
            }),
          )(context)
        }),
      ),
  },
  {
    id: "W15",
    title: "a reply that the call still runs as a handle fails the awaiting cell with that handle, and the cell goes on",
    needs: ["held"],
    check: (context) =>
      Effect.forEach(Option.toArray(context.cells.held), (cell) =>
        onWorker((_, worker) =>
          Effect.gen(function* () {
            const { ended } = yield* runCell(worker, cell.source, tools(cell.tool, "handles.get"), () => Option.some(Answer.Running({ value: { state: "open" }, handle: "h_held" })))
            yield* ensure(ended.ok && ended.display === "h_held", `display ${ended.display}`)
          }),
        )(context),
      ),
  },
  {
    id: "W16",
    title: "answers a cut with the cell as it stood and makes no call after it (bun-frames: cutting first, then the cut, and the marker)",
    needs: [],
    check: onWorker((context, worker) =>
      Effect.gen(function* () {
        const cell = context.cells.awaitForever
        const id = nextCell()
        yield* worker.evaluate(id, cell.source, tools(cell.tool))
        const call = yield* worker.take(is("Call"), READY_MS)
        yield* worker.cut(id, [call.call])
        const handshake = context.adapter.capabilities.has("cutHandshake")
        if (handshake) yield* worker.take(is("Cutting", (each) => each.cell === id), SOON_MS)
        yield* worker.take(is("CutAnswer", (each) => each.cell === id), SOON_MS)
        const all = yield* worker.events
        const heard = all.findIndex((event) => is("Cutting")(event) || is("CutAnswer")(event))
        yield* ensure(!handshake || Option.exists(Arr.get(all, heard), is("Cutting")), "cutting comes before the cut's answer")
        yield* ensure(all.slice(heard).filter(is("Call")).length === 0, "no call after the cut")
        if (context.adapter.capabilities.has("marker")) yield* worker.take(is("OutputEnded", (each) => each.cell === id), SOON_MS)
      }),
    ),
  },
  {
    id: "W17",
    title: "exits 0 once the host lets it go (bun-frames: closes the request pipe; line-json: close)",
    needs: [],
    check: onWorker((_, worker) =>
      Effect.gen(function* () {
        yield* worker.close
        const exit = yield* worker.take(is("Exited"), 5_000)
        yield* ensure(exit.code === 0, `exit code ${exit.code}`)
      }),
    ),
  },
  {
    id: "W18",
    title: "dies with its host, even while a cell runs",
    needs: [],
    check: (context) =>
      scoped(
        Effect.gen(function* () {
          const path = yield* Path.Path
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const fixture = yield* Effect.orDie(path.fromFileUrl(new URL("./orphan.fixture.ts", import.meta.url)))
          const host = yield* Effect.orDie(spawner.spawn(
            ChildProcess.make("bun", [fixture, context.adapter.protocol, jsonText(context.argv), context.cells.orphan.source, ...context.cells.orphan.tools], {
              cwd: context.directory,
              detached: false,
              stdout: "pipe",
              stderr: "ignore",
              killSignal: "SIGKILL",
              forceKillAfter: "1 second",
            }),
          ))
          const said = yield* host.stdout.pipe(Stream.decodeText, Stream.splitLines, Stream.take(1), Stream.runCollect, Effect.orDie)
          const pid = Number(Arr.join(said, ""))
          yield* ensure(Number.isInteger(pid) && pid > 0, "the fixture host named its worker")
          yield* Effect.orDie(host.kill({ killSignal: "SIGKILL" }))
          const gone = yield* alive(pid).pipe(Effect.repeat({ while: (running) => running, schedule: Schedule.spaced(Duration.millis(50)), times: 100 }))
          yield* ensure(!gone, "the orphaned worker is gone")
        }),
      ),
  },
  { id: "W19", title: "(a) a call leaves as a call frame and returns as a result; results settle in any order, each its own call", needs: [], check: onWorker(single.W19) },
  {
    id: "W20",
    title: "(b) a fresh worker fed the same host frames in the same order writes the same frames, byte for byte (over the transcripts of W3, W5, W6, W7, W9, W19)",
    needs: [],
    check: (context) =>
      Effect.gen(function* () {
        const found = yield* Effect.forEach(Object.entries(single), ([label, body]) =>
          Effect.flatMap(recordOf(context, body), (recorded) => replayDifferences(context, recorded, label)),
        )
        const differences = found.flat()
        yield* ensure(same(differences, context.differs.W20), `differs at [${differences.join(", ")}], recorded [${context.differs.W20.join(", ")}]`)
      }),
  },
  {
    id: "W21",
    title: "(c) nothing a cell observes comes from outside the frames: the same host frames give the same clock and random numbers",
    needs: [],
    check: (context) =>
      Effect.gen(function* () {
        const once = onWorkerValue(context, (worker) => Effect.map(runCell(worker, context.cells.clockAndRandom.source), ({ ended }) => ended.display))
        const first = yield* once
        yield* Effect.sleep(Duration.millis(20))
        const second = yield* once
        const differences = fieldsDiffering(first, second)
        yield* ensure(same(differences, context.differs.W21), `differs at [${differences.join(", ")}], recorded [${context.differs.W21.join(", ")}]`)
      }),
  },
  {
    id: "W22",
    title: "a cell decodes JSON text into a value and encodes a value as JSON text, keys in byte order",
    needs: [],
    check: onWorker((context, worker) =>
      Effect.gen(function* () {
        const { ended } = yield* runCell(worker, context.cells.json.source)
        yield* ensure(ended.ok && ended.display === context.cells.json.display, `display ${ended.display}`)
      }),
    ),
  },
  {
    id: "W23",
    title: "a cell that returns several values shows each, in order (line-json: ended.values)",
    needs: [],
    check: (context) =>
      Effect.forEach(Option.toArray(context.cells.multiValue), (cell) =>
        onWorker((_, worker) =>
          Effect.gen(function* () {
            const { ended } = yield* runCell(worker, cell.source)
            yield* ensure(ended.ok && ended.display === cell.display, `display ${jsonText(ended.display)}`)
          }),
        )(context),
      ),
  },
  {
    id: "W24",
    title: "a missing value and an empty string show differently (line-json: nil as nil, an empty string as \"\")",
    needs: [],
    check: (context) =>
      Effect.forEach(Option.toArray(context.cells.nilAndEmpty), (cells) =>
        onWorker((_, worker) =>
          Effect.gen(function* () {
            const nil = (yield* runCell(worker, cells.nil.source)).ended
            const empty = (yield* runCell(worker, cells.empty.source)).ended
            yield* ensure(nil.ok && nil.display === cells.nil.display, `the missing value shows ${jsonText(nil.display)}`)
            yield* ensure(empty.ok && empty.display === cells.empty.display, `the empty string shows ${jsonText(empty.display)}`)
            yield* ensure(nil.display !== empty.display, "the two show alike")
          }),
        )(context),
      ),
  },
]

const onWorkerValue = <A>(context: Context, body: (worker: Worker) => Effect.Effect<A, Breach | Missing>) => scoped(Effect.flatMap(started(context), body))
