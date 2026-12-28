// @reads all
// @reads-reason computed read at cmd/kernel/server.test.ts: execute: (input: { readonly path: string }) => Effect.promise(() => Bun.file(input.path).text()
// The plugin seam: the composition root on a stand-in host (host.fixture.ts), with the sessions
// in memory, the stored bindings in OpenCode's storage format over the
// stand-in's storage, and the workers live (the worker is this repo's own
// program, run in a scratch directory). It checks what
// OpenCode sees: the kernel tool's answers and errors, the storage entry, the
// runtime's description, the agents' rules and a deleted session's cleanup.
// tests/kernel.test.ts runs it in OpenCode.
import { describe, expect, test } from "bun:test"
import { existsSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Tool } from "@opencode/plugin/effect"
import { Array as Arr, Cause, Clock, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Queue, Schema, Scope } from "effect"
import { TestClock } from "effect/testing"
import type { Json } from "@dotfiles/opencode-kernel/frame"
import { STATUS } from "@dotfiles/opencode-kernel/status"
import { GRACE_MS } from "@dotfiles/opencode-kernel/waiting"
import * as Handles from "@dotfiles/opencode-wake/handle"
import type { RunningChild } from "@dotfiles/opencode-kernel/status"
import type { Reached } from "@dotfiles/opencode-kernel/tools"
import { audienceOf, description } from "@dotfiles/opencode-kernel/description"
import * as OpenCodeSnapshots from "@dotfiles/opencode-kernel/opencode/snapshots"
import { Snapshots } from "@dotfiles/opencode-kernel/service"
import { KernelSessionId } from "@dotfiles/opencode-kernel/session"
import { Options, settled } from "./server.ts"
import { hangGuard } from "../../tests/hang-guard.ts"
import { localTestProcess, parentEnv } from "../../tests/scratch.ts"

import { onHeldClock, outlasting, spending, until, untilEffect } from "./held-clock.fixture.ts"
import { keptScratch, type Listed, type Runtime, standInRegistry, start, storedKeys } from "./host.fixture.ts"

/** A stored value's bytes, as the host's storage keeps it: its JSON text. */
const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const scenario = <A, E>(body: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(body))

const readTool: Listed = {
  id: "read",
  description: "Read a file",
  input: Schema.Struct({ path: Schema.String }),
  execute: (input: { readonly path: string }) => Effect.promise(() => Bun.file(input.path).text()).pipe(Effect.map((content) => ({ content }))),
}

// Stands for OpenCode's subagent tool, whose policy runs in hooks a cell skips.
const subagentTool: Listed = {
  id: "subagent",
  description: "Start a subagent",
  input: Schema.Struct({ prompt: Schema.String }),
  execute: () => Effect.succeed({ content: "started" }),
}

