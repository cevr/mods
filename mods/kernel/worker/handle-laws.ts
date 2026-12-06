// One shape across kinds (kernel-never-stalls row 6): what every live handle a cell holds keeps, whatever its kind.
// Each kind's test (call-handle, shell-handle, subagent-handle) runs these laws over a handle of its own, so a call,
// a shell and a subagent read, print, survive a restart and act alike: its data is its enumerable fields, JSON-safe,
// with an `id` and a `state`; its methods (`refresh`, `stop`, and `wait` where its kind waits) are hidden, each
// resolves to the handle itself, and none is `then`; a wait is one ask of the host, which bounds it, never a loop.
import { describe, expect } from "bun:test"
import { Effect, Option, Predicate, Schema } from "effect"
import { it } from "effect-bun-test"

/** What the laws read of a live handle, whatever its kind. */
export interface LiveHandle {
  readonly id: unknown
  readonly state: unknown
  readonly refresh: () => Promise<LiveHandle>
  readonly stop: () => Promise<LiveHandle>
  readonly wait?: (ms?: number) => Promise<LiveHandle>
}

/** A live handle of one kind over a stand-in host that answers each call at once, and how many calls it was asked. */
export interface HandleSubject {
  readonly handle: LiveHandle
  readonly asked: () => number
}

type Method = "refresh" | "stop" | "wait"

const json = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))
const text = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** `handle[name]`, called with no input (a wait, with 600 s); none for a method the handle lacks. */
const methodOf = (handle: LiveHandle, name: Method): Option.Option<() => Promise<LiveHandle>> => {
  if (name === "wait") return Option.map(Option.fromUndefinedOr(handle.wait), (wait) => () => wait(600_000))
  return Option.some(() => handle[name]())
}

/** `handle[name]()` (a wait of 600 s) as an Effect: whether it resolved to the handle itself; a method it lacks, never. */
const resolvesToItself = (handle: LiveHandle, name: Method) => {
  const method = methodOf(handle, name)
  return Option.match(method, { onNone: () => Effect.succeed(false), onSome: (run) => Effect.map(Effect.promise(run), (resolved) => resolved === handle) })
}

/** `kind`'s handles keep the handle laws: `make` builds a fresh running one; `waits`, whether its kind has a wait. */
export const handleLaws = (kind: string, make: () => HandleSubject, waits: boolean) =>
  describe(`a ${kind} handle keeps the handle laws`, () => {
    const methods: ReadonlyArray<Method> = ["refresh", "stop", ...(["wait"] as const).filter(() => waits)]

    it.effect("its data is its enumerable fields, JSON-safe, with a string id and state", () =>
      Effect.sync(() => {
        const { handle } = make()
        const data = Object.fromEntries(Object.entries(handle))
        expect(json(text(handle))).toEqual(data)
        expect([Predicate.isString(handle.id), Predicate.isString(handle.state), Object.hasOwn(data, "id"), Object.hasOwn(data, "state")]).toEqual([true, true, true, true])
      }))

    it.effect("its methods are hidden, each resolves to the handle itself, and none is then", () =>
      Effect.gen(function* () {
        const { handle } = make()
        expect(methods.filter((name) => Predicate.isFunction(handle[name]))).toEqual([...methods])
        expect(methods.filter((name) => Object.prototype.propertyIsEnumerable.call(handle, name))).toEqual([])
        expect("then" in handle).toBe(false)
        for (const name of methods) {
          const fresh = make()
          expect([name, yield* resolvesToItself(fresh.handle, name)]).toEqual([name, true])
        }
      }))

    it.effect("a wait is one ask of the host, which bounds it: it resolves at the host's answer and asks again for nothing", () =>
      Effect.gen(function* () {
        const { handle, asked } = make()
        if (!waits) return expect("wait" in handle).toBe(false)
        const before = asked()
        expect(yield* resolvesToItself(handle, "wait")).toBe(true)
        expect(asked() - before).toBe(1)
      }))
  })
