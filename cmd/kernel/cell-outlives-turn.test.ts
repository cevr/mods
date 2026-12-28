// @reads all
// @reads-reason computed read at mods/kernel/worker/workers.ts: the process workers ./server.ts imports run the psychoscript worker
// The law of a cell that outlives its turn (mods/kernel/CELL-OUTLIVES-TURN.md; its model: mods/kernel/CellOutlivesTurn.tla),
// through the kernel tool: the plugin's composition root on a real worker of each engine, the wakes' registry stood in.
// Every order is the test's: a slow call answers when the test releases it, and each bound of the kernel ends when the
// test spends it (held-clock.fixture.ts). cell-laws.ts says which laws are owed and what each fails with.
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe } from "bun:test"
import { Array as Arr, Clock, Deferred, Effect, Exit, Fiber, Formatter, Option, Schema, Scope } from "effect"
import type { Json } from "@dotfiles/opencode-kernel/frame"
import { type Extra, keptScratch, type Listed, type Registry, standInRegistry, start, type World } from "./host.fixture.ts"
import { type HeldClock, heldClock, outlasting, stayedAway, until } from "./held-clock.fixture.ts"
import { lawOn, must } from "./cell-laws.ts"

/** The waiting bound of these kernels: a call held longer outlasts it. */
const WAIT_MS = 200
/** A cell's compute limit, and a spin of its code: one is within it, two are past it. */
const COMPUTE_MS = 1_500
const SPIN_MS = 1_000
/** The grace of a worker asked to stop (waiting.ts `GRACE_MS`), and a session's idle time. */
const GRACE_MS = 1_000
const IDLE_MS = 5_000
/** The engines the laws hold on: the hosts' (mods/kernel/engine.ts `DEFAULT_ENGINE`) first. */
const ENGINES = ["bun", "psychoscript"] as const
type Engine = (typeof ENGINES)[number]
/** A kernel of `engine` with that bound. */
const optionsOf = (engine: Engine) => ({ engine, waitMs: WAIT_MS })

interface Opened { readonly id: string; readonly sessionID: string; readonly tool?: string }
interface Settled { readonly id: string; readonly outcome: string; readonly value?: Json }

/** The stand-in registry, with each open and each settle it was told. */
const recorded = Effect.map(standInRegistry, (inner) => {
  const opens: Array<Opened> = []
  const settles: Array<Settled> = []
  const own: { readonly open: (ask: Opened) => Effect.Effect<unknown>; readonly settle: (ask: Settled) => Effect.Effect<unknown> } = Object.assign({}, inner.client)
  const registry: Registry = {
    readings: inner.readings,
    client: Object.assign({}, inner.client, {
      open: (ask: Opened) => Effect.andThen(Effect.sync(() => void opens.push(ask)), own.open(ask)),
      settle: (ask: Settled) => Effect.andThen(Effect.sync(() => void settles.push(ask)), own.settle(ask)),
    }),
  }
  return { registry, opens, settles }
})

/** The host's tools, each call logged as `<tool> <name>`: `slow` and `queue` answer once released, `mark` at once. */
const hostTools = () => {
  const log: Array<string> = []
  const gates = new Map<string, Deferred.Deferred<void>>()
  const gate = (name: string) =>
    Option.getOrElse(Option.fromUndefinedOr(gates.get(name)), () => {
      const made = Deferred.makeUnsafe<void>()
      gates.set(name, made)
      return made
    })
  const named = (id: string, held: boolean): Listed => ({
    id,
    description: id,
    input: Schema.Struct({ name: Schema.String }),
    execute: (input: { readonly name: string }) =>
      Effect.sync(() => void log.push(`${id} ${input.name}`)).pipe(
        Effect.andThen(Effect.when(Deferred.await(gate(input.name)), Effect.succeed(held))),
        Effect.as({ content: `${input.name} answered` }),
      ),
  })
  return {
    log,
    tools: [named("slow", true), named("queue", true), named("mark", false)],
    release: (name: string) => Deferred.succeed(gate(name), void 0),
  }
}

/** Watches 400 ms for what must not come: whether it stayed away. */
const never = (came: () => boolean) => stayedAway(came, 400)