/** What the cell that `answer` says runs on settles its row with, once it ends. */
const told = (registry: { readonly readings: ReadonlyMap<string, unknown> }, answer: string) => {
  const id = /\[still running: (cont_\w+)/.exec(answer)?.[1] ?? ""
  const settled = Schema.decodeUnknownOption(Schema.Struct({ state: Schema.Literal("settled"), value: Schema.String }))
  const row = Effect.sync(() => settled(registry.readings.get(id)))
  return Effect.andThen(untilEffect(Effect.map(row, Option.isSome)), Effect.map(row, (read) => Option.getOrThrow(read).value))
}

describe("the kernel tool", () => {
  test("keeps state across calls and restarts in the session's own file, never in its storage entry, and reset clears it", () =>
    scenario(
      Effect.gen(function* () {
        const { call, entries } = yield* start()
        yield* call("let x = 1")
        expect(yield* call("x + 1")).toBe("2")
        expect(storedKeys(entries, "ses_1")).toEqual([])
        // A plugin started again on the same storage, as after a server restart.
        const after = yield* start({}, {}, new Map(), entries)
        expect(yield* after.call("x + 1")).toBe("2")
        expect(yield* after.call("typeof x", { reset: true })).toBe("[kernel reset]\nundefined")
        expect(yield* after.fail("x")).toContain("ReferenceError")
        const again = yield* start({}, {}, new Map(), entries)
        expect(yield* again.fail("x")).toContain("ReferenceError")
        expect(storedKeys(entries, "ses_1")).toEqual([])
      }),
    ))

  test("restores a session an earlier version stored in its storage entry, once, and keeps it in its own file from then on", () =>
    scenario(
      Effect.gen(function* () {
        // The entry as an earlier version wrote it, for a session this one has no file of.
        const written = yield* start()
        written.entries.set("kernel:ses_1", { bindings: [{ name: "y", value: 41 }] })
        expect(yield* written.call("y + 1")).toBe("42")
        expect(yield* written.call("y = 43")).toBe("43")
        // The entry stays as the earlier version wrote it; the session's file holds what it binds now.
        expect(written.entries.get("kernel:ses_1")).toEqual({ bindings: [{ name: "y", value: 41 }] })
        const restarted = yield* start({}, {}, new Map(), written.entries)
        expect(yield* restarted.call("y")).toBe("43")
      }),
    ))

  test("lets a cell call a tool through its execute, with the input decoded", () =>
    scenario(
      Effect.gen(function* () {
        const { call, fail, work } = yield* start({}, { tools: [readTool] })
        const file = join(work, "note.txt")
        yield* Effect.promise(() => Bun.write(file, "kept text"))
        expect(yield* call(`const text = await tools.read({ path: ${JSON.stringify(file)} }); text.length`)).toBe("9")
        expect(yield* fail("await tools.read({ path: 1 })")).toContain("Invalid input for read")
        expect(yield* fail("await tools.kernel({ code: '1' })")).toContain("Tools: tools.handles.cancel, tools.handles.get, tools.handles.list, tools.handles.wait, tools.read")
      }),
    ))

  test("does not let a cell start a subagent, whose guards run only for direct calls", () =>
    scenario(
      Effect.gen(function* () {
        const { call, fail } = yield* start({}, { tools: [readTool, subagentTool] })
        expect(yield* fail("await tools.subagent({ prompt: 'x' })")).toContain("Tools: tools.handles.cancel, tools.handles.get, tools.handles.list, tools.handles.wait, tools.read")
        expect(yield* call("tools.list().map((tool) => tool.id).join()")).toBe("read,handles.get,handles.list,handles.cancel,handles.wait")
      }),
    ))

  test("shows the head and tail of long output", () =>
    scenario(
      Effect.gen(function* () {
        const { call } = yield* start({ viewChars: 100 })
        const view = yield* call('"a".repeat(300) + "END"')
        expect(view.length).toBeLessThan(160)
        expect(view.startsWith("a".repeat(50))).toBe(true)
        expect(view.endsWith("END")).toBe(true)
        expect(view).toContain("characters omitted")
      }),
    ))

  test("answers a crash as an error, and the next call starts fresh from the stored bindings", () =>
    scenario(
      Effect.gen(function* () {
        const { call, fail } = yield* start()
        yield* call("let kept = 7; const f = () => kept")
        expect(yield* fail("process.exit(5)")).toContain("exited (code 5)")
        expect(yield* call("[kept, f()]")).toBe("[ 7, 7 ]")
      }),
    ))

  test("keeps a value over the old frame size through a crash, cycles and all", () =>
    scenario(
      Effect.gen(function* () {
        const { call, fail } = yield* start()
        yield* call("const block = new Uint8Array(4 * 1024 * 1024).fill(3); const loop = { block }; loop.self = loop")
        expect(yield* fail("process.exit(5)")).toContain("exited (code 5)")
        expect(yield* call("[block.length, block[100], loop.self === loop, loop.block.length]")).toBe(
          "[ 4194304, 3, true, 4194304 ]",
        )
      }),
    ))

  test("restores bindings stored by the earlier tagged-JSON format too", () =>
    scenario(
      Effect.gen(function* () {
        const { call, entries } = yield* start()
        const tag = (kind: string, value: Json) => ({ $kernel: kind, value })
        entries.set("kernel:ses_1", {
          bindings: [
            { name: "count", value: 3 },
            { name: "lookup", value: tag("map", [["a", tag("bigint", "12")]]) },
            { name: "when", value: tag("date", 0) },
            { name: "tagged", value: tag("object", { $kernel: "kept", n: tag("number", "NaN") }) },
            // A tag no format wrote: lost, and the only name the notice gives.
            { name: "broken", value: tag("nope", 0) },
          ],
        })
        expect(yield* call("[count, lookup.get('a'), when.getTime(), tagged.$kernel, tagged.n]")).toBe(
          '[new kernel; 4 bindings restored, 1 lost: broken; kernel.bindings() lists what it holds]\n[ 3, 12n, 0, "kept", NaN ]',
        )
        expect(yield* call("kernel.bindings().map((binding) => binding.name)")).toBe('[ "count", "lookup", "tagged", "when" ]')
      }),
    ))

  test("starts empty from a storage entry it cannot read", () =>
    scenario(
      Effect.gen(function* () {
        const { call, entries } = yield* start()
        entries.set("kernel:ses_1", { bindings: "not a list" })
        expect(yield* call("1")).toBe("1")
      }),
    ))

  test("names a value that cannot be stored once, when it is bound", () =>
    scenario(
      Effect.gen(function* () {
        const { call } = yield* start()
        expect(yield* call("const f = (() => () => 1)(); 1")).toBe("[not kept across restarts: f (function)]\n1")
        expect(yield* call("2")).toBe("2")
      }),
    ))

  // timer-wait-is-not-compute: a wait on a timer is not compute, on either engine; past the wait its words name the timer.
  for (const engine of ["bun", "psychoscript"] as const)
    test(`on ${engine}, a cell waiting on a timer past the compute limit answers; one idle past the wait ends its turn for the timer, never for compute`, () =>
      scenario(
        onHeldClock((held) => Effect.gen(function* () {
          const { call } = yield* start({ timeoutMs: 1_000, waitMs: 3_000, engine }, { registry: yield* standInRegistry })
          yield* call("let kept = 1")
          // The kernel's time passes the compute limit, not the wait, while the cell rests on its timer.
          const waiting = yield* Effect.forkChild(call("await new Promise((r) => setTimeout(() => r(1), 1_000)); 'rang'"))
          yield* until(() => held.sleeps(3_000) || waiting.pollUnsafe() !== undefined)
          yield* held.move(2_000)
          expect(yield* Fiber.join(waiting)).toBe("rang")
          const cut = yield* outlasting(held, 3_000, () => true, call("await new Promise((r) => setTimeout(() => r(1), 60_000)); 'never'"))
          expect({ timer: /\[still running: cont_\w+, at line 1\. /.test(cut), compute: cut.includes("compute") }).toEqual({ timer: true, compute: false })
          expect(yield* call("kept")).toBe("1")
        })),
      ), hangGuard("process-fixture"))

  // timer-with-call-in-flight: a timer beside a call answers at its deadline, the call still in flight or already a
  // handle past its hold; neither stretch is compute, and the timer's bound waits for nothing that still runs.
  for (const engine of ["bun", "psychoscript"] as const)
    test(`on ${engine}, a cell awaiting a timer beside a call ends at the timer, the call in flight or past its hold`, () =>
      scenario(
        onHeldClock((held) => Effect.gen(function* () {
          let slows = 0
          let rings = 0
          // A slow call answers once the timer beside it has rung.
          const slow: Listed = { id: "slow", description: "Waits", input: Schema.Struct({}), execute: () => Effect.suspend(() => {
            const mine = (slows += 1)
            return Effect.as(until(() => rings >= mine), { content: "slept" })
          }) }
          const rang: Listed = { id: "rang", description: "Rings", input: Schema.Struct({}), execute: () => Effect.sync(() => ({ content: `${(rings += 1)}` })) }
          // In flight: the timer rings inside the call's hold (the wait's 3 s), past the compute limit.
          const inFlight = yield* start({ timeoutMs: 1_000, waitMs: 3_000, engine }, { tools: [slow, rang], registry: yield* standInRegistry })
          const beside = yield* Effect.forkChild(inFlight.call("const p = tools.slow({}).then(() => 1, () => 2); await new Promise((r) => setTimeout(() => r(1), 1_000)); await tools.rang({}); 'rang'"))
          yield* until(() => slows === 1)
          yield* held.move(2_000)
          const flown = yield* Fiber.join(beside)
          // The call outlives its hold (3 s, the whole wait), and the timers ring after it (once a later cell says so). The
          // turn ended at the hold, and the cell's end tells the ring.
          const registry = yield* standInRegistry
          const past = yield* start({ timeoutMs: 1_000, waitMs: 3_000, engine }, { tools: [slow, rang], registry })
          const answer = yield* outlasting(held, 3_000, () => slows === 2, past.call("const p = tools.slow({}).then(() => 1, () => 2); await new Promise((r) => { const t = setInterval(() => { if (globalThis.ring) { clearInterval(t); r(1) } }, 10) }); await tools.rang({}); 'rang'"))
          yield* held.move(1_500)
          yield* past.call("globalThis.ring = true; 0")
          const handed = yield* told(registry, answer)
          expect([flown, handed].map((answer) => ({ rang: answer.includes("rang"), cut: answer.includes("[cut") }))).toEqual([
            { rang: true, cut: false },
            { rang: true, cut: false },
          ])
        })),
      ), hangGuard("process-fixture"))

  test("kills a runaway cell at the time limit; the next call restores", () =>
    scenario(
      onHeldClock((held) => Effect.gen(function* () {
        const { call, fail, work } = yield* start({ timeoutMs: 300 })
        yield* call("let before = 1")
        const runs = join(work, "runs")
        const runaway = yield* Effect.forkChild(fail(`require("node:fs").writeFileSync(${jsonText(runs)}, ""); while (true) {}`))
        yield* until(() => existsSync(runs))
        yield* held.spend(300)
        expect(yield* spending(held, GRACE_MS, Fiber.join(runaway))).toContain("0.3 s of compute")
        expect(yield* call("before")).toBe("1")
      })),
    ))

  test("stops an idle session's worker; the next call restores", () =>
    scenario(
      Effect.gen(function* () {
        const { call } = yield* start({ idleMs: 100 })
        yield* call("let waited = 1")
        yield* TestClock.adjust(100)
        expect(yield* call("waited")).toBe("1")
      }).pipe(Effect.provide(TestClock.layer())),
    ))

  test("shows a subagent a long run it already read as one line, once, until a compaction, a revert or a delete; a root reads it whole", () =>
    scenario(
      Effect.gen(function* () {
        const print = (from: number, to: number) => `for (let line = ${from}; line <= ${to}; line++) console.log("line " + line + " of a file read more than once by one session")`
        const file = (from: number, to: number) => Arr.range(from, to).map((line) => `line ${line} of a file read more than once by one session`)
        const whole = file(1, 40).join("\n")
        const once = `${file(1, 1)[0]} … ${file(40, 40)[0]} [40 lines, shown earlier in this session; print them again to see them]`
        const { call, fail, compacted, revert, deleteSession } = yield* start({}, { parentID: "ses_root", others: { ses_root: {} } })
        const read = call(print(1, 40))
        expect(yield* read).toBe(whole)
        expect(yield* call(print(1, 42))).toBe([once, ...file(41, 42)].join("\n"))
        expect(yield* read).toBe(whole)
        for (const reset of [compacted("ses_1"), revert("ses_1"), deleteSession("ses_1")]) {
          yield* reset
          expect(yield* read).toBe(whole)
          expect(yield* read).toBe(once)
        }
        yield* compacted("ses_1")
        expect(yield* read).toBe(whole)
        // A failed cell's words are the error, whole.
        expect(yield* fail(`${print(1, 40)}; throw new Error("after")`)).toContain(whole)
        const root = { session: "ses_root" }
        expect(yield* call(print(1, 40), root)).toBe(whole)
        expect(yield* call(print(1, 40), root)).toBe(whole)
      }),
    ))

  test("drops a deleted session's worker and its stored bindings", () =>
    scenario(
      Effect.gen(function* () {
        const { call, entries, deleteSession } = yield* start({}, { others: { ses_2: {} } })
        yield* call("let gone = 1")
        // A session stored in this version's shape: a manifest and its chunks.
        const snapshots = OpenCodeSnapshots.layer({
          get: (key) => Effect.sync(() => entries.get(key)),
          set: (key, value) => Effect.sync(() => void entries.set(key, value)),
          remove: (key) => Effect.sync(() => void entries.delete(key)),
        })
        yield* Effect.scoped(Effect.gen(function* () {
          const service = Context.get(yield* Layer.build(snapshots), Snapshots)
          yield* service.save(KernelSessionId.make("ses_1"), [{ name: "a", value: "x" }])
        }))
        // A session stored by an earlier version in one big value.
        entries.set("kernel:ses_2", { bindings: [{ name: "b", value: 2 }] })
        expect(storedKeys(entries, "ses_1").length).toBeGreaterThan(1)
        expect(storedKeys(entries, "ses_2")).toEqual(["kernel:ses_2"])
        yield* deleteSession("ses_1")
        yield* deleteSession("ses_2")
        expect(storedKeys(entries, "ses_1")).toEqual([])
        expect(storedKeys(entries, "ses_2")).toEqual([])
        expect(yield* call("typeof gone")).toBe("undefined")
      }),
    ))

  test("answers a session it cannot read as an error naming why", () =>
    scenario(
      Effect.gen(function* () {
        const { fail } = yield* start({}, { noSessions: true })
        expect(yield* fail("1")).toBe("Session not found: ses_1")
      }),
    ))
})

// The smallest PNG: one transparent pixel.
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64")

describe("attach", () => {
  test("shows an attached image as a file part after the text, its data a data URI named by its resolved path", () =>
    scenario(
      Effect.gen(function* () {
        const { parts, work } = yield* start()
        const file = join(work, "pixel.png")
        yield* Effect.promise(() => Bun.write(file, PIXEL))
        const content = yield* parts('attach("pixel.png")')
        expect(content).toEqual([
          { type: "text", text: "attached 1 image: pixel.png" },
          // The worker runs in the directory itself, so the path is the real one (macOS's /var is /private/var).
          { type: "file", mime: "image/png", uri: `data:image/png;base64,${PIXEL.toString("base64")}`, name: realpathSync(file) },
        ])
      }),
    ))

  test("names a missing path and why in the text, and adds no part for it", () =>
    scenario(
      Effect.gen(function* () {
        const { parts, work } = yield* start()
        const missing = join(work, "absent.png")
        const content = yield* parts(`attach(${JSON.stringify(missing)}); "after"`)
        expect(content).toHaveLength(1)
        expect(content[0]).toEqual({ type: "text", text: `after\n[not attached: ${missing}: no such file]` })
      }),
    ))
})

describe("the options", () => {
  test("without codeOnly, denyExecute denies code mode's execute to every agent", () =>
    scenario(
      Effect.gen(function* () {
        expect((yield* start({ codeOnly: false })).agentRules).toEqual([{ action: "execute", resource: "*", effect: "deny" }])
        expect((yield* start({ codeOnly: false, denyExecute: false })).agentRules).toEqual([])
        expect((yield* start()).agentRules).toEqual([])
      }),
    ))

  test("an option left undefined takes its default; a malformed one stops the plugin, naming it", () =>
    scenario(
      Effect.gen(function* () {
        expect((yield* start({ codeOnly: undefined, denyExecute: undefined })).agentRules).toEqual([])
        for (const [option, value] of [
          ["timeoutMs", "30000"],
          ["idleMs", 0],
          ["viewChars", -1],
          ["codeOnly", "yes"],
          ["direct", "memory_save"],
        ] as const) {
          const exit = yield* Effect.exit(start({ [option]: value }))
          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain(option)
        }
      }),
    ))
})

describe("as the runtime", () => {
  test("codeOnly makes the kernel the runtime, its description listing each tool it reaches on a line with its input", () =>
    scenario(
      Effect.gen(function* () {
        const runtime = (yield* start()).tool?.options?.runtime
        const text = runtime?.describe([
          { name: "read", description: "Read a file", input: { type: "object", properties: { path: { type: "string" }, limit: { type: "integer" } }, required: ["path"] } },
          { name: "mcp-search", description: "Search", input: { type: "object", properties: { mode: { enum: ["a", "b"] } } } },
          { name: "kernel", description: "itself", input: {} },
        ])
        expect(text).toContain("- tools.read(input: { path: string, limit?: number }): Read a file")
        expect(text).toContain(`- tools["mcp-search"](input: { mode?: "a" | "b" }): Search`)
        expect(text).not.toContain("tools.kernel")
        expect((yield* start({ codeOnly: false })).tool?.options?.runtime).toBeUndefined()
      }),
    ))

  test("by default the memory tools are offered beside it, off its list; direct: [] leaves the kernel alone", () =>
    scenario(
      Effect.gen(function* () {
        const tools: ReadonlyArray<Reached> = [
          { name: "read", description: "Read a file", input: {} },
          { name: "memory_save", description: "Save a note", input: {} },
        ]
        const runtime = (yield* start()).tool?.options?.runtime
        expect(runtime?.direct).toEqual(["memory_save", "memory_search", "memory_forget"])
        const text = runtime?.describe(tools)
        expect(text).toContain("the kernel is your main tool. The few tools offered beside it you call directly")
        expect(text).toContain("- tools.read(")
        expect(text).not.toContain("tools.memory_save")
        const alone = (yield* start({ direct: [] })).tool?.options?.runtime
        expect(alone?.direct).toEqual([])
        expect(alone?.describe(tools)).toContain("the kernel is your only tool")
        expect(alone?.describe(tools)).toContain("- tools.memory_save(")
      }),
    ))

  test("a cell still calls a direct tool through the runtime", () =>
    scenario(
      Effect.gen(function* () {
        const runtime: Runtime = {
          tools: [{ name: "memory_save", description: "Save a note", input: {} }],
          call: (name, input) => Effect.succeed({ output: `${name} ${JSON.stringify(input)}` }),
        }
        const { call } = yield* start()
        expect(yield* call("await tools.memory_save({ text: 'x' })", { runtime })).toBe('memory_save {"text":"x"}')
      }),
    ))

  test("counterexample 35: an automation's cell is never cut, it has no session to wake; a session's cell is given back at the hold", () =>
    scenario(
      onHeldClock((held) => Effect.gen(function* () {
        const runtime: Runtime = {
          tools: [{ name: "slow", description: "Takes 400 ms", input: {} }],
          call: () => Effect.sleep("400 millis").pipe(Effect.as({ output: "done" })),
        }
        const { call, fail } = yield* start({ waitMs: 100, atBound: "interrupt" })
        const automated = yield* Effect.forkChild(call("await tools.slow({})", { runtime, automation: true }))
        yield* held.spend(400)
        expect(yield* Fiber.join(automated)).toBe("done")
        // A session's call is given back at its hold, here the cell's whole wait; with no registry to keep it, it is stopped.
        const stopped = yield* outlasting(held, 100, () => held.sleeps(400), fail("const before = 1; await tools.slow({}); 'never shown'", { runtime }))
        expect(stopped).toContain("tools.slow was stopped at its hold (100 ms): no handle registry could keep it, so it may have run, and nothing will wake for it")
        expect(stopped).not.toContain("never shown")
        expect(stopped).not.toContain("[cut:")
        // The kernel was kept: the cell's bindings are there for the next call.
        expect(yield* call("before", { runtime })).toBe("1")
      })),
    ), hangGuard("process-fixture"))

  test("law: on psychoscript, a call whose handle its cell asked for runs on and settles with its value, and a later cell waits for one and cancels another", () =>
    scenario(
      onHeldClock(() => Effect.gen(function* () {
        const registry = yield* standInRegistry
        const page = yield* Deferred.make<string>()
        let stopped = 0
        const runtime: Runtime = {
          tools: [
            { name: "webfetch", description: "Fetch a page", input: {} },
            { name: "release", description: "Lets the page arrive", input: {} },
            { name: "hang", description: "Never answers", input: {} },
          ],
          call: (name) => {
            if (name === "webfetch") return Deferred.await(page).pipe(Effect.map((text) => ({ output: text })))
            if (name === "release") return Deferred.succeed(page, "the page").pipe(Effect.as({ output: "released" }))
            return Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => void (stopped += 1))))
          },
        }
        const { call } = yield* start({ waitMs: 300, engine: "psychoscript" }, { registry })
        const handleOf = (tool: string) => Effect.map(call(`(await tools.${tool}({}).handle).id`, { runtime }), (answer) => /^h_\w+/.exec(answer)?.[0] ?? "")
        const fetched = yield* handleOf("webfetch")
        expect(registry.readings.get(fetched)).toEqual({ state: "open" })
        // The page arrives; the next cell waits until its handle is settled with the call's own value.
        expect(yield* call(`await tools.release({}); JSON.stringify(await tools.handles.wait({ id: "${fetched}" }))`, { runtime })).toBe('{"state":"settled","disposition":"succeeded","value":"the page"}')
        const hung = yield* handleOf("hang")
        expect(yield* call(`JSON.stringify(await tools.handles.cancel({ id: "${hung}" }))`, { runtime })).toBe('{"cancelled":true}')
        expect(yield* call(`JSON.stringify(await tools.handles.get({ id: "${hung}" }))`, { runtime })).toBe('{"state":"cancelled"}')
        expect(stopped).toBe(1)
      })),
    ), hangGuard("process-fixture"))

  test("law: a call that never answers holds no cell past the bound, with or without the registry", () =>
    scenario(
      onHeldClock((held) => Effect.gen(function* () {
        let lands = 0
        const runtime: Runtime = {
          tools: [{ name: "orchestrate", description: "Land a unit", input: {} }],
          call: () => Effect.andThen(Effect.sync(() => void (lands += 1)), Effect.never),
        }
        const land = "await tools.orchestrate({ action: 'land' })"
        const within = (answering: Effect.Effect<string, unknown, Scope.Scope>) =>
          Effect.suspend(() => {
            const before = lands
            return outlasting(held, 100, () => lands > before, answering)
          })
        // The cell runs on, or, with no registry to tell its end, is stopped and says so.
        for (const engine of ["bun", "psychoscript"] as const) {
        const kept = yield* start({ waitMs: 100, engine }, { registry: yield* standInRegistry })
        expect(yield* within(kept.call(land, { runtime }))).toMatch(/\[still running: cont_\w+, at line 1 \(tools\.orchestrate\)\. /)
        const alone = yield* start({ waitMs: 100, engine })
        const stopped = yield* within(alone.call(`${land}\n1`, { runtime }))
        expect(stopped).toBe("[stopped: the cell's turn ended at line 1 (tools.orchestrate) and no handle registry could keep it, so what it waited on may have run, line 2 did not run, and nothing will wake for it]")
        expect(yield* alone.call("'next'")).toBe("next")
        }
      })),
    ), hangGuard("process-fixture"))

  test("law: a subagent's cell still waiting at 270 s of a five-minute cache answers, and runs on", () =>
    scenario(
      Effect.gen(function* () {
        for (const engine of ["bun", "psychoscript"] as const) {
        const reached = yield* Deferred.make<void>()
        const runtime: Runtime = {
          tools: [{ name: "webfetch", description: "Fetch a page", input: {} }],
          call: () => Deferred.completeWith(reached, Effect.void).pipe(Effect.andThen(Effect.never)),
        }
        // A subagent's call is held to its cell's whole wait, so the status comes first; a root's is never cut for it (law (a)).
        const { call } = yield* start({ waitMs: 600_000, engine }, { registry: yield* standInRegistry, cache: { at: yield* Clock.currentTimeMillis, ttlMs: 300_000 }, parentID: "ses_parent" })
        const answering = yield* Effect.forkChild(call("await tools.webfetch({ url: 'x' }); 'never shown'", { runtime }))
        yield* Deferred.await(reached)
        yield* TestClock.adjust(270_000)
        expect(yield* Fiber.join(answering)).toMatch(/^\[still running: cont_\w+, at line 1 \(tools\.webfetch\)\. .*\]$/)
        }
      }).pipe(Effect.provide(TestClock.layer())),
    ), hangGuard("process-fixture"))

  test("at most eight cells run on: the ninth is cut and says why, the kernel kept; the list names each one's line, and a cancel stops one", () =>
    scenario(
      onHeldClock((held) => Effect.gen(function* () {
        let done = 0
        let hangs = 0
        const hang: Listed = { id: "hang", description: "Never answers", input: {}, execute: () => Effect.andThen(Effect.sync(() => void (hangs += 1)), Effect.never) }
        const count: Listed = { id: "count", description: "Counts", input: {}, execute: () => Effect.sync(() => ({ content: String(++done) })) }
        const { call } = yield* start({ waitMs: 200 }, { tools: [hang, count], registry: yield* standInRegistry })
        const hung = (code: string) =>
          Effect.suspend(() => {
            const before = hangs
            return outlasting(held, 200, () => hangs > before, call(code))
          })
        yield* call("const keep = () => 'closure kept'")
        const ids: Array<string> = []
        for (const _cell of Arr.makeBy(8, (index) => index)) ids.push(/still running: (cont_\w+)/.exec(yield* hung("1\nawait tools.hang({})\nawait tools.count({})"))?.[1] ?? "")
        expect(new Set(ids.filter((id) => id !== "")).size).toBe(8)
        const ninth = yield* hung("console.log('so far')\nawait tools.hang({})\nawait tools.count({})")
        expect(ninth).toContain("so far")
        expect(ninth).toContain("and 8 cells run on already, the most at once; it stopped in line 2 (tools.hang); line 3 did not run. Bindings kept;")
        expect(yield* call("keep()")).toBe("closure kept")
        const listed = `(await tools.handles.list()).filter((each) => each.id === "${ids[0]}").map((each) => [each.state, each.line, each.lines, each.call].join(" ")).join()`
        expect(yield* call(listed)).toBe("running 2 3 hang")
        expect(yield* call(`JSON.stringify(await tools.handles.cancel("${ids[0]}"))`)).toBe('{"cancelled":true,"stopped":"stopped in line 2 (tools.hang), which may have run in part; line 3 did not run"}')
        // One fewer runs once the worker heard the stop: the next cell may then.
        yield* untilEffect(Effect.map(hung("await tools.hang({})"), (answer) => answer.includes("[still running: cont_")))
        expect(done).toBe(0)
      })),
    ), hangGuard("process-fixture"))

  for (const engine of ["bun", "psychoscript"] as const)
  test(`on ${engine}, a running cell's status names the newest line of the call it waits on`, () =>
    scenario(
      Effect.gen(function* () {
        const waiting = yield* Deferred.make<void>()
        const watch: Listed = {
          id: "watch",
          description: "Watch a build",
          input: {},
          execute: (_input, context) =>
            context.progress({ output: "compiling 1/40\ncompiling 12/40\n" }).pipe(Effect.andThen(Deferred.completeWith(waiting, Effect.void)), Effect.andThen(Effect.never)),
        }
        const sent = yield* Queue.unbounded<{ readonly sessionID: string; readonly at: number; readonly ttlMs: number }>()
        const { call, synthetics } = yield* start({ waitMs: 1_000, engine }, { tools: [watch], registry: yield* standInRegistry, cache: { at: 0, ttlMs: 300_000 }, sent })
        const answering = yield* Effect.forkChild(call("await tools.watch({}); 'never shown'"))
        yield* Deferred.await(waiting)
        yield* TestClock.adjust(1_000)
        expect(yield* Fiber.join(answering)).toContain("at line 1 (tools.watch)")
        yield* Queue.offer(sent, { sessionID: "ses_1", at: 0, ttlMs: 300_000 })
        yield* TestClock.adjust(270_000)
        expect(synthetics.map((each) => each.text).join("\n")).toMatch(/\n- cell → cont_\w+ · running \S+ \S+ · last: compiling 12\/40/)
      }).pipe(Effect.provide(TestClock.layer())),
    ), hangGuard("process-fixture"))

  test("F1 law: a running cell's status names the newest line the shell it waits on wrote, read from the shell's output file", () =>
    scenario(
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>()
        const sent = yield* Queue.unbounded<{ readonly sessionID: string; readonly at: number; readonly ttlMs: number }>()
        const { announced, call, synthetics, work, shellCreated } = yield* start({ waitMs: 1_000, engine: "psychoscript" }, { registry: yield* standInRegistry, cache: { at: 0, ttlMs: 300_000 }, sent })
        const output = join(work, "sh_1.out")
        // The fork's shell tool: it creates the shell (its output to a file), reports no output as progress, and runs on.
        const runtime: Runtime = {
          tools: [{ name: "shell", description: "Run a command", input: {} }],
          call: (_name, input) =>
            Effect.gen(function* () {
              writeFileSync(output, "LASTLINE_C4B\n\n")
              const { command } = Schema.decodeUnknownSync(Schema.Struct({ command: Schema.String }))(input)
              yield* shellCreated({ id: "sh_1", command, file: output, metadata: { sessionID: "ses_1", callID: "call_1" }, time: { started: 0 } })
              yield* Deferred.succeed(reached, void 0)
              return yield* Effect.never
            }),
        }
        const answering = yield* Effect.forkChild(call("await tools.shell({ command: 'echo LASTLINE_C4B; sleep 642' }); 'never shown'", { runtime }))
        yield* Deferred.await(reached)
        yield* TestClock.adjust(1_000)
        expect(yield* Fiber.join(answering)).toContain("at line 1 (tools.shell)")
        yield* Queue.offer(sent, { sessionID: "ses_1", at: 0, ttlMs: 300_000 })
        yield* TestClock.adjust(270_000)
        yield* Queue.take(announced)
        expect(synthetics.map((each) => each.text).join("\n")).toMatch(/\n- cell → cont_\w+ · running \S+ \S+ · last: LASTLINE_C4B/)
      }).pipe(Effect.provide(TestClock.layer())),
    ), hangGuard("process-fixture"))

  test("law (row 5): a kept call that ignores interruption holds neither its stop, the next stop, nor the plugin's close past the grace", () =>
    scenario(
      onHeldClock((held) => Effect.gen(function* () {
        const hangStopped = yield* Deferred.make<void>()
        const runtime: Runtime = {
          tools: [
            { name: "stuck", description: "Never ends, and no stop reaches it", input: {} },
            { name: "hang", description: "Never answers", input: {} },
          ],
          call: (name) => {
            if (name === "stuck") return Effect.uninterruptible(Effect.never)
            return Effect.never.pipe(Effect.onInterrupt(() => Deferred.completeWith(hangStopped, Effect.void)))
          },
        }
        /** How much of the kernel's time `effect` took, in ms: each grace it comes to is spent. */
        const timed = (effect: Effect.Effect<unknown>) =>
          Effect.gen(function* () {
            const began = held.now()
            yield* spending(held, GRACE_MS, effect)
            return held.now() - began
          })
        const plugin = yield* Scope.make()
        const { call } = yield* start({ waitMs: 300, engine: "psychoscript" }, { registry: yield* standInRegistry }).pipe(Scope.provide(plugin))
        const handleOf = (tool: string) => Effect.map(call(`(await tools.${tool}({}).handle).id`, { runtime }), (answer) => /^h_\w+/.exec(answer)?.[0] ?? "")
        const stuck = yield* handleOf("stuck")
        const hang = yield* handleOf("hang")
        // The stuck call's stop is told first: the hung one's stop still comes, within the grace.
        expect(yield* call(`await tools.handles.cancel("${stuck}"); await tools.handles.cancel("${hang}"); "told"`, { runtime })).toBe("told")
        const next = yield* timed(Deferred.await(hangStopped))
        const closed = yield* timed(Scope.close(plugin, Exit.void))
        const within = (ms: number) => ms <= GRACE_MS + 1_500
        expect({ handles: [stuck, hang].every((id) => id.startsWith("h_")), next: within(next), closed: within(closed) }).toEqual({ handles: true, next: true, closed: true })
      })),
    ), hangGuard("process-fixture"))

  test("F2 law: each tools.handles call form the model reads (the handles' own words, a letter's) runs as written", () =>
    scenario(
      Effect.gen(function* () {
        const runtime: Runtime = { tools: [{ name: "hang", description: "Never answers", input: {} }], call: () => Effect.never }
        const { call } = yield* start({ waitMs: 300 }, { registry: yield* standInRegistry })
        const id = (yield* call("(await tools.hang({}).handle).id", { runtime })).split("\n")[0] ?? ""
        const words = yield* call("tools.list().filter((tool) => tool.id.startsWith('handles.')).map((tool) => tool.description).join('\\n')", { runtime })
        const letter = Handles.letterOf([{ id, kind: "call", disposition: "succeeded", at: 0, value: "x".repeat(Handles.VALUE_CHARS + 1) }]).text
        const forms = [...new Set([...`${words}\n${letter}`.matchAll(/tools\.handles\.\w+\([^)]*\)/g)].map((match) => match[0]))]
        expect(forms).toEqual([
          "tools.handles.get(id)",
          "tools.handles.get({ id })",
          "tools.handles.list()",
          "tools.handles.handle(id)",
          "tools.handles.cancel(id)",
          "tools.handles.cancel({ id })",
          "tools.handles.wait(id)",
          "tools.handles.wait({ id, ms })",
          `tools.handles.get("${id}")`,
        ])
        for (const form of forms) expect(yield* call(`const id = "${id}"; const ms = 10; typeof (await ${form})`, { runtime })).toBe("object")
      }),
    ), hangGuard("process-fixture"))

  test("law (b): an idle parent with two subagents running gets one combined status at its cache's margin, none earlier and none again that lifetime", () =>
    scenario(
      Effect.gen(function* () {
        const sent = yield* Queue.unbounded<{ readonly sessionID: string; readonly at: number; readonly ttlMs: number }>()
        const children: ReadonlyArray<RunningChild> = [
          { id: "ses_a", name: "implementor dock r1", waits: "waits on its shell", ranMs: 120_000 },
          { id: "ses_b", name: "verifier dock r1", waits: "working", ranMs: 60_000 },
        ]
        const { synthetics } = yield* start({}, { cache: { at: 0, ttlMs: 300_000 }, children, sent })
        const statuses = () => synthetics.filter((each) => each.sessionID === "ses_1").map((each) => each.text)
        // The parent's last request, then it goes idle while its children run (their own notes, if any, are the fork's).
        yield* Queue.offer(sent, { sessionID: "ses_1", at: 0, ttlMs: 300_000 })
        yield* TestClock.adjust(269_999)
        expect(statuses()).toEqual([])
        yield* TestClock.adjust(1)
        expect(statuses()).toEqual([[STATUS, "- subagent implementor dock r1 (ses_a) · waits on its shell · 2m 0s", "- subagent verifier dock r1 (ses_b) · working · 1m 0s"].join("\n")])
        // No request since: the lifetime it was for is spent, and nothing more is told.
        yield* TestClock.adjust(600_000)
        expect(statuses()).toHaveLength(1)
      }).pipe(Effect.provide(TestClock.layer())),
    ), hangGuard("process-fixture"))

  test("law (b): a request in between (a turn another message woke) puts the status off to that request's lifetime: never two in one", () =>
    scenario(
      Effect.gen(function* () {
        const sent = yield* Queue.unbounded<{ readonly sessionID: string; readonly at: number; readonly ttlMs: number }>()
        const children: ReadonlyArray<RunningChild> = [{ id: "ses_a", name: "implementor dock r1", waits: "waits on its shell", ranMs: 0 }]
        const { synthetics } = yield* start({}, { cache: { at: 0, ttlMs: 3_600_000 }, children, sent })
        const statuses = () => synthetics.filter((each) => each.sessionID === "ses_1")
        // An orchestrator's hour cache: due at 55 minutes; a turn at 40 minutes renews it.
        yield* Queue.offer(sent, { sessionID: "ses_1", at: 0, ttlMs: 3_600_000 })
        yield* TestClock.adjust(2_400_000)
        yield* Queue.offer(sent, { sessionID: "ses_1", at: 2_400_000, ttlMs: 3_600_000 })
        yield* TestClock.adjust(3_299_999)
        expect(statuses()).toEqual([])
        yield* TestClock.adjust(1)
        expect(statuses()).toHaveLength(1)
      }).pipe(Effect.provide(TestClock.layer())),
    ), hangGuard("process-fixture"))

  test("a cache whose warmth the cache mod's keep-warm decides (kept) gets no status for warmth: one mechanism, not two", () =>
    scenario(
      Effect.gen(function* () {
        const sent = yield* Queue.unbounded<{ readonly sessionID: string; readonly at: number; readonly ttlMs: number; readonly kept?: boolean }>()
        const children: ReadonlyArray<RunningChild> = [{ id: "ses_a", name: "implementor dock r1", waits: "waits on its shell", ranMs: 0 }]
        const { synthetics } = yield* start({}, { cache: { at: 0, ttlMs: 300_000 }, children, sent })
        const statuses = () => synthetics.filter((each) => each.sessionID === "ses_1")
        yield* Queue.offer(sent, { sessionID: "ses_1", at: 0, ttlMs: 300_000, kept: true })
        yield* TestClock.adjust(600_000)
        expect(statuses()).toEqual([])
        // A request told without it (no keep-warm, an older cache mod) is the status's again.
        yield* Queue.offer(sent, { sessionID: "ses_1", at: 600_000, ttlMs: 300_000 })
        yield* TestClock.adjust(270_000)
        expect(statuses()).toHaveLength(1)
      }).pipe(Effect.provide(TestClock.layer())),
    ), hangGuard("process-fixture"))

  test("a cell reaches every tool through it, subagent included, and a refusal throws", () =>
    scenario(
      Effect.gen(function* () {
        const calls: Array<[string, unknown]> = []
        const runtime: Runtime = {
          tools: [
            { name: "read", description: "Read a file", input: {} },
            { name: "subagent", description: "Start a subagent", input: {} },
          ],
          call: (name, input) =>
            Effect.suspend(() => {
              calls.push([name, input])
              return name === "read"
                ? Effect.fail(new Tool.Error({ message: "It is the Sabbath" }))
                : Effect.succeed({ output: { sessionID: "ses_child", status: "completed", output: "done" } })
            }),
        }
        const { call, fail } = yield* start({}, { tools: [readTool] })
        // The subagent tool's result reaches the cell as its handle (mods/kernel/worker/subagent-handle.ts).
        expect(yield* call("const h = await tools.subagent({ prompt: 'x' }); [h.sessionID, h.state]", { runtime })).toBe('[not kept across restarts: h (live)]\n[ "ses_child", "running" ]')
        expect(yield* call("tools.list().map((tool) => tool.id).join()", { runtime })).toBe("read,subagent,handles.get,handles.list,handles.cancel,handles.wait")
        expect(yield* fail("await tools.read({ path: 'a' })", { runtime })).toContain("It is the Sabbath")
        expect(calls).toEqual([
          ["subagent", { prompt: "x" }],
          ["read", { path: "a" }],
        ])
      }),
    ))

  // A cell that pulls new plugin code reloads the plugin under itself: the host
  // closes the old plugin's scope while that cell's call is still open.
  test("a call in flight when the plugin stops fails, naming why, instead of waiting forever", () =>
    scenario(
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>()
        const runtime: Runtime = {
          tools: [{ name: "shell", description: "Run a command", input: {} }],
          call: () => Deferred.completeWith(reached, Effect.void).pipe(Effect.andThen(Effect.never)),
        }
        const plugin = yield* Scope.make()
        const { fail } = yield* start({}, { tools: [readTool] }).pipe(Effect.provideService(Scope.Scope, plugin))
        const call = yield* Effect.forkChild(fail("await tools.shell({ command: 'git pull' })", { runtime }))
        yield* Deferred.await(reached)
        yield* Scope.close(plugin, Exit.void)
        expect(yield* Fiber.join(call)).toContain("reloaded or shut down its plugins")
      }),
    ))
})

