// The kernel's side of a plugins reload: the handles it opened and what it knows of their ends, once no registry takes a
// call of its instance any more (mods/wake/handle.ts, LEAVES). The real reload is tests/cell-reload.test.ts.
import { Plugin } from "@opencode/plugin/effect"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Option, Queue, Scope, Stream } from "effect"
import { expect, it } from "effect-bun-test"
import { CallHandles } from "@dotfiles/opencode-kernel/service"
import { KernelSessionId } from "@dotfiles/opencode-kernel/session"
import type { Left } from "@dotfiles/opencode-wake/handle"
import { fromContext } from "./call-handles.ts"

/** An instance whose registry takes calls until `cut`; `ask` is the next instance's `lost`, `answers` what it says. */
const instance = Effect.gen(function* () {
  const asks = yield* Queue.unbounded<{ readonly data: { readonly ids: ReadonlyArray<string> } }>()
  const listening = yield* Deferred.make<void>()
  const answers: Array<typeof Left.Type> = []
  let registry = true
  const call = <A>(answer: A) => Effect.filterOrFail(Effect.sync(() => answer), () => registry, () => ({ type: "rpc.unavailable" }))
  const client = {
    open: () => call({ opened: true }),
    settle: () => call({ settled: true }),
    events: { subscribe: () => Stream.unwrap(Effect.as(Deferred.succeed(listening, void 0), Stream.fromQueue(asks))) },
  }
  const emit = (_event: string, data: typeof Left.Type) => Effect.sync(() => void answers.push(data))
  const ctx: Plugin.Context = Object.assign(Object.create(null), {
    rpc: Object.assign(() => client, { register: () => Effect.succeed({ events: { emit }, dispose: Effect.void }) }),
  })
  const scope = yield* Scope.make()
  const handles = Context.get(yield* Layer.buildWithScope(fromContext(ctx), scope), CallHandles)
  const settle = (id: string, outcome: "failed" | "lost") => handles.settle(id, outcome, Option.some("its end"), Option.none(), Option.none(), false)
  return {
    handles,
    settle,
    answers,
    listening: Deferred.await(listening),
    ask: (ids: ReadonlyArray<string>) => Queue.offer(asks, { data: { ids } }),
    cut: Effect.sync(() => void (registry = false)),
    close: Scope.close(scope, Exit.void),
  }
})
const open = (handles: CallHandles["Service"], id: string) => handles.open(KernelSessionId.make("ses_a"), id, "cell", { note: id, startedAt: 0 })
const kept: typeof Left.Type = { ids: ["a", "b"], settles: [{ id: "a", outcome: "failed", awaited: false, value: "its end" }] }

it.live("a kernel asked to leave its handles says the ends no registry took, once", () =>
  Effect.gen(function* () {
    const { handles, settle, answers, cut } = yield* instance
    yield* open(handles, "a")
    yield* open(handles, "b")
    yield* cut
    yield* settle("a", "failed")
    yield* handles.left(["a", "b"])
    yield* handles.left(["a", "b"])
    expect(answers).toEqual([kept, { ids: ["a", "b"], settles: [] }])
  }))

it.live("a kernel that opened none of the handles says nothing", () =>
  Effect.gen(function* () {
    const { handles, answers } = yield* instance
    yield* open(handles, "c")
    yield* handles.left(["a", "b"])
    expect(answers).toEqual([])
  }))

it.live("a kernel that closes with an end no registry took stays until it is asked for", () =>
  Effect.gen(function* () {
    const { handles, settle, answers, listening, ask, cut, close } = yield* instance
    yield* open(handles, "a")
    yield* cut
    yield* settle("a", "failed")
    const closed = yield* Effect.forkChild(close)
    yield* listening
    yield* ask(["a", "b"])
    yield* Fiber.join(closed)
    expect(answers).toEqual([kept])
  }))
