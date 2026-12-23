// A psychoscript cell's continuation across a stop and a restore, and the most that run at once (the design model:
// mods/kernel/CellContinuation.tla). A continuation an idle stop parked comes back at the next restore, its timers
// due meanwhile ringing then; one an earlier host ran is named lost at the restore, never run on; a save after a
// restore that dropped a continuation whose end was told carries only what still runs; a cell that would leave one
// continuation past MAX_CONTINUATIONS is refused by name. Each wake is the layer's `wake` (workers.ts `Config.wake`).
import { describe, expect } from "bun:test"
import { Context, Deferred, Effect, Layer, Option, Scope } from "effect"
import { it } from "effect-bun-test"
import type { Json, SnapshotBinding } from "../frame.ts"
import { MAX_CONTINUATIONS } from "../limits.ts"
import { Workers, type Cell, type CellResult, type ContinuationEnd } from "../service.ts"
import { KernelSessionId } from "../session.ts"
import { CallFailed } from "../tools.ts"
import * as ProcessWorkers from "./workers.ts"
import { scratch } from "../../../tests/scratch.ts"

class Work extends Context.Service<Work, string>()("test/ContinuationWakeWork") {}
const scratchWork = Effect.map(
  Effect.acquireRelease(Effect.sync(() => scratch("kernel-continuation-wake-")), (dir) => Effect.sync(() => dir[Symbol.dispose]())),
  (dir) => dir.path,
)
const session = KernelSessionId.make("ses_continuation_wake")

/** Each wake, in order, by the host that told it. */
type Wakes = Array<ContinuationEnd & { readonly host: string }>

/** The fake host's one tool: `echo` answers its `text`. */
const call = (name: string, input: Json) =>
  Effect.when(Effect.succeed(input), Effect.succeed(name === "echo")).pipe(
    Effect.flatMap(Option.match({ onNone: () => Effect.fail(new CallFailed({ message: `no tool ${name}` })), onSome: Effect.succeed })),
  )
const listing = [{ id: "echo", description: "echo" }]

/** A psychoscript workers layer, `host` by name, whose wakes go to `wakes`. */
const hostOf = (host: string, wakes: Wakes, heard: (end: ContinuationEnd) => Effect.Effect<unknown>) =>
  ProcessWorkers.layer({
    program: ProcessWorkers.PSYCHO_WORKER,
    timeoutMs: 5_000,
    wake: (_to, end) => Effect.andThen(Effect.sync(() => void wakes.push({ ...end, host })), heard(end)),
  })
/** Runs `body` on a started session of host `host`, in the test's work directory. */
const onHost =
  (host: string, wakes: Wakes, heard: (end: ContinuationEnd) => Effect.Effect<unknown> = () => Effect.void) =>
  <A, E>(body: Effect.Effect<A, E, Workers | Scope.Scope>) =>
    Effect.gen(function* () {
      const work = yield* Work
      yield* Workers.use((workers) => workers.start(session, work))
      return yield* body
    }).pipe(Effect.scoped, Effect.provide(hostOf(host, wakes, heard)))
const cell = (source: string) => Workers.use((workers) => workers.evaluate(session, { source, tools: listing, call }))
const wakesOf = (wakes: Wakes) => wakes.map((each) => `${each.host} ${each.outcome} ${each.output.trim()}`.trim())
/** The id its answer names its continuation by. */
const continuationOf = (kept: CellResult["kept"]) =>
  Option.getOrElse(Option.fromUndefinedOr(kept), () => []).filter((each) => each.name === "continuation").map((each) => each.handle)
const pause = (ms: number) => Effect.sleep(ms)
const withWork = Layer.effect(Work, scratchWork)