describe("a folded namespace's tools", () => {
  const read: Reached = { name: "read", description: "Read a file. It reads.", input: { type: "object", properties: { path: { type: "string" } } } }
  const folded: ReadonlyArray<Reached> = [
    { name: "fal_upscale", description: "Upscale an image. It doubles the pixels.", input: { type: "object", properties: { url: { type: "string" } } } },
    { name: "fal_caption", description: "Caption an image. It writes one line.", input: { type: "object", properties: { url: { type: "string" } } } },
    { name: "lab_note", description: "Keep a lab note. It is filed.", input: {} },
  ]
  const tools = [read, ...folded]
  const inputText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
  const runtime: Runtime = { tools, call: (name, input) => Effect.succeed({ output: `ran ${name} ${inputText(input)}` }) }

  test("are one line per namespace in the description, and each is still callable as tools.<name>", () =>
    scenario(
      Effect.gen(function* () {
        const { call, request } = yield* start()
        const text = yield* request("ses_1", tools)
        expect(text).toContain("- tools.read(input: { path?: string }): Read a file.")
        expect(text).toContain("tools.fal_* (2 tools")
        expect(text).toContain("tools.lab_* (1 tool")
        expect(text).not.toContain("tools.fal_upscale")
        for (const tool of folded) expect(yield* call(`await tools.${tool.name}({ url: "u" })`, { runtime })).toBe(`ran ${tool.name} {"url":"u"}`)
      }),
    ))

  test("are each found by tools.docs(name)", () =>
    scenario(
      Effect.gen(function* () {
        const { call } = yield* start()
        for (const tool of folded) expect(yield* call(`tools.docs("${tool.name}").description`, { runtime })).toBe(tool.description)
      }),
    ))

  test("a folded set's and a newly folded namespace's tools are each one name on a line, callable and found by tools.docs", () =>
    scenario(
      Effect.gen(function* () {
        const unused: ReadonlyArray<Reached> = ["grep", "image", "leaf_review_plan", "opencode_session_rename"].map((name) => ({
          name,
          description: `The ${name} tool. It does one thing.`,
          input: { type: "object", properties: { url: { type: "string" } } },
        }))
        const all = [read, ...unused]
        const reached: Runtime = { tools: all, call: (name, input) => Effect.succeed({ output: `ran ${name} ${inputText(input)}` }) }
        const { call, request } = yield* start()
        const text = yield* request("ses_1", all)
        expect(text).toContain("tools.{grep} (seldom used, 1 tool")
        expect(text).toContain("tools.{image} (media, 1 tool")
        expect(text).toContain("tools.leaf_review_* (1 tool")
        expect(text).not.toContain("tools.grep(input")
        for (const tool of unused) {
          expect(yield* call(`await tools.${tool.name}({ url: "u" })`, { runtime: reached })).toBe(`ran ${tool.name} {"url":"u"}`)
          expect(yield* call(`tools.docs("${tool.name}").description`, { runtime: reached })).toBe(tool.description)
        }
        expect(yield* call("tools.docs.search('opencode session')[0].name", { runtime: reached })).toBe("opencode_session_rename")
      }),
    ))

  test("are each found by tools.docs.search, by their namespace and their words", () =>
    scenario(
      Effect.gen(function* () {
        const { call } = yield* start()
        expect(yield* call("tools.docs.search('fal').map((hit) => hit.name).sort().join()", { runtime })).toBe("fal_caption,fal_upscale")
        expect(yield* call("tools.docs.search('upscale image')[0].name", { runtime })).toBe("fal_upscale")
        expect(yield* call("tools.docs.search('lab note')[0].name", { runtime })).toBe("lab_note")
      }),
    ))
})