/** What the session reads of a cell: its answer, or its failure's message. */
const read = <E extends { readonly message: string }, R>(cell: Effect.Effect<string, E, R>) => Effect.catch(cell, (error) => Effect.succeed(error.message))

/** One kernel with its tools and registry. */
const kernelOf = (options: Parameters<typeof start>[0], world: World = {}) =>
  Effect.gen(function* () {
    const host = hostTools()
    const told = yield* recorded
    const held = yield* heldClock
    const { call, tool, work } = yield* start(options, { ...world, registry: told.registry, tools: host.tools }).pipe(Effect.provideService(Clock.Clock, held.clock))
    const asked = (code: string, extra: Extra = {}) => read(call(code, extra)).pipe(Effect.provideService(Clock.Clock, held.clock))
    const runsOn = runsOnOf(held, host.log, asked)
    // A cell with `LEFT` or `CRASH`: psychoscript's answers at once, its work left running; Bun's outlasts its wait.
    return { ...host, ...told, tool, held, work, call: asked, runsOn, leave: { bun: runsOn, psychoscript: asked } }
  })

/** Runs a cell that comes to stand in a held call, and spends its wait there: its answer so far, the cell running on. */
const runsOnOf = (held: HeldClock, log: ReadonlyArray<string>, call: (code: string) => Effect.Effect<string>) => (code: string) =>
  Effect.suspend(() => {
    const calls = () => log.filter((each) => !each.startsWith("mark ")).length
    const before = calls()
    return outlasting(held, WAIT_MS, () => calls() > before, call(code))
  })

/** The running cell an answer names, by its handle. */
const cellOf = (answer: string) => Arr.head([...answer.matchAll(/cont_\w+/g)].map(([id]) => id))
/** What the first settle carries, as text: empty when there is none. */
const saidOf = (settles: ReadonlyArray<Settled>) =>
  Option.match(Option.flatMap(Arr.head(settles), (first) => Option.fromUndefinedOr(first.value)), { onNone: () => "", onSome: (value) => Formatter.formatJson(value) })
const isCell = (each: { readonly id: string }) => each.id.startsWith("cont_")

/** A cell past its bound in `world`: its answer, then one wake of ses_1 with the rest. */
const wakesOnce = (engine: Engine, world: World) => () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { runsOn, release, opens, settles } = yield* kernelOf(optionsOf(engine), world)
      const answer = yield* runsOn("console.log('early')\nconst got = await tools.slow({ name: 'a' })\nconsole.log('late ' + got)\n'the last value'")
      const cell = cellOf(answer)
      yield* must(Option.isSome(cell), `the answer names no running cell: ${answer}`)
      yield* must(answer.includes("early") && !answer.includes("did not run"), `the answer is not the cell so far: ${answer}`)
      yield* must(settles.length === 0, "the cell was told before it ended")
      yield* release("a")
      yield* until(() => settles.length > 0)
      yield* never(() => settles.length > 1)
      yield* must(settles.length === 1 && Option.contains(cell, settles[0]?.id ?? ""), `not one wake for the cell: ${Formatter.formatJson(settles)}`)
      const rest = saidOf(settles)
      yield* must(rest.includes("late a answered") && rest.includes("the last value") && !rest.includes("early"), `the wake is not the rest of the cell: ${rest}`)
      yield* must(opens.length === 1 && opens[0]?.sessionID === "ses_1", `not one row of the session that ran it: ${Formatter.formatJson(opens)}`)
    }),
  )

const LINES = "await tools.slow({ name: 'a' })\nawait tools.mark({ name: 'one' })\nawait tools.slow({ name: 'b' })\nawait tools.mark({ name: 'two' })"
/** A cell each engine leaves waiting on `a`, then `b`: psychoscript's as unawaited work, which it runs on today; Bun has only the awaited form. */
const LEFT = { bun: LINES, psychoscript: `(async () => { ${LINES.replaceAll("\n", "; ")} })(); 'left'` }
/** A cell that ends its worker once `a` answers, no other cell open. */
const CRASH = { bun: "await tools.slow({ name: 'a' })\nprocess.exit(3)", psychoscript: "(async () => { await tools.slow({ name: 'a' }); process.exit(3) })(); 'left'" }