describe("a psychoscript continuation across a stop and a restore", () => {
  it.scopedLive("(1) one an idle stop parked comes back at the next restore, and its timer due meanwhile rings then", () =>
    Effect.gen(function* () {
      const wakes: Wakes = []
      yield* onHost("a", wakes)(
        Effect.gen(function* () {
          const first = yield* cell("x = 1; setTimeout(() => console.log('rang ' + x), 300); 'left'")
          const [handle] = continuationOf(first.kept)
          const saved = yield* Workers.use((workers) => workers.snapshot(session))
          yield* Workers.use((workers) => workers.stop(session))
          // The timer falls due while no worker runs: nothing rings, nothing is lost.
          yield* pause(600)
          expect(wakesOf(wakes)).toEqual([])
          yield* Workers.use((workers) => workers.start(session, "."))
          yield* Workers.use((workers) => workers.restore(session, saved.bindings))
          yield* pause(400)
          expect(wakesOf(wakes)).toEqual(["a succeeded rang 1"])
          expect(wakes.map((each) => each.handle)).toEqual([handle])
        }),
      )
    }).pipe(Effect.provide(withWork)), 30_000)

  it.scopedLive("(2) one an earlier host ran is named lost at the restore by the handle its cell named, and never runs on", () =>
    Effect.gen(function* () {
      const wakes: Wakes = []
      const { saved, handle } = yield* onHost("a", wakes)(
        Effect.gen(function* () {
          const first = yield* cell("const p = (async () => { await new Promise((r) => setTimeout(r, 300)); console.log('rang') })(); 'left'")
          return { saved: yield* Workers.use((workers) => workers.snapshot(session)), handle: continuationOf(first.kept) }
        }),
      )
      yield* onHost("b", wakes)(
        Effect.gen(function* () {
          yield* Workers.use((workers) => workers.restore(session, saved.bindings))
          yield* pause(600)
          // Its promise, awaited only on a timer, rejects by name: never the engine's "can never settle".
          const read = (yield* cell("let got; try { got = String(await p) } catch (error) { got = error.name + ': ' + error.message }; got")).display
          expect(read).toStartWith("ContinuationLost: The work cell c")
          expect(read).not.toContain("can never settle")
        }),
      )
      // Host a's end tells nothing here (the plugin's model settles its handle lost then: model.ts); host b names it once.
      expect(wakesOf(wakes)).toEqual(["b lost"])
      expect(wakes.map((each) => each.handle)).toEqual(handle)
    }).pipe(Effect.provide(withWork)), 30_000)

  it.scopedLive("(3) a save after a restore that dropped a continuation whose end was told carries what still runs, and nothing is lost", () =>
    Effect.gen(function* () {
      const wakes: Wakes = []
      const saved = yield* onHost("a", wakes)(
        Effect.gen(function* () {
          yield* cell("x = 1; setTimeout(() => console.log('one'), 200); 'left'")
          const before: ReadonlyArray<SnapshotBinding> = (yield* Workers.use((workers) => workers.snapshot(session))).bindings
          // Its end is told, then the worker restarts from the save that still carried it: it is dropped, not run again.
          yield* pause(500)
          yield* Workers.use((workers) => workers.stop(session))
          yield* Workers.use((workers) => workers.start(session, "."))
          yield* Workers.use((workers) => workers.restore(session, before))
          const second = yield* cell("y = x + 1; setTimeout(() => console.log('two'), 2000); 'left'")
          expect(second.ok).toBe(true)
          const after = yield* Workers.use((workers) => workers.snapshot(session))
          expect(after.omitted).toEqual([])
          return { bindings: after.bindings, second: continuationOf(second.kept) }
        }),
      )
      // A new host runs neither: the second is named lost (it ran under host a); the first, dropped, is not in the save.
      yield* onHost("b", wakes)(
        Effect.gen(function* () {
          yield* Workers.use((workers) => workers.restore(session, saved.bindings))
          expect((yield* cell("x + y")).display).toBe("3")
        }),
      )
      expect(wakesOf(wakes)).toEqual(["a succeeded one", "b lost"])
      expect(wakes.slice(1).map((each) => each.handle)).toEqual(saved.second)
    }).pipe(Effect.provide(withWork)), 30_000)

  it.scopedLive("a cancel stops the continuation: it ends `cut`, woken once, and its timers are cleared, never adopted after a restart", () =>
    Effect.gen(function* () {
      const wakes: Wakes = []
      yield* onHost("a", wakes)(
        Effect.gen(function* () {
          const cancels: Array<Effect.Effect<ReadonlyArray<unknown>>> = []
          const hooks: Cell["continuation"] = { opened: (_handle, _at, cancel) => Effect.sync(() => cancels.push(cancel)).pipe(Effect.as(true)), ended: () => Effect.void }
          yield* Workers.use((workers) => workers.evaluate(session, { source: "setTimeout(() => console.log('rang'), 400); 'left'", tools: listing, call, continuation: hooks }))
          expect(yield* Effect.forEach(cancels, (cancel) => cancel)).toEqual([[]])
          yield* pause(200)
          expect(wakesOf(wakes)).toEqual(["a cut"])
          const saved = yield* Workers.use((workers) => workers.snapshot(session))
          yield* Workers.use((workers) => workers.stop(session))
          yield* Workers.use((workers) => workers.start(session, "."))
          yield* Workers.use((workers) => workers.restore(session, saved.bindings))
          yield* cell("'next'")
          yield* pause(600)
          expect(wakesOf(wakes)).toEqual(["a cut"])
        }),
      )
    }).pipe(Effect.provide(withWork)), 30_000)

  it.scopedLive("a continuation that awaits a shell runs on past it: the shell's whole call is in flight, not only its host request", () =>
    Effect.gen(function* () {
      const wakes: Wakes = []
      const released = yield* Deferred.make<boolean>()
      const woken = yield* Deferred.make<ContinuationEnd>()
      // The shell answers its handle once the test releases it: after the cell answered, so its continuation awaits it.
      const shell = Effect.as(Deferred.await(released), { id: "sh_probe", state: "exited", runtimeMs: 1, exitCode: 0, output: "" })
      const calls = (name: string, input: Json) =>
        Option.match(Option.filter(Option.some(shell), () => name === "shell"), { onNone: () => call(name, input), onSome: (answer) => answer })
      yield* onHost("a", wakes, (end) => Deferred.succeed(woken, end))(
        Effect.gen(function* () {
          const source = "(async () => { const h = await tools.shell({ command: 'true' }); await tools.echo({ text: 'next' }); console.log('after the shell ' + h.id) })(); 'left'"
          const first = yield* Workers.use((workers) => workers.evaluate(session, { source, tools: [...listing, { id: "shell", description: "shell" }], call: calls }))
          expect(first.display).toBe("left")
          yield* Deferred.succeed(released, true)
          const end = yield* Deferred.await(woken)
          expect([end.outcome, end.output.trim()]).toEqual(["succeeded", "after the shell sh_probe"])
        }),
      )
    }).pipe(Effect.provide(withWork)), 30_000)

  it.scopedLive("a cell that would leave one continuation past MAX_CONTINUATIONS is refused by name, and its timer never rings", () =>
    Effect.gen(function* () {
      const wakes: Wakes = []
      yield* onHost("a", wakes)(
        Effect.gen(function* () {
          for (let index = 0; index < MAX_CONTINUATIONS; index++) expect((yield* cell("setTimeout(() => console.log('late'), 20000); 'left'")).ok).toBe(true)
          const refused = yield* cell("setTimeout(() => console.log('refused rang'), 100); 'left'")
          expect(refused.ok).toBe(false)
          expect(refused.display).toContain(`RangeError: This cell left work running, but ${MAX_CONTINUATIONS} continuations already run in this session`)
          expect(continuationOf(refused.kept)).toEqual([])
          yield* pause(400)
          expect(wakesOf(wakes)).toEqual([])
          expect((yield* cell("'still serves'")).display).toBe("still serves")
        }),
      )
    }).pipe(Effect.provide(withWork)), 30_000)
})