describe("a session's frozen description", () => {
  const read: Reached = { name: "read", description: "Read a file. It reads.", input: { type: "object", properties: { path: { type: "string" } } } }
  const browse: Reached = { name: "browse_snapshot", description: "Snapshot the page. It lists the elements.", input: { type: "object", properties: {} } }
  const kernel: Reached = { name: "kernel", description: "itself", input: {} }

  test("keeps its bytes when an MCP tool joins mid-session; the tool is callable, its docs readable, and told once", () =>
    scenario(
      Effect.gen(function* () {
        const { call, request, carried, synthetics } = yield* start()
        const first = yield* request("ses_1", [kernel, read])
        expect(first).toContain("- tools.read(input: { path?: string }): Read a file.")
        // The browse MCP server connects: the live description changes, the session's does not.
        const joined = [kernel, read, browse]
        expect(yield* request("ses_1", joined)).toBe(first)
        expect(yield* request("ses_1", joined)).toBe(first)
        expect(yield* request("ses_1", joined, "compaction")).toBe(first)
        // Told in the requests themselves, never by a message stored in the session (which would make a request of its own).
        expect((yield* carried("ses_1", joined))[0]).toContain("- tools.browse_snapshot: Snapshot the page.")
        expect(synthetics).toHaveLength(0)
        // The runtime reaches the live tools, so the new one runs, and its docs are there.
        const runtime: Runtime = { tools: joined, call: (name) => Effect.succeed({ output: `ran ${name}` }) }
        expect(yield* call("await tools.browse_snapshot({})", { runtime })).toBe("ran browse_snapshot")
        expect(yield* call("tools.docs('browse_snapshot').description", { runtime })).toBe("Snapshot the page. It lists the elements.")
        expect(yield* call("tools.docs.search('page').map((hit) => hit.name).join()", { runtime })).toBe("browse_snapshot")
      }),
    ))

  test("the request that finds a change carries the notice before the user's prompt, which stays last; every later one carries it there, byte for byte, also after a restart; nothing is stored in the session", () =>
    scenario(
      Effect.gen(function* () {
        const stored = new Map<string, Json>()
        const { request, carried, synthetics } = yield* start({}, {}, stored)
        yield* request("ses_1", [kernel, read])
        // A restart or an install adds a tool: the very first request after it already tells the model.
        const first = yield* carried("ses_1", [kernel, read, browse])
        expect(first).toHaveLength(2)
        expect(first[0]).toContain("- tools.browse_snapshot: Snapshot the page.")
        expect(first[1]).toBe("PROMPT")
        expect(yield* carried("ses_1", [kernel, read, browse])).toEqual(first)
        const restarted = yield* start({}, {}, stored)
        expect(yield* restarted.carried("ses_1", [kernel, read, browse])).toEqual(first)
        expect(synthetics).toHaveLength(0)
      }),
    ))

  test("a subagent freezes its own at its first request; a gone tool is told and its call throws", () =>
    scenario(
      Effect.gen(function* () {
        const { fail, request, carried } = yield* start()
        const parent = yield* request("ses_1", [kernel, read, browse])
        const child = yield* request("ses_child", [kernel, read])
        expect(child).not.toBe(parent)
        expect(child).not.toContain("browse_snapshot")
        expect(yield* request("ses_child", [kernel, read])).toBe(child)
        // browse disconnects: the parent keeps its text and is told; the child never had it.
        expect(yield* request("ses_1", [kernel, read])).toBe(parent)
        expect((yield* carried("ses_1", [kernel, read]))[0]).toContain("Gone (a call now throws):\n- tools.browse_snapshot")
        expect(yield* carried("ses_child", [kernel, read])).toEqual(["PROMPT"])
        const runtime: Runtime = { tools: [read], call: () => Effect.die("not called") }
        expect(yield* fail("await tools.browse_snapshot({})", { runtime })).toContain("tools.browse_snapshot is not a tool here")
      }),
    ))

  test("keeps the direct tools its first request offered: one that joins later is dropped and told, a new session gets it", () =>
    scenario(
      Effect.gen(function* () {
        const save: Reached = { name: "memory_save", description: "Save a note. It keeps it.", input: {} }
        const search: Reached = { name: "memory_search", description: "Search the notes. It ranks them.", input: {} }
        const forget: Reached = { name: "memory_forget", description: "Forget a note. It drops it.", input: {} }
        const stored = new Map<string, Json>()
        const { offer } = yield* start({}, {}, stored)
        // What a request offers, the notice it may carry aside.
        const offered = (request: { readonly kernel: string; readonly tools: ReadonlyArray<string> }) => ({ kernel: request.kernel, tools: request.tools })
        const first = offered(yield* offer("ses_1", [kernel, read, save, search]))
        expect(first.tools).toEqual(["kernel", "memory_save", "memory_search"])
        expect(first.kernel).not.toContain("tools.memory_")
        // memory_forget joins mid-session: the definitions stay as they were, byte for byte.
        const joined = [kernel, read, save, search, forget]
        expect(offered(yield* offer("ses_1", joined))).toEqual(first)
        expect((yield* offer("ses_1", joined)).carried[0]).toContain("- tools.memory_forget: Forget a note.")
        expect(offered(yield* offer("ses_1", joined, "compaction"))).toEqual(first)
        // A session that starts now is offered all three.
        expect((yield* offer("ses_2", joined)).tools).toEqual(["kernel", "memory_save", "memory_search", "memory_forget"])
        // A session frozen with none (the memory plugin came late) keeps none, across a restart too.
        const bare = offered(yield* offer("ses_3", [kernel, read]))
        const restarted = yield* start({}, {}, stored)
        expect(offered(yield* restarted.offer("ses_3", joined))).toEqual(bare)
        expect(offered(yield* restarted.offer("ses_1", joined))).toEqual(first)
      }),
    ))

  test("holds across a plugin restart and goes when the session is deleted", () =>
    scenario(
      Effect.gen(function* () {
        const stored = new Map<string, Json>()
        const before = yield* start({}, {}, stored)
        const first = yield* before.request("ses_1", [kernel, read])
        const after = yield* start({}, {}, stored)
        expect(yield* after.request("ses_1", [kernel, read, browse])).toBe(first)
        expect(stored.has("kernel-catalog:ses_1")).toBe(true)
        yield* after.call("1")
        yield* after.deleteSession("ses_1")
        expect(stored.has("kernel-catalog:ses_1")).toBe(false)
      }),
    ))
})

