// @reads all
// @reads-reason computed read at cmd/kernel/server.test.ts: execute: (input: { readonly path: string }) => Effect.promise(() => Bun.file(input.path).text()
// The plugin seam: the composition root on a stand-in host, with the sessions
// in memory, the stored bindings in OpenCode's storage format over the
// stand-in's storage, and the workers live (the worker is this repo's own
// program, run in a scratch directory). It checks what
// OpenCode sees: the kernel tool's answers and errors, the storage entry, the
// runtime's description, the agents' rules and a deleted session's cleanup.
// tests/kernel.test.ts runs it in OpenCode.
import { describe, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Tool } from "@opencode/plugin/effect"
import { BunServices } from "@effect/platform-bun"
import { Array as Arr, Cause, Clock, Deferred, Effect, Exit, Fiber, Layer, Option, Path, Queue, Record as Rec, Schema, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import type { Json } from "@dotfiles/opencode-kernel/frame"
import { STATUS } from "@dotfiles/opencode-kernel/status"
import { HOLD_MS } from "@dotfiles/opencode-kernel/hold"
import { READY_MS } from "@dotfiles/opencode-kernel/limits"
import { GRACE_MS } from "@dotfiles/opencode-kernel/waiting"
import * as Handles from "@dotfiles/opencode-wake/handle"
import { Children } from "@dotfiles/opencode-kernel/service"
import type { RunningChild } from "@dotfiles/opencode-kernel/status"
import * as OpenCodeChildLifecycle from "@dotfiles/opencode-kernel/opencode/child-lifecycle"
import { CACHE_LEDGER } from "@dotfiles/opencode-cache/request-log"
import type { Reached, Rule } from "@dotfiles/opencode-kernel/tools"
import * as FileStoreFiles from "@dotfiles/opencode-kernel/filestore/files"
import * as MemorySessions from "@dotfiles/opencode-kernel/memory/sessions"
import * as OpenCodeCellTimes from "@dotfiles/opencode-kernel/opencode/cell-times"
import * as OpenCodeSnapshots from "@dotfiles/opencode-kernel/opencode/snapshots"
import { description, KernelInput, LuauKernelInput } from "@dotfiles/opencode-kernel/description"
import Kernel, { make, Options, snapshotsOf, workersOf } from "./server.ts"
import { hangGuard } from "../../tests/hang-guard.ts"

/** The session's directory: a scratch directory of the scenario's own, removed when its scope closes. */
const scratchWork = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "kernel-plugin-"))),
  (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
)

type Host = Parameters<(typeof Kernel)["effect"]>[0]

/** The kernel tool as the host's editor receives it: only what the tests read. */
interface Added {
  readonly name: string
  readonly execute: (input: { code: string; reset?: boolean }, context: unknown) => Effect.Effect<{ readonly content: string | ReadonlyArray<Tool.Content> }, Tool.Error>
  readonly options?: {
    readonly runtime?: { readonly describe: (tools: ReadonlyArray<Reached>) => string; readonly direct?: ReadonlyArray<string> }
  }
}

/** The agent's other tools while the kernel is its runtime. */
interface Runtime {
  readonly tools: ReadonlyArray<Reached>
  readonly call: (name: string, input: unknown) => Effect.Effect<{ readonly output?: unknown }, Tool.Error>
}

/** A registered tool, shaped as the registry lists it. */
interface Listed {
  readonly id: string
  readonly description: string
  readonly input: unknown
  readonly execute: (input: never, context: { readonly progress: (update: Readonly<Record<string, string>>) => Effect.Effect<void> }) => Effect.Effect<{ readonly content: string }, Tool.Error>
}

/** The outside systems' state for one test. */
/** How a call of the kernel tool is made: a reset, the runtime it is, and whether an automation makes it. */
interface Extra {
  readonly reset?: boolean
  /** The session and agent that call: ses_1 under build when left out. */
  readonly session?: string
  readonly agent?: string
  readonly runtime?: Runtime
  readonly automation?: boolean
}

interface World {
  readonly tools?: ReadonlyArray<Listed>
  /** The host knows no session, so none can be read. */
  readonly noSessions?: boolean
  /** Sessions beside ses_1, each with its parent when it is a subagent's. */
  readonly others?: Readonly<Record<string, { readonly parentID?: string }>>
  /** ses_1's parent: ses_1 is a subagent's session, whose cell is held to its whole wait (hold.ts). */
  readonly parentID?: string
  /** The wakes' handle registry (HANDLES), stood in; without it no RPC answers. */
  readonly registry?: Registry
  /** The cache mod's clock of ses_1's newest request (its CACHE_LEDGER `clock`), stood in; without it none is known. */
  readonly cache?: { readonly at: number; readonly ttlMs: number }
  /** ses_1's subagents still at work, as the host's children say (cmd/kernel/children.ts), stood in. */
  readonly children?: ReadonlyArray<RunningChild>
  /** The cache mod's `sent` events, each a request as it goes out; without it none comes. */
  readonly sent?: Queue.Queue<{ readonly sessionID: string; readonly at: number; readonly ttlMs: number }>
}

/** A handle's reading, as the wakes' registry answers `get` (mods/wake/handle.ts `Reading`). */
type Reading = { readonly state: "open" } | { readonly state: "cancelled" } | { readonly state: "settled"; readonly disposition: string; readonly value?: Json }

/** The wakes' handle registry stood in: what the kernel opened, settled and was told to cancel, as `get` reads it. */
interface Registry {
  readonly readings: Map<string, Reading>
  readonly client: object
}