describe.each(ENGINES)("a cell that outlives its turn (%s)", (engine) => {
  const law = lawOn(engine)
  const OPTIONS = optionsOf(engine)

  law("CodeAfterRuns", "the code after a call that outlasts the bound runs, and the next cell sees what it did", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { call, runsOn, release, log } = yield* kernelOf(OPTIONS)
        yield* runsOn("const got = await tools.slow({ name: 'a' })\nafter = 'saw ' + got\nawait tools.mark({ name: 'done' })")
        yield* release("a")
        yield* until(() => log.includes("mark done"))
        const seen = yield* call("after")
        yield* must(seen.includes("saw a answered"), `the next cell does not see it: ${seen}`)
      }),
    ),
  )

  law("WakesOnceWithTheRest", "the answer has the cell so far and names it; its one wake has the output since and the last value", wakesOnce(engine, {}))
  law("SubagentIsWokenItself", "a subagent's cell wakes the subagent's own session, never its orchestrator's", wakesOnce(engine, { parentID: "ses_parent" }))

  law("QuickCallIsNoHandle", "a queue call a slow host answers past the bound opens no handle of its own", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { runsOn, release, opens } = yield* kernelOf(OPTIONS)
        yield* runsOn("await tools.queue({ name: 'a' })")
        const calls = opens.filter((each) => !isCell(each)).map((each) => each.tool ?? each.id)
        yield* must(calls.length === 0, `a call became a handle: ${calls.join(", ")}`)
        yield* release("a")
      }),
    ),
  )

  law("ForegroundShellIsAwaited", "an awaited foreground command is awaited to its end: the shell is given no limit but its caller's", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { call } = yield* kernelOf(OPTIONS)
        const shells: Array<Json> = []
        const runtime = {
          tools: [{ name: "shell", description: "Run a command", input: {} }],
          call: (_name: string, input: Json) => Effect.sync(() => void shells.push(input)).pipe(Effect.as({ output: "ran" })),
        }
        yield* call("await tools.shell({ command: 'true' })", { runtime })
        yield* must(shells.length === 1, `the shell was called ${shells.length} times`)
        yield* must(!Formatter.formatJson(shells).includes("timeout"), `the shell was given a limit its caller did not ask for: ${Formatter.formatJson(shells)}`)
      }),
    ),
  )

  law("BindingsConsistent", "a next cell and a running one share the bindings, in the order their lines run", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { call, runsOn, release, log } = yield* kernelOf(OPTIONS)
        yield* runsOn("shared = 1; let renamed = 'old'\nconst r = await tools.slow({ name: 'a' })\nconst got = r\nshared = shared + 10\nrenamed = 'older'\nawait tools.mark({ name: 'wrote' })")
        const next = yield* call("const saw = shared; shared = 5; let renamed = 'mine'; const r = 'mine too'; let unset; try { unset = String(got) } catch (error) { unset = error.name }; [saw, unset].join(' ')")
        yield* release("a")
        yield* until(() => log.includes("mark wrote"))
        const shared = yield* call("shared")
        yield* must(shared.includes("15"), `the running cell's later write is missing: shared is ${shared}`)
        yield* must(next.includes("1 ReferenceError"), `the next cell read a name the running cell had not set: ${next}`)
        const after = yield* call("[got, renamed, r].join(', ')")
        yield* must(after.includes("a answered, mine, mine too"), `a name declared again is not the newer cell's: ${after}`)
      }),
    ),
  )

  law("OutputIsItsCells", "what a running cell prints is its own: never in the open cell's answer, and all in its wake", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { call, runsOn, release, log, settles } = yield* kernelOf(OPTIONS)
        yield* runsOn("await tools.slow({ name: 'a' })\nconsole.log('from one')\nawait tools.mark({ name: 'one' })")
        const opened = yield* Effect.forkChild(call("await tools.mark({ name: 'open' })\nawait tools.slow({ name: 'b' })\nconsole.log('from two')"))
        yield* until(() => log.includes("mark open"))
        yield* release("a")
        yield* until(() => log.includes("mark one"))
        yield* release("b")
        const answer = yield* Fiber.join(opened)
        yield* until(() => settles.some((each) => saidOf([each]).includes("from one")))
        yield* must(!answer.includes("from one"), `the open cell's answer has the running one's words: ${answer}`)
        const wakes = settles.map((each) => saidOf([each])).filter((said) => said.includes("from one"))
        yield* must(wakes.length === 1 && wakes[0]?.includes("from two") === false, `the wake is not the running cell's own words: ${Formatter.formatJson(settles)}`)
      }),
    ),
  )

  law("AwaitsARunningCell", "a second cell awaits a promise the running one holds: both run on, both end, each told once", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { call, runsOn, held, release, log, settles } = yield* kernelOf(OPTIONS)
        yield* runsOn("const work = tools.slow({ name: 'a' })\nconst first = await work\nawait tools.mark({ name: 'first' })")
        // It stands in no call of its own: the wait it has is the one for a cell at rest.
        yield* outlasting(held, WAIT_MS, () => true, call("const second = await work\nawait tools.mark({ name: second === 'a answered' ? 'second' : 'other' })"))
        yield* release("a")
        yield* until(() => log.includes("mark second"))
        yield* until(() => settles.length === 2)
        yield* never(() => settles.length > 2)
        yield* must(log.filter((each) => each === "slow a").length === 1, "the call was made twice")
        yield* must(settles.length === 2 && new Set(settles.map((each) => each.id)).size === 2, `not one wake for each cell: ${Formatter.formatJson(settles)}`)
      }),
    ),
  )

  law("OneComputeClock", "a cell has one compute limit: what it used in its turn is not given again after it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { call, runsOn, held, work, release, log, settles } = yield* kernelOf({ ...OPTIONS, timeoutMs: COMPUTE_MS })
        // Each spin computes until the test ends it, and says that it does: its compute is the time the test passes meanwhile.
        const at = (file: string) => join(work, file)
        yield* call(`import * as files from "node:fs"\nfunction spin(name) { files.writeFileSync(${Formatter.formatJson(`${work}/`)} + name, ""); while (!files.existsSync(${Formatter.formatJson(`${work}/`)} + name + ".end")) {} }`)
        const answering = yield* Effect.forkChild(runsOn("spin('one')\nawait tools.slow({ name: 'a' })\nspin('two')\nawait tools.mark({ name: 'past' })"))
        yield* until(() => existsSync(at("one")))
        yield* held.move(SPIN_MS)
        writeFileSync(at("one.end"), "")
        yield* Fiber.join(answering)
        yield* release("a")
        yield* until(() => existsSync(at("two")))
        yield* held.move(SPIN_MS)
        // Bun's worker cannot hear its stop while it computes: it is ended once its grace is over.
        if (engine === "bun") yield* held.spend(GRACE_MS)
        yield* until(() => settles.some(isCell))
        yield* must(settles.filter(isCell).map((each) => each.outcome).join() === "failed" && !log.includes("mark past"), `no cell was cut at its compute limit after its turn: ${Formatter.formatJson(settles)}`)
      }),
    ),
  )
})