// ── kernel-never-stalls: no await of a call holds a root's turn past the hold ──

/** The most one await of a tool call holds a root's turn: the owner's "about 10 seconds". */
const HOLD_CAP_MS = 10_000
/** What a root calls from a cell, by name: each is held to the hold whatever it is (an MCP tool included). */
const ROOT_TOOLS = ["webfetch", "websearch", "read", "grep", "glob", "browse_open", "subagents", "job", "monitor", "message", "ask_user_async", "work", "pr", "image", "orchestrate", "linear_list_issues"]

describe("a root's cell and its tool calls (kernel-never-stalls)", () => {
  test("law K1: a root's foreground shell, and a wait on one, asks the shell tool what it was given, for its cell outlives its turn; a background start and an automation's command pass as written", () =>
    scenario(
      Effect.gen(function* () {
        const seen: Array<{ readonly timeout?: number; readonly ms?: number; readonly background?: boolean; readonly action?: string }> = []
        const runtime: Runtime = {
          tools: [{ name: "shell", description: "Run a command", input: {} }],
          call: (_name, input) =>
            Effect.sync(() => {
              seen.push(Schema.decodeUnknownSync(Schema.Struct({ timeout: Schema.optionalKey(Schema.Finite), ms: Schema.optionalKey(Schema.Finite), background: Schema.optionalKey(Schema.Boolean), action: Schema.optionalKey(Schema.String) }))(input))
              // The shell tool's answer for a command still running at its limit: its handle, moved to the background.
              return { output: { id: "sh_1", state: "running", runtimeMs: 0, output: "", next: 0, truncated: false, backgrounded: "limit" } }
            }),
        }
        const code = [
          "const first = await tools.shell({ command: 'sleep 600' })",
          "await tools.shell({ command: 'sleep 600', timeout: 600_000 })",
          "await tools.shell({ command: 'sleep 600', timeout: 0 })",
          "await tools.shell({ command: 'true', timeout: 2_000 })",
          "await first.wait()",
          "await first.wait(600_000)",
          "await tools.shell({ command: 'sleep 600', background: true })",
          "first.state",
        ].join("; ")
        for (const engine of ["bun", "psychoscript"] as const) {
          const { call } = yield* start({ engine })
          seen.length = 0
          expect(yield* call(code, { runtime })).toContain("running")
          expect(seen.map((input) => Option.getOrElse(Option.firstSomeOf([Option.fromUndefinedOr(input.timeout), Option.fromUndefinedOr(input.ms)]), () => "no limit"))).toEqual(["no limit", 600_000, 0, 2_000, 600_000, 600_000, "no limit"])
          // A limit would kill a background start (the fork's shell tool).
          expect(seen[6]).toEqual({ background: true })
          // An automation's cell has no session to wake: its command runs as written.
          seen.length = 0
          yield* call("await tools.shell({ command: 'sleep 600' }); 1", { runtime, automation: true })
          expect(seen[0]?.timeout).toBeUndefined()
        }
      }),
    ), hangGuard("process-fixture"))

  for (const engine of ["bun", "psychoscript"] as const)
  test(`law K2 on ${engine}: for every tool a root calls, an await of a call that never answers ends the turn within the hold, uncut, no handle of its own, and the kernel is kept`, () =>
    scenario(
      Effect.gen(function* () {
        const reached = yield* Deferred.make<true>()
        let started = 0
        const runtime: Runtime = {
          tools: ROOT_TOOLS.map((name) => ({ name, description: `${name}: never answers`, input: {} })),
          call: () => Effect.suspend(() => {
              started += 1
              if (started === ROOT_TOOLS.length) return Deferred.succeed(reached, true)
              return Effect.void
            }).pipe(Effect.andThen(Effect.never)),
        }
        const registry = yield* standInRegistry
        const { call } = yield* start({ engine }, { registry })
        yield* call("const keep = () => 'closure kept'", { runtime })
        const answering = yield* Effect.forkChild(call(`await Promise.allSettled([${ROOT_TOOLS.map((name) => `tools.${name}({})`).join(", ")}]); 'never shown'`, { runtime }))
        yield* Deferred.await(reached)
        yield* TestClock.adjust(HOLD_CAP_MS)
        expect(yield* Fiber.join(answering)).toMatch(/^\[still running: cont_\w+, at line 1 \(tools\.\w+\)\. .*\]$/)
        expect([...registry.readings.keys()].filter((id) => id.startsWith("h_"))).toEqual([])
        expect(yield* call("keep()", { runtime })).toBe("closure kept")
        // A call's handle is the cell's choice, at once.
        const chosen = yield* call("const fetching = await tools.webfetch({}).handle; [fetching.state, typeof fetching.refresh].join(' ')", { runtime })
        expect(chosen).toMatch(/^(\[not kept across restarts: fetching \(live\)\]\n)?running function(\n|$)/)
      }).pipe(Effect.provide(TestClock.layer())),
    ), hangGuard("process-fixture"))
})