const standInRegistry = Effect.gen(function* () {
  const readings = new Map<string, Reading>()
  const cancels = yield* Queue.unbounded<{ readonly ids: ReadonlyArray<string> }>()
  const reading = (id: string) => Option.fromUndefinedOr(readings.get(id))
  const client = {
    open: (ask: { readonly id: string }) => Effect.sync(() => void readings.set(ask.id, { state: "open" })).pipe(Effect.as({ opened: true })),
    settle: (ask: { readonly id: string; readonly outcome: string; readonly value?: Json }) =>
      Effect.sync(() => {
        const value = Option.match(Option.fromUndefinedOr(ask.value), { onNone: () => ({}), onSome: (kept) => ({ value: kept }) })
        if (Option.exists(reading(ask.id), (each) => each.state === "open")) readings.set(ask.id, { state: "settled", disposition: ask.outcome, ...value })
        return { settled: true }
      }),
    get: (ask: { readonly id: string }) => Effect.sync(() => Option.getOrElse(reading(ask.id), () => ({ state: "unknown" }))),
    list: () => Effect.sync(() => ({ handles: [...readings].map(([id, reading]) => ({ id, state: reading.state })) })),
    cancel: (ask: { readonly id: string }) =>
      Effect.sync(() => void readings.set(ask.id, { state: "cancelled" })).pipe(Effect.andThen(Queue.offer(cancels, { ids: [ask.id] })), Effect.as({ cancelled: true })),
    events: { subscribe: () => Stream.fromQueue(cancels) },
  }
  return { readings, client } satisfies Registry
})

/**
 * The plugin started on a stand-in host: the kernel tool it added, a call of
 * it, the storage's entries, the build agent's rules, and a way to delete a
 * session.
 */