describe.each(ENGINES)("a running cell when something stops (%s)", (engine) => {
  const law = lawOn(engine)
  const OPTIONS = optionsOf(engine)

  law("InterruptSparesTheOthers", "an interrupt that is not the owner's stop ends the open cell alone: the running one runs on and is told", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { call, leave, release, log, settles } = yield* kernelOf(OPTIONS)
        yield* leave[engine](LEFT[engine])
        const open = yield* Effect.forkChild(call("await tools.slow({ name: 'open' })"))
        yield* until(() => log.includes("slow open"))
        yield* Fiber.interrupt(open)
        yield* release("a")
        yield* release("b")
        yield* until(() => log.includes("mark two"))
        yield* until(() => settles.length > 0)
        yield* must(settles.filter(isCell).length === 1, `not one wake for the cell: ${Formatter.formatJson(settles)}`)
      }),
    ),
  )

  law("IdleSparesARunningCell", "an idle session's worker is not stopped while a cell runs in it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { leave, held, release, log, settles } = yield* kernelOf({ ...OPTIONS, idleMs: IDLE_MS })
        yield* leave[engine](LEFT[engine])
        yield* held.move(IDLE_MS)
        yield* never(() => settles.length > 0)
        yield* release("a")
        yield* release("b")
        yield* until(() => log.includes("mark two"))
        yield* until(() => settles.length > 0)
        yield* must(settles.length === 1 && settles[0]?.outcome === "succeeded", `not one wake for the cell: ${Formatter.formatJson(settles)}`)
      }),
    ),
  )

  law("RestartRunsNothingTwice", "a cell that ran on past its last save runs no line again after a restart", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { call, leave, release, log, settles } = yield* kernelOf(OPTIONS)
        yield* leave[engine](LEFT[engine])
        yield* release("a")
        yield* until(() => log.includes("slow b"))
        // The worker dies under another cell; the next one starts a new worker from the save before line one.
        yield* call("process.exit(3)")
        yield* call("'next'")
        yield* never(() => log.filter((each) => each === "mark one").length > 1)
        yield* release("b")
        yield* until(() => settles.length > 0)
        const twice = log.filter((each, index) => log.indexOf(each) !== index)
        yield* must(twice.length === 0, `a line ran twice: ${twice.join(", ")}`)
        yield* must(settles.filter(isCell).length === 1, `not one wake for the cell: ${Formatter.formatJson(settles)}`)
      }),
    ),
  )

  law("RestartNamesTheUnrunLines", "a cell lost with its worker is told once: where it stood, that the rest did not run, and its call's result", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { call, runsOn, release, log, settles } = yield* kernelOf(OPTIONS)
        yield* runsOn(LINES)
        yield* release("a")
        yield* until(() => log.includes("slow b"))
        yield* call("process.exit(3)")
        yield* release("b")
        yield* call("'next'")
        yield* never(() => settles.filter(isCell).length > 1)
        const lost = settles.filter(isCell)
        const said = saidOf(lost)
        yield* must(lost.length === 1 && said.includes("line 3") && said.includes("did not run"), `the lost cell's lines were not named: ${Formatter.formatJson(lost)}`)
        yield* must(said.includes("b answered"), `its call's result was not told: ${said}`)
        yield* must(log.join(", ") === "slow a, mark one, slow b", `its lines ran as ${log.join(", ")}`)
      }),
    ),
  )

  law("CrashIsToldAtOnce", "a worker that dies with no cell open is told then, not at the session's next cell", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { leave, release, settles } = yield* kernelOf(OPTIONS)
        yield* leave[engine](CRASH[engine])
        yield* release("a")
        yield* until(() => settles.some((each) => isCell(each) && each.outcome === "lost"))
      }),
    ),
  )

  law("ServerStopNamesTheUnrunLines", "a server's stop tells each running cell once by its line, and the next server runs none of it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const host = hostTools()
        const told = yield* recorded
        const [stored, entries, kept] = [new Map<string, Json>(), new Map<string, Json>(), Option.some(yield* keptScratch)]
        const world = { registry: told.registry, tools: host.tools }
        const first = yield* Scope.make()
        const held = yield* heldClock
        const onHeld = Effect.provideService(Clock.Clock, held.clock)
        const before = yield* start(OPTIONS, world, stored, entries, kept).pipe(Effect.provideService(Scope.Scope, first), onHeld)
        yield* runsOnOf(held, host.log, (code) => read(before.call(code)).pipe(onHeld))(LINES)
        yield* Scope.close(first, Exit.void)
        const next = yield* start(OPTIONS, world, stored, entries, kept).pipe(onHeld)
        yield* read(next.call("'next'")).pipe(onHeld)
        yield* host.release("a")
        yield* never(() => told.settles.filter(isCell).length > 1)
        const lost = told.settles.filter(isCell)
        const said = saidOf(lost)
        yield* must(lost.length === 1 && said.includes("line 1") && said.includes("did not run"), `the lost cell's lines were not named: ${Formatter.formatJson(lost)}`)
        yield* must(host.log.join(", ") === "slow a", `its lines ran as ${host.log.join(", ")}`)
      }),
    ),
  )
})