// The engine chosen per session by its agent (the `engines` option): on one server, a session whose agent the map names
// runs on that engine (its worker, its description and input) and every other session on the default, Bun, offered
// what it was offered before the map existed, byte for byte. A session keeps the engine it took first; a subagent's
// follows its own agent. A map naming an unknown engine is refused at load with words.
//
// Luau is retired (engine.ts `RETIRED`): a config, a stored session or the environment that still names it does not
// stop the plugin, and runs nothing else unannounced. The session runs on the default and its first answer opens with
// one notice naming that Luau was retired and the engine it has now; its stored Luau bindings are named lost.
describe("the engine per session, by its agent", () => {
  const TOOLS: ReadonlyArray<Reached> = [
    { name: "read", description: "Read a file. More words.", input: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    { name: "memory_save", description: "Save a note.", input: {} },
  ]
  const decoded = (options: Readonly<Record<string, Json>>) => settled(Schema.decodeUnknownSync(Options)(options))
  const refusal = (options: Readonly<Record<string, Json>>) =>
    Effect.exit(start(options)).pipe(Effect.map(Exit.match({ onSuccess: () => "started", onFailure: (cause) => String(cause) })))
  /** What a cell sees of Proxy: psychoscript has none, Bun's is a function. */
  const PROXY = "typeof globalThis.Proxy"
  const RETIRED_ON_BUN = "[Luau was retired; this session's kernel now runs on Bun (TypeScript)]"

  test("retired law (a): a session stored on Luau runs on Bun, told once, its stored Luau bindings named lost and never restored", () =>
    scenario(
      Effect.gen(function* () {
        const kept = new Map<string, Json>([["kernel-engine:ses_luau", "luau"]])
        const { call, entries } = yield* start({}, { others: { ses_luau: {} } }, kept)
        entries.set("kernel:ses_luau", { engine: "luau", bindings: [{ name: "kept", value: { data: 5 } }] })
        expect(yield* call(`[${PROXY}, typeof kept].join(" ")`, { session: "ses_luau", agent: "luau" })).toBe(
          `${RETIRED_ON_BUN}\n[new kernel; 0 bindings restored, 1 lost: kept; kernel.bindings() lists what it holds]\nfunction undefined`,
        )
        expect(yield* call("1 + 1", { session: "ses_luau", agent: "luau" })).toBe("2")
        // The store still says Luau for it, as Luau wrote it; the notice given is remembered beside it.
        expect(kept.get("kernel-engine:ses_luau")).toBe("luau")
      }),
    ))

  // The installed pair before the retirement (00c95d0f) reads a session's engine from `kernel-engine:<session>` and its
  // Luau bindings from `kernel:<session>`: those two rows stay as Luau wrote them, byte for byte, whatever this head
  // runs in the session and however often it restarts, so a downgrade finds the session on Luau with its bindings.
  // What the session bound on Bun lives beside them, and the notice is told once over the restarts.
  test("retired law (d): a session stored on Luau keeps its Luau rows byte for byte over cells and restarts; its Bun bindings live beside them; told once", () =>
    scenario(
      Effect.gen(function* () {
        const LUAU_ROW: Json = { engine: "luau", bindings: [{ name: "lx", value: { data: 5 } }, { name: "ly", value: { data: "hello" } }] }
        const kept = new Map<string, Json>([["kernel-engine:ses_luau", "luau"]])
        const entries = new Map<string, Json>([["kernel:ses_luau", LUAU_ROW]])
        // The workers' files outlive each start, as the store does.
        const files = Option.some(yield* keptScratch)
        const bytes = () => [jsonText(kept.get("kernel-engine:ses_luau")), jsonText(entries.get("kernel:ses_luau"))]
        const before = bytes()
        const at = { session: "ses_luau", agent: "luau" }
        const first = yield* Effect.scoped(
          Effect.gen(function* () {
            const { call } = yield* start({}, { others: { ses_luau: {} } }, kept, entries, files)
            const answers = [yield* call("const onBun = 7; typeof lx", at), yield* call("onBun", at)]
            expect(bytes()).toEqual(before)
            return answers
          }),
        )
        expect(first).toEqual([`${RETIRED_ON_BUN}\n[new kernel; 0 bindings restored, 2 lost: lx, ly; kernel.bindings() lists what it holds]\nundefined`, "7"])
        // Two restarts: the Bun binding comes back, the notice never again, the Luau rows untouched.
        for (const _ of [1, 2])
          yield* Effect.scoped(
            Effect.gen(function* () {
              const { call } = yield* start({}, { others: { ses_luau: {} } }, kept, entries, files)
              const answer = yield* call("onBun + 1", at)
              expect(answer).not.toContain("Luau was retired")
              expect(answer).toEndWith("8")
            }),
          )
        expect(bytes()).toEqual(before)
        // Its Bun bindings live beside the Luau rows in the session's own file, not in the store.
        expect(storedKeys(entries, "ses_luau")).toEqual(["kernel:ses_luau"])
      }),
    ), hangGuard("process-fixture"))

  test("retired law (b): a config naming Luau loads, with or without its old worker; each session it names runs on Bun, told once", () =>
    scenario(
      Effect.gen(function* () {
        const others = { ses_luau: {}, ses_child: { parentID: "ses_1" } }
        const { call, offer } = yield* start({ engines: { luau: "luau" }, worker: ["/nonexistent/loop-probe-x"] }, { others })
        expect(yield* call(PROXY, { session: "ses_luau", agent: "luau" })).toBe(`${RETIRED_ON_BUN}\nfunction`)
        expect(yield* call(PROXY, { session: "ses_luau", agent: "luau" })).toBe("function")
        expect((yield* offer("ses_luau", TOOLS, "context", "luau")).kernel).toStartWith("Run TypeScript in a persistent kernel")
        // A session whose agent the map does not name is not told.
        expect(yield* call(PROXY)).toBe("function")
        const everyone = yield* start({ engine: "luau" }, { others })
        expect(yield* everyone.call("1 + 1")).toBe(`${RETIRED_ON_BUN}\n2`)
        expect(yield* everyone.call("1 + 1")).toBe("2")
        expect(yield* everyone.call("1 + 1", { session: "ses_child" })).toBe(`${RETIRED_ON_BUN}\n2`)
      }),
    ))

  test("retired law (c): with KERNEL_LUAU_WORKER set the plugin runs the default engine, with no notice", () => {
    const fixture = Bun.fileURLToPath(new URL("luau-env.fixture.ts", import.meta.url))
    const ran = localTestProcess.spawnSync(localTestProcess.execPath, [fixture], { env: { ...parentEnv, KERNEL_LUAU_WORKER: "/nonexistent/loop-probe-x" }, encoding: "utf8", timeout: 60_000 })
    expect({ status: ran.status, stdout: ran.stdout }).toEqual({ status: 0, stdout: "function\n" })
  }, hangGuard("process-fixture"))

  test("a session keeps the engine it took first: its agent switched later does not move it", () =>
    scenario(
      Effect.gen(function* () {
        const { call, offer } = yield* start({ engines: { scout: "psychoscript" } }, { others: { ses_p: {} } })
        expect(yield* call(PROXY, { session: "ses_p", agent: "scout" })).toBe("undefined")
        expect(yield* call(PROXY, { session: "ses_p" })).toBe("undefined")
        // A first request fixes it too: a Bun session called later under the psychoscript agent stays on Bun.
        yield* offer("ses_1", TOOLS)
        expect(yield* call(PROXY, { agent: "scout" })).toBe("function")
      }),
    ))

  test("a subagent's engine follows its own agent: the child of a Bun session, under the psychoscript agent, runs psychoscript", () =>
    scenario(
      Effect.gen(function* () {
        const { call } = yield* start({ engines: { scout: "psychoscript" } }, { others: { ses_child: { parentID: "ses_1" } } })
        expect(yield* call(PROXY)).toBe("function")
        expect(yield* call(PROXY, { session: "ses_child", agent: "scout" })).toBe("undefined")
      }),
    ))

  // psychoscript per agent (engine.ts `fix`): the session's engine is kept in the plugin's storage over restarts.
  const PSYCHO = { engines: { scout: "psychoscript" } }
  const psychoOthers = { ses_p: {}, ses_new: {} }

  test("psychoscript law (a): with scout on psychoscript, a session of another agent is Bun's, its text and input byte for byte", () =>
    scenario(
      Effect.gen(function* () {
        const before = yield* Effect.flatMap(start(), (plain) => plain.offer("ses_1", TOOLS))
        const mapped = yield* start(PSYCHO, { others: psychoOthers })
        expect(yield* mapped.offer("ses_1", TOOLS)).toEqual(before)
        expect(yield* mapped.call(PROXY)).toBe("function")
        expect(yield* mapped.call(PROXY, { session: "ses_p", agent: "scout" })).toBe("undefined")
        expect((yield* mapped.offer("ses_p", TOOLS, "context", "scout")).kernel).toBe(description({ ...decoded(PSYCHO), engine: "psychoscript" }, TOOLS))
      }),
    ))

  test("psychoscript law (b): a session keeps the engine it started on over a restart, though the option changed meanwhile", () =>
    scenario(
      Effect.gen(function* () {
        const kept = new Map<string, Json>()
        const before = yield* start(PSYCHO, { others: psychoOthers }, kept)
        expect(yield* before.call("const left = 7; " + PROXY, { session: "ses_p", agent: "scout" })).toBe("undefined")
        expect(yield* before.call(PROXY)).toBe("function")
        // The restart: the options no longer name scout, and the stored bindings come along.
        const after = yield* start({}, { others: psychoOthers }, kept)
        for (const [key, value] of before.entries) after.entries.set(key, value)
        expect(yield* after.call(`[${PROXY}, left].join(" ")`, { session: "ses_p", agent: "scout" })).toBe("undefined 7")
        // The Bun session stays Bun, and a new scout session takes the options as they are now.
        expect(yield* after.call(PROXY)).toBe("function")
        expect(yield* after.call(PROXY, { session: "ses_new", agent: "scout" })).toBe("function")
        // And the other way: a Bun session stays Bun when its agent is put on psychoscript.
        const again = yield* start(PSYCHO, { others: psychoOthers }, kept)
        expect(yield* again.call(PROXY, { session: "ses_new", agent: "scout" })).toBe("function")
      }),
    ))

  test("psychoscript law (c): a store the other engine wrote is not read: the kernel starts clean and the notice names each binding lost", () =>
    scenario(
      Effect.gen(function* () {
        const { call, entries } = yield* start(PSYCHO, { others: psychoOthers })
        // Bun's entry (no tag) under a session that starts on psychoscript, and psychoscript's under one on Bun.
        entries.set("kernel:ses_p", { bindings: [{ name: "kept", value: { $kernel: "clone", data: "AAAA" } }] })
        expect(yield* call(PROXY, { session: "ses_p", agent: "scout" })).toBe("[new kernel; 0 bindings restored, 1 lost: kept; kernel.bindings() lists what it holds]\nundefined")
        entries.set("kernel:ses_1", { engine: "psychoscript", bindings: [{ name: "held", value: { psychoscript: "0.17.0", session: "AAAA" } }] })
        expect(yield* call(PROXY)).toStartWith("[new kernel; 0 bindings restored, 1 lost: held")
        expect(yield* call(PROXY)).toBe("function")
      }),
    ))

  // The options every host installs (scripts/daily.ts `kernelEntry`, pinned there by daily.test): psychoscript for every
  // agent but `bun`. A session the store holds on Bun keeps Bun, its bindings and its Bun text, over the switch.
  const INSTALLED = { engine: "psychoscript", engines: { bun: "bun" } }
  const roles = { ses_bun: {}, ses_orchestrator: {}, ses_verifier: {}, ses_later: {}, ses_escape: {}, ses_sub: { parentID: "ses_bun" } }

  test("psychoscript for all (a): every agent's new session runs psychoscript, a role added later too, but bun's; a Bun root's new subagent runs psychoscript", () =>
    scenario(
      Effect.gen(function* () {
        const kept = new Map<string, Json>()
        const base = yield* start({}, { others: roles }, kept)
        expect(yield* base.call(`const held = 41; ${PROXY}`, { session: "ses_bun", agent: "orchestrator" })).toBe("function")
        const installed = yield* start(INSTALLED, { others: roles }, kept)
        for (const [key, value] of base.entries) installed.entries.set(key, value)
        // The stored Bun session: Bun, its binding restored, no notice.
        expect(yield* installed.call(`[${PROXY}, held + 1].join(" ")`, { session: "ses_bun", agent: "orchestrator" })).toBe("function 42")
        for (const [session, agent] of [["ses_orchestrator", "orchestrator"], ["ses_verifier", "verifier"], ["ses_later", "a-role-added-later"], ["ses_sub", "worker"]])
          expect(yield* installed.call(PROXY, { session, agent })).toBe("undefined")
        expect(yield* installed.call(PROXY, { session: "ses_escape", agent: "bun" })).toBe("function")
      }),
    ))

  test("psychoscript for all (b): each session reads its own engine's text with its tools, a stored Bun session whose agent no map names included", () =>
    scenario(
      Effect.gen(function* () {
        // The fallback alone, no `bun` agent: the stored Bun session must still read Bun's words for the tools.
        for (const options of [INSTALLED, { engine: "psychoscript" }]) {
          const kept = new Map<string, Json>([["kernel-engine:ses_bun", "bun"]])
          const { offer } = yield* start(options, { others: roles }, kept)
          const words = (engine: "bun" | "psychoscript", agent: string) => description({ ...decoded(options), engine, audience: audienceOf(agent) }, TOOLS.filter((tool) => tool.name !== "memory_save"))
          expect((yield* offer("ses_bun", TOOLS, "context", "orchestrator")).kernel).toBe(words("bun", "orchestrator"))
          for (const [session, agent] of [["ses_orchestrator", "orchestrator"], ["ses_verifier", "verifier"], ["ses_later", "a-role-added-later"]]) {
            const text = (yield* offer(session, TOOLS, "context", agent)).kernel
            expect(text).toBe(words("psychoscript", agent))
            expect(text).not.toContain("Bun process")
          }
        }
      }),
    ))

  test("psychoscript for all (c): a stored luau-agent session answers on the default, psychoscript, told once; its Luau rows untouched over cells and restarts", () =>
    scenario(
      Effect.gen(function* () {
        const LUAU_ROW: Json = { engine: "luau", bindings: [{ name: "lx", value: { data: 5 } }] }
        const kept = new Map<string, Json>([["kernel-engine:ses_luau", "luau"]])
        const entries = new Map<string, Json>([["kernel:ses_luau", LUAU_ROW]])
        // The workers' files outlive each start, as the store does.
        const files = Option.some(yield* keptScratch)
        const bytes = () => [jsonText(kept.get("kernel-engine:ses_luau")), jsonText(entries.get("kernel:ses_luau"))]
        const before = bytes()
        const at = { session: "ses_luau", agent: "luau" }
        const first = yield* Effect.scoped(
          Effect.gen(function* () {
            const { call } = yield* start(INSTALLED, { others: { ses_luau: {} } }, kept, entries, files)
            return [yield* call(`const moved = 7; [${PROXY}, typeof lx].join(" ")`, at), yield* call("moved", at)]
          }),
        )
        expect(first).toEqual(["[Luau was retired; this session's kernel now runs on psychoscript]\n[new kernel; 0 bindings restored, 1 lost: lx; kernel.bindings() lists what it holds]\nundefined undefined", "7"])
        expect(bytes()).toEqual(before)
        const again = yield* Effect.scoped(Effect.flatMap(start(INSTALLED, { others: { ses_luau: {} } }, kept, entries, files), ({ call }) => call(`[${PROXY}, moved + 1].join(" ")`, at)))
        expect(again).not.toContain("Luau was retired")
        expect(again).toEndWith("undefined 8")
        expect(bytes()).toEqual(before)
      }),
    ), hangGuard("process-fixture"))

  test("psychoscript law (d): a map naming an engine that is not one is refused at load, in words", () =>
    scenario(Effect.map(refusal({ engines: { scout: "psycho" } }), (refused) => expect(refused).toMatch(/invalid options: Expected "bun" \| "luau" \| "psychoscript"\s+at \["engines"\]\["scout"\]/))))

  test("a map naming an unknown engine is refused at load with words", () =>
    scenario(Effect.map(refusal({ engines: { luau: "lua" } }), (refused) => expect(refused).toMatch(/invalid options: Expected "bun" \| "luau" \| "psychoscript"\s+at \["engines"\]\["luau"\]/))))
})
