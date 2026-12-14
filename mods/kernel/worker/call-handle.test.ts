// A live call handle over a scripted `tools.handles`: its data is its own enumerable fields and survives JSON, its
// methods are hidden and none is `then`, each resolves to the handle itself, and each reading of the registry moves it.
import { describe, expect } from "bun:test"
import { Effect, Schema } from "effect"
import { it } from "effect-bun-test"
import type { Json } from "../frame.ts"
import { liveCall, runtimeOf, settledCall, type CallHandle } from "./call-handle.ts"
import { awaited, scripted } from "./call-handle.fixture.ts"
import { handleLaws } from "./handle-laws.ts"
import type { WaitLimit } from "./shell-handle.ts"

/** One of the handle's methods, as an Effect. */
const step = (act: () => Promise<CallHandle>) => Effect.promise(act)

const json = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))
const text = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

describe("a call handle", () => {
  it.effect("is its data alone to JSON and to keys, its methods hidden, and awaiting it gives itself", () =>
    Effect.gen(function* () {
      const handle = liveCall({ id: "h_1", tool: "webfetch", state: "running", runtimeMs: 10 }, scripted().handles)
      expect(Object.keys(handle)).toEqual(["id", "tool", "state", "runtimeMs"])
      expect(json(text(handle))).toEqual({ id: "h_1", tool: "webfetch", state: "running", runtimeMs: 10 })
      expect([handle.wait, handle.refresh, handle.stop].every((method) => method instanceof Function)).toBe(true)
      expect(Object.hasOwn(handle, "then")).toBe(false)
      // A promise resolved with it adopts it as it is: it is no thenable.
      expect(yield* Effect.promise(() => awaited(handle))).toBe(handle)
    }))

  it.effect("reads the registry into itself and resolves to itself: running, then done with its value", () =>
    Effect.gen(function* () {
      const { handles, asked } = scripted({ state: "open", kind: "call" }, { state: "settled", disposition: "succeeded", value: "the page" })
      const handle = liveCall({ id: "h_1", tool: "webfetch", state: "running", runtimeMs: 0 }, handles)
      expect(yield* step(() => handle.refresh())).toBe(handle)
      expect(handle.state).toBe("running")
      yield* step(() => handle.wait(500))
      expect([handle.state, handle.value]).toEqual(["done", "the page"])
      expect(asked).toEqual([["get", { id: "h_1" }], ["wait", { id: "h_1", ms: 500 }]])
    }))

  it.effect("a wait takes its limit as agents write it, and a wrong one throws naming the forms", () =>
    Effect.gen(function* () {
      const { handles, asked } = scripted({ state: "open", kind: "call" }, { state: "open", kind: "call" }, { state: "open", kind: "call" })
      const handle = liveCall({ id: "h_1", tool: "webfetch", state: "running", runtimeMs: 0 }, handles)
      yield* step(() => handle.wait({ ms: 70 }))
      yield* step(() => handle.wait({ timeout: 80 }))
      yield* step(() => handle.wait({ timeoutMs: 90 }))
      expect(asked).toEqual([70, 80, 90].map((ms) => ["wait", { id: "h_1", ms }]))
      // A cell may pass anything: a method signature takes it, as a cell's call does.
      const loose: { wait(limit?: WaitLimit | string): Promise<CallHandle> } = handle
      const why = yield* Effect.flip(Effect.try({ try: () => loose.wait("soon"), catch: (error) => error }))
      expect(why).toBeInstanceOf(TypeError)
      expect(why).toHaveProperty("message", 'wait takes the most to wait in ms: wait(5000), wait({ ms: 5000 }), wait({ timeout: 5000 }) or wait({ timeoutMs: 5000 }), not "soon"')
      expect(asked.length).toBe(3)
    }))

  it.effect("names how a call ended without a value: failed, refused, lost, stopped", () =>
    Effect.gen(function* () {
      const ends: ReadonlyArray<readonly [Json, ReadonlyArray<string>]> = [
        [{ state: "settled", disposition: "failed", value: "boom" }, ["failed", "boom"]],
        [{ state: "settled", disposition: "declined", value: "no" }, ["declined", "no"]],
        [{ state: "settled", disposition: "lost", value: "gone" }, ["lost"]],
        [{ state: "cancelled" }, ["stopped"]],
      ]
      for (const [reading, seen] of ends) {
        const handle = liveCall({ id: "h_1", tool: "job", state: "running", runtimeMs: 0 }, scripted(reading).handles)
        yield* step(() => handle.refresh())
        expect([handle.state, ...Object.values(Object.fromEntries(Object.entries(handle).filter(([key]) => key === "error")))]).toEqual([...seen])
      }
    }))

  it.effect("stop cancels a running call and reads it after; a handle that ended stops nothing", () =>
    Effect.gen(function* () {
      const { handles, asked } = scripted({ cancelled: true }, { state: "cancelled" })
      const handle = liveCall({ id: "h_1", tool: "job", state: "running", runtimeMs: 0 }, handles)
      expect(yield* step(() => handle.stop())).toBe(handle)
      expect(handle.state).toBe("stopped")
      yield* step(() => handle.stop())
      expect(asked).toEqual([["cancel", { id: "h_1" }], ["get", { id: "h_1" }]])
    }))

  it.effect("a call that ended inside its hold is born settled, with no id, and its methods ask nothing", () =>
    Effect.gen(function* () {
      const { handles, asked } = scripted()
      const handle = settledCall("read", { value: "text" }, handles)
      yield* step(() => handle.wait())
      yield* step(() => handle.refresh())
      yield* step(() => handle.stop())
      expect([handle.id, handle.state, handle.value, asked.length]).toEqual(["", "done", "text", 0])
      expect([runtimeOf({ runtimeMs: 7 }), runtimeOf("x")]).toEqual([7, 0])
    }))
})

handleLaws("call", () => {
  const { handles, asked } = scripted()
  return { handle: liveCall({ id: "h_1", tool: "webfetch", state: "running", runtimeMs: 0 }, handles), asked: () => asked.length }
}, true)