const start = (options: Record<string, unknown> = {}, world: World = {}, stored: Map<string, Json> = new Map()) =>
  Effect.gen(function* () {
    const work = yield* scratchWork
    const entries = new Map<string, Json>()
    const times = new Map<string, Json>()
    const hooks = new Map<string, Array<(event: RequestEvent) => Effect.Effect<void>>>()
    const synthetics: Array<{ readonly sessionID: string; readonly text: string; readonly resume?: boolean }> = []
    const announced = yield* Queue.unbounded<void>()
    const dropped = yield* Queue.unbounded<string>()
    const deletions = yield* Queue.unbounded<{ readonly type: "session.deleted"; readonly data: { readonly sessionID: string } }>()
    const shellsCreated = yield* Queue.unbounded<{ readonly type: "shell.created"; readonly data: { readonly info: ShellInfo } }>()
    const agentRules: Array<Rule> = []
    let added: Added | undefined
    const host = {
      options,
      location: { directory: work },
      rpc: Object.assign(
        (definition: { readonly id: string }) => {
          if (definition.id === CACHE_LEDGER.id)
            return {
              clock: () => Effect.succeed(Option.getOrElse(Option.fromUndefinedOr(world.cache), () => ({}))),
              events: { subscribe: () => Option.match(Option.fromUndefinedOr(world.sent), { onNone: () => Stream.never, onSome: (sent) => Stream.fromQueue(sent) }) },
            }
          return Option.getOrThrow(Option.map(Option.fromUndefinedOr(world.registry), (registry) => registry.client))
        },
        { register: () => Effect.succeed({ events: { emit: () => Effect.void }, dispose: Effect.void }) },
      ),
      tool: {
        list: () => Effect.succeed([...(world.tools ?? []), { id: "kernel", description: "itself", input: {}, execute: () => Effect.die("not called") }]),
        transform: (callback: (editor: { add: (tool: Added) => void }) => void) =>
          Effect.sync(() => {
            // The plugin adds the subagents tool beside the kernel; the tests call the kernel.
            callback({ add: (tool) => void (tool.name === "kernel" && (added = tool)) })
            return { dispose: Effect.void }
          }),
      },
      agent: {
        transform: (callback: (editor: unknown) => void) =>
          Effect.sync(() => {
            const agent = { id: "build", permissions: agentRules }
            callback({ list: () => [agent], update: (_id: string, update: (item: typeof agent) => void) => update(agent) })
            return { dispose: Effect.void }
          }),
      },
      event: { subscribe: (input?: { types?: ReadonlyArray<string> }) => {
        if (input?.types?.length === 1 && input.types[0] === "session.deleted") return Stream.fromQueue(deletions)
        if (input?.types?.length === 1 && input.types[0] === "shell.created") return Stream.fromQueue(shellsCreated)
        return Stream.never
      } },
      // The plugin's own storage, where the frozen descriptions live.
      storage: {
        get: (key: string) => Effect.sync(() => stored.get(key)),
        set: (key: string, value: Json) => Effect.sync(() => void stored.set(key, JSON.parse(JSON.stringify(value)))),
        remove: (key: string) => Effect.sync(() => void stored.delete(key)),
      },
      session: {
        hook: (name: string, callback: (event: RequestEvent) => Effect.Effect<void>) =>
          Effect.sync(() => {
            hooks.set(name, [...(hooks.get(name) ?? []), callback])
            return { dispose: Effect.void }
          }),
        synthetic: (input: { readonly sessionID: string; readonly text: string; readonly resume?: boolean }) =>
          Effect.sync(() => void synthetics.push(input)).pipe(Effect.andThen(Queue.offer(announced, undefined))),
      },
    } as unknown as Host
    // The host's storage: JSON in, JSON out; a removal is reported once it is done.
    const snapshotStore: OpenCodeSnapshots.Store = {
      get: (key) => Effect.sync(() => entries.get(key)),
      set: (key, value) => Effect.sync(() => void entries.set(key, JSON.parse(JSON.stringify(value)))),
      remove: (key) => Effect.sync(() => void entries.delete(key)).pipe(Effect.andThen(Queue.offer(dropped, key))),
    }
    yield* make((_ctx, decoded) =>
      Layer.mergeAll(
        // The plugin's own workers and stored bindings, each session's on its engine (the `engines` option).
        workersOf(decoded),
        snapshotsOf(snapshotStore, decoded),
        MemorySessions.layer({ sessions: world.noSessions ? {} : { ses_1: { directory: work, ...Option.match(Option.fromUndefinedOr(world.parentID), { onNone: () => ({}), onSome: (parentID) => ({ parentID }) }) }, ...Rec.map(Option.getOrElse(Option.fromUndefinedOr(world.others), () => ({})), (other) => ({ directory: work, ...other })) }, agents: {} }),
        FileStoreFiles.layer,
        // The cells' times in a store of their own; cmd/kernel/cell-time.sim.test.ts checks them and their notice.
        OpenCodeCellTimes.layer({
          get: (key) => Effect.sync(() => times.get(key)),
          set: (key, value) => Effect.sync(() => void times.set(key, value)),
          remove: (key) => Effect.sync(() => void times.delete(key)),
        }),
        OpenCodeCellTimes.notices({ parentOf: () => Effect.succeedNone, tell: () => Effect.void }),
        // The Luau workers spawn their processes through the platform's spawner, as the host gives it.
      ).pipe(Layer.provide(BunServices.layer)),
      OpenCodeChildLifecycle.eventsOf,
      () => Layer.succeed(Children, Children.of({ running: (session) => Effect.succeed(Arr.filter(world.children ?? [], () => session === "ses_1")) })),
    ).effect(host)
    expect(added).toBeDefined()
    const tool = added

    /** The kernel tool's answer to `code` in session ses_1: its text, or the error's message. */
    const run = (code: string, extra: Extra = {}) =>
      Effect.suspend(() =>
        tool === undefined
          ? Effect.die("the kernel tool was not added")
          : tool.execute(
              { code, ...(extra.reset ? { reset: true } : {}) },
              {
                sessionID: Option.getOrElse(Option.fromUndefinedOr(extra.session), () => "ses_1"),
                agent: Option.getOrElse(Option.fromUndefinedOr(extra.agent), () => "build"),
                messageID: "msg_1",
                id: "call_1",
                progress: () => Effect.void,
                ...(extra.runtime === undefined ? {} : { runtime: extra.runtime }),
                ...Option.match(Option.liftPredicate(extra, (made) => made.automation === true), { onNone: () => ({}), onSome: () => ({ automation: { id: "aut_1" } }) }),
              },
            ),
      )
    /** The answer's content parts: a string answer is one text part. */
    const parts = (code: string, extra: Extra = {}) =>
      run(code, extra).pipe(
        Effect.map((result): ReadonlyArray<Tool.Content> => (typeof result.content === "string" ? [{ type: "text", text: result.content }] : result.content)),
      )
    /** The answer's text: its text parts joined. */
    const call = (code: string, extra: Extra = {}) =>
      parts(code, extra).pipe(Effect.map((content) => content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")))
    const fail = (code: string, extra: { readonly runtime?: Runtime } = {}) =>
      Effect.flip(run(code, extra)).pipe(Effect.map((error) => error.message))
    const deleteSession = (sessionID: string) =>
      Queue.offer(deletions, { type: "session.deleted", data: { sessionID } }).pipe(Effect.andThen(Queue.take(dropped)))
    /**
     * One model request of `sessionID` (a primary one, or a compaction) as the fork makes it: the
     * runtime describes `tools`, then the request hooks see the kernel's definition; the description
     * the request offers.
     */
    const request = (sessionID: string, tools: ReadonlyArray<Reached>, hook: "context" | "compaction" = "context") =>
      offer(sessionID, tools, hook).pipe(Effect.map((offered) => offered.kernel))
    /** The messages a request carries, its conversation being one user prompt ("PROMPT"): the tools-changed notice of the request that finds a change goes before it. */
    const carried = (sessionID: string, tools: ReadonlyArray<Reached>) => offer(sessionID, tools).pipe(Effect.map((offered) => offered.carried))
    /**
     * The same request, with the definitions the fork offers beside the kernel: each of `tools`
     * the runtime names direct. The kernel's description and the names of every tool it offers.
     */
    const offer = (sessionID: string, tools: ReadonlyArray<Reached>, hook: "context" | "compaction" = "context", agent = "build") =>
      Effect.gen(function* () {
        const runtime = tool?.options?.runtime
        const live = runtime?.describe(tools)
        if (live === undefined) return yield* Effect.die("the kernel is not the runtime")
        const direct = tools.filter((item) => runtime?.direct?.includes(item.name))
        const event: RequestEvent = {
          sessionID,
          agent,
          tools: { kernel: { description: live, input: Schema.toJsonSchemaDocument(KernelInput).schema }, ...Object.fromEntries(direct.map((item) => [item.name, { description: item.description, input: item.input }])) },
          messages: [{ role: "user", content: [{ type: "text", text: "PROMPT" }] }],
        }
        for (const callback of hooks.get(hook) ?? []) yield* callback(event)
        return { kernel: event.tools.kernel!.description, input: schemaText(event.tools.kernel!.input), tools: Object.keys(event.tools), carried: event.messages.map((message) => message.content.map((part) => part.text).join("")) }
      })
    /** The host creates a shell: its `shell.created`. */
    const shellCreated = (info: ShellInfo) => Queue.offer(shellsCreated, { type: "shell.created", data: { info } })
    return { call, parts, fail, entries, agentRules, tool, deleteSession, request, offer, carried, synthetics, announced, work, shellCreated }
  })

/** A shell as the host's `shell.created` carries it, as much as the kernel reads. */
interface ShellInfo {
  readonly id: string
  readonly command: string
  readonly file: string
  readonly metadata: { readonly sessionID: string; readonly callID: string }
  readonly time: { readonly started: number }
}

/** A request hook's event, as much of it as the kernel reads. */
interface RequestEvent {
  readonly sessionID: string
  readonly agent: string
  readonly tools: Record<string, { description: string; input: unknown }>
  readonly messages: Array<{ readonly role: string; readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }> }>
}

const schemaText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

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

const names = (entry: Json | undefined) =>
  Schema.decodeUnknownSync(OpenCodeSnapshots.Stored)(entry).bindings.map((binding) => binding.name)

describe("the kernel tool", () => {
  test("keeps state across calls in the session's storage entry, and reset clears both", () =>
    scenario(
      Effect.gen(function* () {
        const { call, fail, entries } = yield* start()
        yield* call("let x = 1")
        expect(yield* call("x + 1")).toBe("2")
        expect(names(entries.get("kernel:ses_1"))).toEqual(["x"])
        expect(yield* call("typeof x", { reset: true })).toBe("[kernel reset]\nundefined")
        expect(entries.get("kernel:ses_1")).toEqual({ bindings: [] })
        expect(yield* fail("x")).toContain("ReferenceError")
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

  test("kills a runaway cell at the time limit; the next call restores", () =>
    scenario(
      Effect.gen(function* () {
        const { call, fail } = yield* start({ timeoutMs: 300 })
        yield* call("let before = 1")
        expect(yield* fail("while (true) {}")).toContain("0.3 s of compute")
        expect(yield* call("before")).toBe("1")
      }),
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

  test("drops a deleted session's worker and its stored bindings", () =>
    scenario(
      Effect.gen(function* () {
        const { call, entries, deleteSession } = yield* start()
        yield* call("let gone = 1")
        expect(entries.has("kernel:ses_1")).toBe(true)
        expect(yield* deleteSession("ses_1")).toBe("kernel:ses_1")
        expect(entries.has("kernel:ses_1")).toBe(false)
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
      Effect.gen(function* () {
        const runtime: Runtime = {
          tools: [{ name: "slow", description: "Takes 400 ms", input: {} }],
          call: () => Effect.sleep("400 millis").pipe(Effect.as({ output: "done" })),
        }
        const { call, fail } = yield* start({ waitMs: 100, atBound: "interrupt" })
        expect(yield* call("await tools.slow({})", { runtime, automation: true })).toBe("done")
        // A session's call is given back at its hold, here the cell's whole wait; with no registry to keep it, it is stopped.
        const stopped = yield* fail("const before = 1; await tools.slow({}); 'never shown'", { runtime })
        expect(stopped).toContain("tools.slow was stopped at its hold (100 ms): no handle registry could keep it, so it may have run, and nothing will wake for it")
        expect(stopped).not.toContain("never shown")
        expect(stopped).not.toContain("[cut:")
        // The kernel was kept: the cell's bindings are there for the next call.
        expect(yield* call("before", { runtime })).toBe("1")
      }),
    ), hangGuard("process-fixture"))

  test("law: any tool's call that outlasts the bound is a handle at the bound; it runs on and settles with its value, and a later cell waits for one and cancels another", () =>
    scenario(
      Effect.gen(function* () {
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
        /** The handle the cut answer names for `tool`. */
        const handleIn = (answer: string, tool: string) =>
          Option.flatMap(Option.fromNullishOr(new RegExp(`${tool} → (h_\\w+)`).exec(answer)), (match) => Option.fromUndefinedOr(match[1]))
        const { call, fail } = yield* start({ waitMs: 300 }, { registry })
        // Awaited past its hold, the call throws StillRunning, and the answer names its handle.
        const cut = yield* fail("await tools.webfetch({ url: 'x' }); 'never shown'", { runtime })
        expect(cut).toMatch(/\[still running, each a handle whose end wakes this session: webfetch → h_\w+\]/)
        const fetched = Option.getOrElse(handleIn(cut, "webfetch"), () => "")
        expect(registry.readings.get(fetched)).toEqual({ state: "open" })
        // The page arrives; the next cell waits until its handle is settled with the call's own value.
        expect(yield* call(`await tools.release({}); JSON.stringify(await tools.handles.wait({ id: "${fetched}" }))`, { runtime })).toBe('{"state":"settled","disposition":"succeeded","value":"the page"}')
        const hung = Option.getOrElse(handleIn(yield* fail("await tools.hang({})", { runtime }), "hang"), () => "")
        expect(yield* call(`JSON.stringify(await tools.handles.cancel({ id: "${hung}" }))`, { runtime })).toBe('{"cancelled":true}')
        expect(yield* call(`JSON.stringify(await tools.handles.get({ id: "${hung}" }))`, { runtime })).toBe('{"state":"cancelled"}')
        expect(stopped).toBe(1)
      }),
    ), hangGuard("process-fixture"))

  test("law: a call that never answers holds no cell past the bound, with or without the registry", () =>
    scenario(
      Effect.gen(function* () {
        const runtime: Runtime = {
          tools: [{ name: "orchestrate", description: "Land a unit", input: {} }],
          call: () => Effect.never,
        }
        const kept = yield* start({ waitMs: 100 }, { registry: yield* standInRegistry })
        const answered = yield* kept.fail("await tools.orchestrate({ action: 'land' })", { runtime }).pipe(Effect.timeoutOption("5 seconds"))
        expect(Option.getOrElse(answered, () => "held")).toMatch(/\[still running, each a handle whose end wakes this session: orchestrate → h_\w+\]/)
        const alone = yield* start({ waitMs: 100 })
        const stopped = yield* alone.fail("await tools.orchestrate({ action: 'land' })", { runtime }).pipe(Effect.timeoutOption("5 seconds"))
        expect(Option.getOrElse(stopped, () => "held")).toContain("tools.orchestrate was stopped at its hold (100 ms): no handle registry could keep it, so it may have run, and nothing will wake for it")
      }),
    ), hangGuard("process-fixture"))

  test("law: a subagent's cell still waiting at 270 s of a five-minute cache answers with its calls' status, each kept running as a handle", () =>
    scenario(
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>()
        const runtime: Runtime = {
          tools: [{ name: "webfetch", description: "Fetch a page", input: {} }],
          call: () => Deferred.completeWith(reached, Effect.void).pipe(Effect.andThen(Effect.never)),
        }
        // A subagent's call is held to its cell's whole wait, so the status comes first; a root's is never cut for it (law (a)).
        const { call } = yield* start({ waitMs: 600_000 }, { registry: yield* standInRegistry, cache: { at: 0, ttlMs: 300_000 }, parentID: "ses_parent" })
        const answering = yield* Effect.forkChild(call("await tools.webfetch({ url: 'x' }); 'never shown'", { runtime }))
        yield* Deferred.await(reached)
        yield* TestClock.adjust(270_000)
        const answer = yield* Fiber.join(answering)
        expect(answer).toContain("[cut: this session's prompt cache neared the end of its lifetime while its calls ran;")
        expect(answer).toMatch(new RegExp(`${RegExp.escape(STATUS)}\\n- webfetch → h_\\w+ · running 4m 30s`))
      }).pipe(Effect.provide(TestClock.layer())),
    ), hangGuard("process-fixture"))

  test("a call's status names its newest line of output, as its tool's progress reports it", () =>
    scenario(
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>()
        const watch: Listed = {
          id: "watch",
          description: "Watch a build",
          input: {},
          execute: (_input, context) =>
            context.progress({ output: "compiling 1/40\ncompiling 12/40\n" }).pipe(Effect.andThen(Deferred.completeWith(reached, Effect.void)), Effect.andThen(Effect.never)),
        }
        // A subagent's call is held to its cell's whole wait, so its status comes first.
        const { call } = yield* start({ waitMs: 600_000 }, { tools: [watch], registry: yield* standInRegistry, cache: { at: 0, ttlMs: 300_000 }, parentID: "ses_parent" })
        const answering = yield* Effect.forkChild(call("await tools.watch({}); 'never shown'"))
        yield* Deferred.await(reached)
        yield* TestClock.adjust(270_000)
        expect(yield* Fiber.join(answering)).toMatch(/\n- watch → h_\w+ · running 4m 30s · last: compiling 12\/40/)
      }).pipe(Effect.provide(TestClock.layer())),
    ), hangGuard("process-fixture"))

  test("F1 law: a kept shell call's status names the newest line its shell wrote, read from the shell's output file", () =>
    scenario(
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>()
        // A subagent's shell is held to its cell's whole wait, so its status comes first; a root's is never cut for it (law (a)).
        const { call, work, shellCreated } = yield* start({ waitMs: 600_000 }, { registry: yield* standInRegistry, cache: { at: 0, ttlMs: 300_000 }, parentID: "ses_parent" })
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
        yield* TestClock.adjust(270_000)
        expect(yield* Fiber.join(answering)).toMatch(/\n- shell → h_\w+ · running 4m 30s · last: LASTLINE_C4B/)
      }).pipe(Effect.provide(TestClock.layer())),
    ), hangGuard("process-fixture"))

  test("law (row 5): a kept call that ignores interruption holds neither its stop, the next stop, nor the plugin's close past the grace", () =>
    scenario(
      Effect.gen(function* () {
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
        /** The handle the answer names for `tool`. */
        const handleIn = (answer: string, tool: string) =>
          Option.getOrElse(Option.flatMap(Option.fromNullishOr(new RegExp(`${tool} → (h_\\w+)`).exec(answer)), (match) => Option.fromUndefinedOr(match[1])), () => "")
        /** How long `effect` took, in ms, run apart so a hang shows as none past 5 s instead of holding the test. */
        const timed = (effect: Effect.Effect<unknown>) =>
          Effect.gen(function* () {
            const began = yield* Clock.currentTimeMillis
            const ended = yield* Effect.forkDetach(effect).pipe(Effect.flatMap((running) => Fiber.await(running).pipe(Effect.timeoutOption(5_000))))
            const now = yield* Clock.currentTimeMillis
            return Option.map(ended, () => now - began)
          })
        const plugin = yield* Scope.make()
        const { call, fail } = yield* start({ waitMs: 300 }, { registry: yield* standInRegistry }).pipe(Scope.provide(plugin))
        const stuck = handleIn(yield* fail("await tools.stuck({})", { runtime }), "stuck")
        const hang = handleIn(yield* fail("await tools.hang({})", { runtime }), "hang")
        // The stuck call's stop is told first: the hung one's stop still comes, within the grace.
        expect(yield* call(`await tools.handles.cancel("${stuck}"); await tools.handles.cancel("${hang}"); "told"`, { runtime })).toBe("told")
        const next = yield* timed(Deferred.await(hangStopped))
        const closed = yield* timed(Scope.close(plugin, Exit.void))
        const within = (took: Option.Option<number>) => Option.exists(took, (ms) => ms <= GRACE_MS + 1_500)
        expect({ handles: [stuck, hang].every((id) => id.startsWith("h_")), next: within(next), closed: within(closed) }).toEqual({ handles: true, next: true, closed: true })
      }),
    ), hangGuard("process-fixture"))

  test("law (a): at the shipped settings a root's cell is never cut when its session's status comes due: each shell call answers at its hold", () =>
    scenario(
      Effect.gen(function* () {
        const reached = yield* Queue.unbounded<number>()
        // The fork's shell tool keeps the limit it is given: a foreground command still running at it answers its running handle.
        const runtime: Runtime = {
          tools: [{ name: "shell", description: "Run a command", input: {} }],
          call: (_name, input) =>
            Effect.gen(function* () {
              const { timeout } = Schema.decodeUnknownSync(Schema.Struct({ timeout: Schema.Number }))(input)
              yield* Queue.offer(reached, timeout)
              return yield* Effect.succeed({ output: { id: "sh_1", state: "running", runtimeMs: timeout, output: "", next: 0, truncated: false, backgrounded: "limit" } }).pipe(Effect.delay(timeout))
            }),
        }
        // The status is due 5 s into the cell (its cache started 265 s before), and the cell runs two 10-minute commands.
        const { call } = yield* start({}, { registry: yield* standInRegistry, cache: { at: -265_000, ttlMs: 300_000 } })
        const answering = yield* Effect.forkChild(call("await tools.shell({ command: 'sleep 600' }); await tools.shell({ command: 'sleep 600' }); 'given back'", { runtime }))
        // Each command as the cell runs it, and the clock to its limit; a cell that answers before the second shows its answer.
        const holds: Array<number> = []
        for (const _command of [1, 2]) {
          const next = yield* Queue.take(reached).pipe(Effect.map(Option.some), Effect.raceFirst(Fiber.await(answering).pipe(Effect.as(Option.none<number>()))))
          if (Option.isNone(next)) break
          holds.push(next.value)
          yield* TestClock.adjust(next.value)
        }
        expect({ holds, answer: yield* Fiber.join(answering) }).toEqual({ holds: [HOLD_MS, HOLD_MS], answer: "given back" })
      }).pipe(Effect.provide(TestClock.layer())),
    ), hangGuard("process-fixture"))

  test("F2 law: each tools.handles call form the model reads (the handles' own words, a letter's) runs as written", () =>
    scenario(
      Effect.gen(function* () {
        const runtime: Runtime = { tools: [{ name: "hang", description: "Never answers", input: {} }], call: () => Effect.never }
        const { call, fail } = yield* start({ waitMs: 300 }, { registry: yield* standInRegistry })
        const id = Option.getOrElse(Option.map(Option.fromNullishOr(/hang → (h_\w+)/.exec(yield* fail("await tools.hang({})", { runtime }))), (match) => String(match[1])), () => "")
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
        expect(yield* call("const h = await tools.subagent({ prompt: 'x' }); [h.sessionID, h.state]", { runtime })).toBe('[ "ses_child", "running" ]')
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
        const message = yield* Fiber.join(call).pipe(Effect.timeoutOption("5 seconds"))
        expect(Option.getOrUndefined(message)).toContain("reloaded or shut down its plugins")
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

// ── kernel-never-stalls: every call of a root's cell is a live handle, and no await of one holds the cell past the hold ──

/** The most one await of a tool call holds a root's cell: the owner's "about 10 seconds". */
const HOLD_CAP_MS = 10_000
/** Cells' waiting budgets on both sides of the hold: its edges, the scenarios' 4 s, the shipped 120 s, and some drawn from a fixed seed. */
const WAITS = [1, 4_000, HOLD_CAP_MS - 1, HOLD_CAP_MS, HOLD_CAP_MS + 1, 120_000, ...Arr.makeBy(6, (index) => 200 + ((index + 1) * 7_919 * 104_729) % 60_000)]
/** What a root calls from a cell, by name: each is held to the hold whatever it is (an MCP tool included). */
const ROOT_TOOLS = ["webfetch", "websearch", "read", "grep", "glob", "browse_open", "subagents", "job", "monitor", "message", "ask_user_async", "work", "pr", "image", "orchestrate", "linear_list_issues"]
/** The answer when the kernel did not give the cell back in real time after the world's clock passed the hold. */
const HELD = "held past the hold"
/** `answering`, or `HELD` when it has not answered 4 s of real time from now (the test clock stands still meanwhile). */
const withinRealTime = (answering: Fiber.Fiber<string, unknown>) =>
  Fiber.join(answering).pipe(Effect.timeoutOption(4_000), Effect.map(Option.getOrElse(() => HELD)), Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()))

describe("a root's cell and its tool calls (kernel-never-stalls)", () => {
  test("law K1: a root's foreground shell, and a wait on one, never ask the shell tool for longer than the hold; a background start and an automation's command pass as written", () =>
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
        const { call } = yield* start()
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
        expect(yield* call(code, { runtime })).toBe("running")
        const limits = seen.map((input) => input.timeout ?? input.ms)
        // No limit, a long one and "0: wait until it ends" are each the hold's; a shorter one is the cell's own.
        for (const limit of [limits[0], limits[1], limits[2], limits[4], limits[5]]) {
          expect(limit).toBeGreaterThan(0)
          expect(limit).toBeLessThanOrEqual(HOLD_CAP_MS)
        }
        expect(limits[3]).toBe(2_000)
        // A background start has no limit to clamp: one would kill it (the fork's shell tool).
        expect(seen[6]).toEqual({ background: true })
        // An automation's cell has no session to wake: its command runs as written.
        seen.length = 0
        yield* call("await tools.shell({ command: 'sleep 600' }); 1", { runtime, automation: true })
        expect(seen[0]?.timeout).toBeUndefined()
      }),
    ), hangGuard("process-fixture"))

  test("law K1b: for a cell's wait on either side of the hold, a root's lone shell answers its running handle before any cut is decided: never both, never a cut, the kernel kept", () =>
    scenario(
      Effect.gen(function* () {
        for (const waitMs of WAITS) {
          const asked = yield* Deferred.make<number>()
          const runtime: Runtime = {
            tools: [{ name: "shell", description: "Run a command", input: {} }],
            // The fork's shell: a foreground command runs to its limit, then answers its handle, moved to the background.
            call: (_name, input) =>
              Effect.gen(function* () {
                const limit = Schema.decodeUnknownSync(Schema.Struct({ timeout: Schema.optionalKey(Schema.Finite) }))(input).timeout ?? 0
                yield* Deferred.succeed(asked, limit)
                if (limit <= 0) return yield* Effect.never
                // On the test clock: it answers when the test moves the clock to its limit.
                return yield* Effect.delay(Effect.succeed({ output: { id: "sh_1", state: "running", runtimeMs: limit, output: "", next: 0, truncated: false, backgrounded: "limit" } }), limit)
              }),
          }
          const { call } = yield* start({ waitMs })
          yield* call("const keep = () => 'closure kept'", { runtime })
          const answering = yield* Effect.forkChild(call("const first = await tools.shell({ command: 'sleep 600' }); 'after ' + first.state", { runtime }))
          // The hold is the cell's whole remaining wait when that is shorter: the shell's answer and the bound fall together.
          const limit = yield* Deferred.await(asked)
          expect(limit).toBe(Math.min(HOLD_CAP_MS, waitMs))
          yield* TestClock.adjust(limit)
          // The test clock stands still from here: a kernel that held the cell past the hold never answers, and the guard ends the test.
          expect({ waitMs, answer: yield* Fiber.join(answering) }).toEqual({ waitMs, answer: "after running" })
          expect(yield* call("keep()", { runtime })).toBe("closure kept")
        }
      }).pipe(Effect.provide(TestClock.layer())),
    ), hangGuard("process-fixture"))

  test("law K2: for every tool a root calls, an await of a call that never answers gives the cell back within the hold with its live handle, uncut, and the kernel is kept", () =>
    scenario(
      Effect.gen(function* () {
        const reached = yield* Deferred.make<true>()
        let started = 0
        const runtime: Runtime = {
          tools: ROOT_TOOLS.map((name) => ({ name, description: `${name}: never answers`, input: {} })),
          call: () =>
            Effect.suspend(() => {
              started += 1
              if (started === ROOT_TOOLS.length) return Deferred.succeed(reached, true)
              return Effect.void
            }).pipe(Effect.andThen(Effect.never)),
        }
        const { call } = yield* start({}, { registry: yield* standInRegistry })
        yield* call("const keep = () => 'closure kept'", { runtime })
        const code = [
          `const names = [${ROOT_TOOLS.map((name) => `'${name}'`).join(", ")}]`,
          "const settled = await Promise.allSettled(names.map((name) => tools[name]({})))",
          "settled.map((each, index) => each.status === 'fulfilled' ? names[index] + ' answered' : [each.reason?.name, each.reason?.handle?.tool, each.reason?.handle?.state, /^h_/.test(String(each.reason?.handle?.id)), typeof each.reason?.handle?.wait, typeof each.reason?.handle?.stop].join(' ')).join('\\n')",
        ].join("; ")
        const answering = yield* Effect.forkChild(call(code, { runtime }))
        yield* Deferred.await(reached)
        yield* TestClock.adjust(HOLD_CAP_MS)
        const answer = yield* withinRealTime(answering)
        expect(answer).not.toBe(HELD)
        expect(answer).not.toContain("[cut:")
        for (const name of ROOT_TOOLS) expect(answer).toContain(`StillRunning ${name} running true function function`)
        // Each is named in the answer whether or not the cell caught it, as a cut's calls are.
        for (const name of ROOT_TOOLS) expect(answer).toMatch(new RegExp(`${name} → h_\\w+`))
        // The kernel was not retired: a closure a snapshot cannot store is still there.
        expect(yield* call("keep()", { runtime })).toBe("closure kept")
        // The handle is the caller's choice: a call the cell does not await holds it for no time at all.
        const chosen = yield* withinRealTime(yield* Effect.forkChild(call("const fetching = await tools.webfetch({}).handle; [fetching.state, typeof fetching.refresh].join(' ')", { runtime })))
        expect(chosen).toBe("running function")
      }).pipe(Effect.provide(TestClock.layer())),
    ), hangGuard("process-fixture"))
})

// The engine chosen per session by its agent (the `engines` option): on one server, a session whose agent the map names
// runs on that engine (its worker, its description and input, its answer's words) and every other session on the
// default, Bun, offered what it was offered before the map existed, byte for byte. A session keeps the engine it took
// first; a subagent's follows its own agent. A map naming an unknown engine, or Luau with no worker, is refused at load
// with words. The Luau worker here is the contract's line-JSON fake (mods/kernel/contract/line-json-fake.ts).
describe("the engine per session, by its agent", () => {
  const TOOLS: ReadonlyArray<Reached> = [
    { name: "read", description: "Read a file. More words.", input: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    { name: "memory_save", description: "Save a note.", input: {} },
  ]
  /** The options that put agent `luau` on the Luau engine, the fake as its worker. */
  const luauOptions = Effect.gen(function* () {
    const path = yield* Path.Path
    const fake = yield* path.fromFileUrl(new URL("../../mods/kernel/contract/line-json-fake.ts", import.meta.url))
    return { engines: { luau: "luau" }, worker: ["bun", fake] }
  }).pipe(Effect.provide(BunServices.layer), Effect.orDie)
  const others = { ses_luau: {}, ses_child: { parentID: "ses_1" } }
  const inputOf = (input: typeof KernelInput | typeof LuauKernelInput) => schemaText(Schema.toJsonSchemaDocument(input).schema)
  /** A Luau cell, in the fake's steps: prints, then returns 42. */
  const LUAU_CELL = schemaText([{ print: "hello from luau" }, { show: 42 }])
  const decoded = (options: Readonly<Record<string, Json>>) => Schema.decodeUnknownSync(Options)(options)
  const refusal = (options: Readonly<Record<string, Json>>) =>
    Effect.exit(start(options)).pipe(Effect.map(Exit.match({ onSuccess: () => "started", onFailure: (cause) => String(cause) })))

  test("two sessions on one server: each runs a cell in its own language and reads its own description and input", () =>
    scenario(
      Effect.gen(function* () {
        const options = yield* luauOptions
        const { call, offer } = yield* start(options, { others })
        expect(yield* call(LUAU_CELL, { session: "ses_luau", agent: "luau" })).toBe("hello from luau\n42")
        expect(yield* call("const x = 40; x + 2")).toBe("42")
        // The Bun session's worker is Bun's: the fake's steps are a TypeScript array there.
        expect(yield* call(LUAU_CELL)).toStartWith("[\n  {\n    print: ")
        const luau = yield* offer("ses_luau", TOOLS, "context", "luau")
        expect(luau.kernel).toBe(description({ ...decoded(options), engine: "luau" }, TOOLS))
        expect(luau.kernel).toStartWith("Run Luau in a persistent kernel")
        expect(luau.input).toBe(inputOf(LuauKernelInput))
        const bun = yield* offer("ses_1", TOOLS)
        expect(bun.kernel).toStartWith("Run TypeScript in a persistent kernel")
        expect(bun.input).toBe(inputOf(KernelInput))
      }),
    ))

  test("with the map set, a session it does not name is offered the description and input of a server without it, byte for byte", () =>
    scenario(
      Effect.gen(function* () {
        const before = yield* Effect.flatMap(start(), (plain) => plain.offer("ses_1", TOOLS))
        const after = yield* Effect.flatMap(Effect.flatMap(luauOptions, (options) => start(options, { others })), (mapped) => mapped.offer("ses_1", TOOLS))
        expect(after).toEqual(before)
        expect(after.kernel).toBe(description(decoded({}), TOOLS))
        expect(after.input).toBe(inputOf(KernelInput))
      }),
    ))

  test("each session's answer is in its engine's words: a lost binding's notice names kernel.bindings() on Bun only", () =>
    scenario(
      Effect.gen(function* () {
        const { call, entries } = yield* start(yield* luauOptions, { others })
        entries.set("kernel:ses_luau", { bindings: [{ name: "kept", value: 1 }] })
        entries.set("kernel:ses_1", { engine: "luau", bindings: [{ name: "kept", value: { unrestorable: "luau" } }] })
        expect(yield* call(schemaText([{ show: "next" }]), { session: "ses_luau", agent: "luau" })).toBe("[new kernel; 0 bindings restored, 1 lost: kept]\nnext")
        expect(yield* call("'next'")).toBe("[new kernel; 0 bindings restored, 1 lost: kept; kernel.bindings() lists what it holds]\nnext")
      }),
    ))

  test("a session keeps the engine it took first: its agent switched later does not move it", () =>
    scenario(
      Effect.gen(function* () {
        const { call, offer } = yield* start(yield* luauOptions, { others })
        expect(yield* call(LUAU_CELL, { session: "ses_luau", agent: "luau" })).toBe("hello from luau\n42")
        expect(yield* call(LUAU_CELL, { session: "ses_luau" })).toBe("hello from luau\n42")
        expect((yield* offer("ses_luau", TOOLS)).kernel).toStartWith("Run Luau")
        // A first request fixes it too: a Bun session called later under the Luau agent stays on Bun.
        yield* offer("ses_1", TOOLS)
        expect(yield* call("1 + 1", { agent: "luau" })).toBe("2")
      }),
    ))

  test("a subagent's engine follows its own agent: the child of a Bun session, under the Luau agent, runs Luau", () =>
    scenario(
      Effect.gen(function* () {
        const { call, offer } = yield* start(yield* luauOptions, { others })
        expect(yield* call("1 + 1")).toBe("2")
        expect(yield* call(LUAU_CELL, { session: "ses_child", agent: "luau" })).toBe("hello from luau\n42")
        expect((yield* offer("ses_child", TOOLS, "context", "luau")).kernel).toStartWith("Run Luau")
      }),
    ))

  test("a Luau worker that never answers ready: the Luau session's first cell says so in words, and a Bun session beside it is untouched", () =>
    scenario(
      Effect.gen(function* () {
        const options = yield* luauOptions
        const { call } = yield* start({ ...options, worker: [...options.worker, "no-ready"] }, { others })
        const luau = yield* Effect.forkChild(Effect.exit(call(LUAU_CELL, { session: "ses_luau", agent: "luau" })))
        expect(yield* call("const y = 1; y + 1")).toBe("2")
        const failed = yield* Fiber.join(luau)
        expect(Exit.match(failed, { onSuccess: (text) => `answered: ${text}`, onFailure: (cause) => String(cause) })).toContain(`The kernel worker did not answer open with ready within ${READY_MS / 1000} s`)
        expect(yield* call("y + 2")).toBe("3")
      }),
    ), hangGuard("local-fixture"))

  test("a map naming an unknown engine, or Luau with no worker, is refused at load with words", () =>
    scenario(
      Effect.gen(function* () {
        expect(yield* refusal({ engines: { luau: "lua" } })).toMatch(/invalid options: Expected "bun" \| "luau"\s+at \["engines"\]\["luau"\]/)
        expect(yield* refusal({ engines: { scout: "luau" } })).toContain('engines maps "scout" to "luau", which needs `worker`')
      }),
    ))
})
