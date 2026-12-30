// @reads all
// @reads-reason computed read at mods/wake/process/runner.ts: const all = readFileSync(file)
// The plugin seam: the composition root on a stand-in host over the memory
// doubles. It checks what OpenCode sees: the four direct tools, their answers
// and refusals, the RPC's pending list and `due`, a `changed` event per change,
// a fire reaching the session, a notice leaving once its message was taken, a
// deleted session's wakes going, the start arming what was stored, and a
// latch kept over the RPC and opened through the opener.
// tests/wake.test.ts runs it in OpenCode.
import { describe, expect, test } from "bun:test"
import type { Tool } from "@opencode/plugin/effect"
import { Clock, DateTime, Deferred, Effect, Exit, Layer, Option, PubSub, Queue, Schema, type Scope, Stream } from "effect"
import * as Handles from "@dotfiles/opencode-wake/handle"
import { Latched } from "@dotfiles/opencode-wake/latch"
import { alarm, latch } from "@dotfiles/opencode-wake/laws"
import * as MemoryBackstop from "@dotfiles/opencode-wake/memory/backstop"
import * as MemoryChecks from "@dotfiles/opencode-wake/memory/checks"
import * as MemoryCourier from "@dotfiles/opencode-wake/memory/courier"
import * as MemoryOpener from "@dotfiles/opencode-wake/memory/opener"
import * as MemoryRunner from "@dotfiles/opencode-wake/memory/runner"
import * as MemoryStore from "@dotfiles/opencode-wake/memory/store"
import { ServerProcess } from "@dotfiles/opencode-wake/service"
import { Armed, Board, Cancelled, Due, Killed, Pending, WAKES } from "@dotfiles/opencode-wake/wake"
import { waitUntil } from "../../tests/wait.ts"
import { AUTOMATION_IDS } from "@dotfiles/opencode-wake/automations"
import WakePlugin, { make } from "./server.ts"
import { stamp } from "../../tests/hang-guard.ts"

type Host = Parameters<(typeof WakePlugin)["effect"]>[0]
type Handler = (input: unknown) => Effect.Effect<unknown>
type Event =
  | { readonly type: "session.deleted"; readonly data: { readonly sessionID: string } }
  | { readonly type: "session.inbox.delivered"; readonly data: { readonly sessionID: string; readonly inboxID: string } }
  | { readonly type: "session.tool.success" | "session.tool.failed"; readonly data: { readonly sessionID: string; readonly id: string; readonly assistantMessageID: string } }

/** A tool as the host's editor receives it: only what the tests read. */
interface Added {
  readonly name: string
  readonly description: string
  readonly options?: { readonly codemode?: boolean }
  readonly execute: (input: unknown, context: unknown) => Effect.Effect<{ readonly content: ReadonlyArray<Tool.Content> }, Tool.Error>
}

interface StoredToolState {
  status: "running" | "completed" | "error"
}

const runningPart = (): StoredToolState => ({ status: "running" })

const DIR = "/work/app"
const scenario = <A, E>(body: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(body))
const settle = (ms = 20) => Effect.promise(() => new Promise<void>((done) => setTimeout(done, ms)))

/** Waits, in real time, until `done` holds (tests/wait.ts); a wait that never ends fails naming `what`. */
const waitFor = (what: string, done: () => boolean) => Effect.promise(() => waitUntil(what, done))

interface Doubles {
  readonly store: MemoryStore.MemoryWakes
  readonly sessions: MemoryCourier.MemorySessions
  readonly jobs: MemoryBackstop.MemoryJobs
  readonly checks: MemoryChecks.MemoryChecks
  readonly opener: MemoryOpener.MemoryOpener
  readonly runner: MemoryRunner.MemoryRunner
}

const defaults = (): Doubles => ({ store: MemoryStore.empty(), sessions: MemoryCourier.empty("ses_root", "ses_child"), jobs: MemoryBackstop.empty(), checks: MemoryChecks.empty(), opener: MemoryOpener.empty(), runner: MemoryRunner.empty() })

/** An answer of a kernel to `lost`: what it says, and done once the plugin has taken it in. */
interface Answer {
  readonly data: typeof Handles.Left.Type
  readonly heard: Deferred.Deferred<void>
}
/** Each answer, then its `heard` as the next is asked for: the plugin is through with it. */
const heardOf = (answers: Queue.Queue<Answer>) =>
  Stream.fromQueue(answers).pipe(Stream.flatMap(({ data, heard }) => Stream.concat(Stream.succeed({ data }), Stream.fromEffectDrain(Deferred.succeed(heard, void 0)))))

/** The plugin started on a stand-in host over the doubles. */
const start = (
  doubles: Doubles = defaults(),
  options: unknown = { backstop: "off" },
  emitToolEvents = true,
) =>
  Effect.gen(function* () {
    doubles.sessions.parents.set("ses_child", "ses_root")
    const rpc: Record<string, Record<string, Handler>> = {}
    const emitted: Array<readonly [string, unknown]> = []
    const events = yield* PubSub.unbounded<Event>()
    const answers = yield* Queue.unbounded<Answer>()
    const added = new Map<string, Added>()
    // The registry's built-in tools before the transform: OpenCode's automation tools, by either fork's ids, beside one that stays.
    const builtin = new Set<string>(["shell", ...AUTOMATION_IDS])
    const compactions: Array<(event: { readonly sessionID: string }) => Effect.Effect<void>> = []
    const transcripts = new Map<string, Array<unknown>>()
    const context = { readable: true, reads: 0 }
    const messages = (sessionID: string) => {
      const transcript = Option.getOrElse(Option.fromUndefinedOr(transcripts.get(sessionID)), (): Array<unknown> => [])
      transcripts.set(sessionID, transcript)
      return transcript
    }
    // OpenCode's automation store, run in real time: a due row calls the wake tool its program names, as its run.
    const rows = new Map<string, { id: string; sessionID: string; name: string; trigger: { type: string; at?: string; every?: string }; action: { type: string; code: string; args?: unknown }; status: string; runCount: number; due: number; lastOutput?: string }>()
    type StandInRow = typeof rows extends Map<string, infer R> ? R : never
    const infoOf = (row: StandInRow) => ({
      ...row,
      nextDueAt: Option.getOrUndefined(Option.map(Option.liftPredicate(row, (each) => each.status === "active"), (each) => DateTime.makeUnsafe(each.due))),
    })
    const secondsOf = (trigger: { every?: string }) => Number(/^(\d+) seconds$/.exec(trigger.every ?? "")?.[1] ?? Number.NaN)
    /** A new row's due time: an `at` row's instant, an `every` row's one period from now. */
    const firstDueOf = (trigger: { type: string; at?: string; every?: string }, now: number) => {
      if (trigger.type === "at") return Date.parse(trigger.at ?? "")
      return now + secondsOf(trigger) * 1000
    }
    /** A row after a run that ended at `now`: an `at` row is done, an `every` row keeps its phase. */
    const advancedOf = (row: StandInRow, now: number, output: string) => {
      const ran = { ...row, runCount: row.runCount + 1, lastOutput: output }
      if (row.trigger.type === "at") return { ...ran, status: "done" }
      const every = secondsOf(row.trigger) * 1000
      return { ...ran, due: row.due + Math.max(1, Math.ceil((now - row.due) / every)) * every }
    }
    const automation = {
      create: (input: { sessionID: string; name: string; trigger: { type: string; at?: string; every?: string }; action: { type: string; code: string; args?: unknown } }) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) => {
          const due = firstDueOf(input.trigger, now)
          if (input.trigger.type === "every" && !(secondsOf(input.trigger) >= 15)) return Effect.fail({ message: "every must be at least 15 seconds" })
          if (!(due > now)) return Effect.fail({ message: `Time is in the past: ${input.trigger.at}` })
          const id = `aut_${String(rows.size + automationRuns.length + 1).padStart(6, "0")}`
          const row = { id, sessionID: input.sessionID, name: input.name, trigger: input.trigger, action: input.action, status: "active", runCount: 0, due }
          rows.set(id, row)
          return Effect.succeed(infoOf(row))
        }),
      list: (input: { sessionID?: string } = {}) =>
        Effect.sync(() =>
          [...rows.values()].flatMap((row) =>
            Option.toArray(Option.map(Option.liftPredicate(row, (each) => Option.match(Option.fromUndefinedOr(input.sessionID), { onNone: () => true, onSome: (id) => each.sessionID === id })), infoOf)),
          ),
        ),
      delete: ({ automationID }: { automationID: string }) => Effect.sync(() => void rows.delete(automationID)),
    }
    const automationRuns: Array<string> = []
    /** Runs the active rows due by now, or all of them (`all`: as if their time came). */
    const runRows = (all: boolean) => Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      for (const row of [...rows.values()].filter((each) => each.status === "active" && (all || each.due <= now))) {
        const name = /tools\.(\w+)\(/.exec(row.action.code)?.[1] ?? ""
        const tool = added.get(name)
        automationRuns.push(row.id)
        const call = { sessionID: row.sessionID, agent: "build", messageID: `msg_${row.id}_${row.runCount + 1}`, id: `call_${row.id}`, automation: { id: row.id }, progress: () => Effect.void }
        const output = yield* Option.match(Option.fromUndefinedOr(tool), {
          onNone: () => Effect.succeed(""),
          onSome: (each) =>
            each.execute(row.action.args, call).pipe(
              Effect.map((result) => result.content.flatMap((part) => { if (part.type === "text") return [part.text]; return [] }).join("\n")),
              Effect.orElseSucceed(() => "failed"),
            ),
        })
        if (rows.has(row.id)) rows.set(row.id, advancedOf(row, yield* Clock.currentTimeMillis, output))
      }
    })
    yield* Effect.forkScoped(Effect.forever(runRows(false).pipe(Effect.andThen(settle(10)))))
    const host = {
      options,
      location: { directory: DIR },
      experimental: { automation },
      tool: {
        transform: (callback: (editor: { add: (tool: Added) => void; remove: (id: string) => void }) => void) =>
          Effect.sync(() => {
            callback({ add: (tool) => void added.set(tool.name, tool), remove: (id) => void builtin.delete(id) })
            return { dispose: Effect.void }
          }),
        // The calls here are made on the tools themselves, past the registry whose hooks these are.
        hook: () => Effect.void,
      },
      session: {
        get: () => Effect.succeed({ time: {} }),
        context: ({ sessionID }: { readonly sessionID: string }) =>
          Effect.suspend(() => {
            context.reads += 1
            if (!context.readable) return Effect.fail("fixture read failed")
            return Effect.succeed([...messages(sessionID)])
          }),
        hook: (name: string, callback: (typeof compactions)[number]) => Effect.sync(() => void (name === "compaction" && compactions.push(callback))),
      },
      event: { subscribe: () => Stream.fromPubSub(events) },
      // No kernel is beside it here: only the answers `answers` holds are heard, each done once taken in.
      rpc: Object.assign((definition: { readonly id: string }) => ({
        events: { subscribe: () => Option.match(Option.liftPredicate(definition.id, (id) => id === Handles.LEAVES.id), { onNone: () => Stream.never, onSome: () => heardOf(answers) }) },
      }), {
        register: (definition: { readonly id: string }, handlers: Record<string, Handler>) =>
          Effect.sync(() => {
            rpc[definition.id] = handlers
            return { dispose: Effect.void, events: { emit: (name: string, data: unknown) => Effect.sync(() => void emitted.push([name, data])) } }
          }),
      }),
    } as unknown as Host
    yield* make(() =>
      Layer.mergeAll(
        MemoryStore.layer(doubles.store),
        MemoryCourier.layer(doubles.sessions),
        MemoryChecks.layer(doubles.checks),
        MemoryBackstop.layer(doubles.jobs),
        MemoryOpener.layer(doubles.opener),
        MemoryRunner.layer(doubles.runner),
        Layer.succeed(ServerProcess, ServerProcess.of({ self: { managed: true, started: 1 } })),
      ),
    ).effect(host)
    yield* settle()
    const handlers = rpc[WAKES.id]
    if (handlers === undefined) return yield* Effect.die(new Error(`not registered: ${WAKES.id}`))
    const toolOf = (name: string) => {
      const tool = added.get(name)
      return tool === undefined ? Effect.die(new Error(`no tool ${name}`)) : Effect.succeed(tool)
    }
    let calls = 0
    const latest = { state: Option.none<StoredToolState>() }
    // A call runs in its own assistant message; the host commits terminal state before publishing its event.
    const execute = (name: string, input: unknown, sessionID = "ses_root") =>
      Effect.gen(function* () {
        calls += 1
        const id = `call_${calls}`
        const assistantMessageID = `msg_${String(calls).padStart(8, "0")}`
        const state = runningPart()
        latest.state = Option.some(state)
        messages(sessionID).push({ type: "assistant", id: assistantMessageID, content: [{ type: "tool", id, name, state }] })
        const tool = yield* toolOf(name)
        const ran = yield* Effect.exit(tool.execute(input, { sessionID, agent: "build", messageID: assistantMessageID, id, progress: () => Effect.void }))
        if (emitToolEvents) {
          const data = { sessionID, id, assistantMessageID }
          if (Exit.isSuccess(ran)) {
            state.status = "completed"
            yield* PubSub.publish(events, { type: "session.tool.success", data })
          } else {
            state.status = "error"
            yield* PubSub.publish(events, { type: "session.tool.failed", data })
          }
        }
        return yield* ran
      })
    const call = (name: string, input: unknown, sessionID?: string) =>
      execute(name, input, sessionID).pipe(Effect.map((result) => result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")))
    const fail = (name: string, input: unknown, sessionID?: string) => Effect.flip(execute(name, input, sessionID)).pipe(Effect.map((error) => error.message))
    const method = (name: string, input: unknown) => {
      const handler = handlers[name]
      return handler === undefined ? Effect.die(new Error(`no method ${name}`)) : handler(input)
    }
    const pending = (...sessionIDs: ReadonlyArray<string>) => method("pending", { sessionIDs }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Pending)), Effect.orDie)
    const due = (id: string) => method("due", { id }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Due)), Effect.orDie)
    const latched = (input: unknown) => method("latch", input).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Latched)), Effect.orDie)
    const cancel = (input: unknown) => method("cancel", input).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Cancelled)), Effect.orDie)
    const set = (input: unknown) => method("set", input).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Armed)), Effect.orDie)
    const jobs = (sessionID: string) => method("jobs", { sessionID }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Board)), Effect.orDie)
    const kill = (input: { readonly sessionID: string; readonly id?: string }) => method("kill", input).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Killed)), Effect.orDie)
    const inbox = (sessionID = "ses_root") => doubles.sessions.inboxes.get(sessionID) ?? []
    const compactWith = (fact: "completed" | "error" | "missing" | "unreadable") =>
      Effect.gen(function* () {
        const sessionID = "ses_root"
        if (fact === "missing") messages(sessionID).pop()
        if (fact === "unreadable") context.readable = false
        if (fact === "completed" || fact === "error") for (const state of Option.toArray(latest.state)) state.status = fact
        for (const hook of compactions) yield* hook({ sessionID })
        transcripts.set(sessionID, [{ type: "compaction", id: "msg_99999999", status: "completed" }])
        context.readable = true
      })
    const registry = (name: string, input: Schema.Json) =>
      Option.match(Option.fromUndefinedOr(rpc[Handles.HANDLES.id]?.[name]), { onNone: () => Effect.die(new Error(`no method ${name}`)), onSome: (handler) => handler(input) })
    /** A kernel answers an asking to leave its handles. */
    const left = (data: Answer["data"]) =>
      Effect.gen(function* () {
        const heard = yield* Deferred.make<void>()
        yield* Queue.offer(answers, { data, heard })
        yield* Deferred.await(heard)
      })
    return { registry, left, rows, automationRuns, runRows: runRows(true), added, builtin, call, fail, pending, due, latched, cancel, set, jobs, kill, inbox, compactWith, context, emitted, emit: (event: Event) => PubSub.publish(events, event).pipe(Effect.andThen(settle())), doubles }
  })

describe("a kernel's answer to an instance that asked it to leave its cells", () => {
  test("is not another instance's to take: that one settles nothing and sends no second letter", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        yield* plugin.registry("open", { id: "cont_a", sessionID: "ses_root", kind: "call", tool: "cell", note: "the cell", startedAt: 0, line: 1, lines: 2 })
        yield* plugin.left({ ids: ["cont_a"], settles: [{ id: "cont_a", outcome: "failed", awaited: false, value: "its end" }] })
        expect(yield* plugin.registry("get", { sessionID: "ses_root", id: "cont_a" })).toMatchObject({ state: "open" })
        expect(plugin.inbox()).toEqual([])
      }),
    ))
})

describe("the wake tools", () => {
  test("are five direct tools, and the two Code Mode tools a wake's row runs", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        expect([...plugin.added.keys()]).toEqual(["wake", "monitor", "wake_cancel", "wake_list", "job", "wake_fire", "wake_check"])
        for (const name of ["wake", "monitor", "wake_cancel", "wake_list", "job"]) expect(plugin.added.get(name)?.options).toEqual({ codemode: false })
        for (const name of ["wake_fire", "wake_check"]) expect(plugin.added.get(name)?.options).toBeUndefined()
        expect(plugin.added.get("wake")?.description).toContain("even if no OpenCode server is running")
      }),
    ))

  test("take OpenCode's automation tools out of the registry, leaving the other built-in tools", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        expect([...plugin.builtin]).toEqual(["shell"])
      }),
    ))

  test("wake answers at once, the tray's RPC lists it with a changed event, and it fires into the session with the note", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        const receipt = yield* plugin.call("wake", { afterSeconds: 0.2, note: "Check CI run 42." })
        expect(receipt).toMatch(/^Alarm w[0-9a-z]{6} set: it wakes this session at /)
        expect(receipt).toContain("End your turn now")
        const listed = yield* plugin.pending("ses_root")
        expect(listed.entries.map((entry) => [entry.kind, entry.note])).toEqual([["alarm", "Check CI run 42."]])
        expect(plugin.emitted).toContainEqual(["changed", { sessionID: "ses_root" }])
        yield* settle(400)
        expect(plugin.inbox().map((message) => [message.resume, message.letter.text.split("\n").at(-1)])).toEqual([[true, "Note: Check CI run 42."]])
        expect((yield* plugin.pending("ses_root")).entries).toEqual([])
      }),
    ))

  test("a refusal is a tool error that says why; a subagent is refused", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        expect(yield* plugin.fail("wake", { note: "n" })).toBe("give afterSeconds (a number) or at (an ISO 8601 time)")
        expect(yield* plugin.fail("monitor", { command: "true", note: "n" }, "ses_child")).toContain("Wait in a background shell command instead")
        expect(yield* plugin.fail("wake_cancel", { id: "w000000" })).toBe("No pending wake w000000 in this session. Pending: none.")
      }),
    ))

  test("wake_list and wake_cancel", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        yield* plugin.call("wake", { afterSeconds: 600, note: "later" })
        const listed = yield* plugin.call("wake_list", {})
        expect(listed).toContain("Pending (1):")
        const id = /- (w[0-9a-z]{6}): alarm/.exec(listed)?.[1] ?? ""
        expect(yield* plugin.call("wake_cancel", { id })).toBe(`Cancelled ${id}.`)
        expect(yield* plugin.call("wake_list", {})).toContain("No alarms, monitors or latches pending.")
      }),
    ))

  test("wake_list says it lists this session only and names another session's session-starting alarm", () =>
    scenario(
      Effect.gen(function* () {
        const doubles = defaults()
        doubles.sessions.inboxes.set("ses_other", [])
        const plugin = yield* start(doubles)
        const own = yield* plugin.call("wake", { afterSeconds: 600, note: "later" })
        const ownId = /- (w[0-9a-z]{6}): alarm/.exec(own)?.[1] ?? ""
        const starts = yield* plugin.call("wake", { afterSeconds: 900, note: "Start the nightly build.", newSession: { directory: DIR, prompt: "Run the nightly build." } }, "ses_other")
        const startId = /Alarm (w[0-9a-z]{6}) set/.exec(starts)?.[1] ?? ""
        yield* plugin.call("wake", { afterSeconds: 300, note: "Other plain alarm." }, "ses_other")
        expect(startId).not.toBe("")
        const listed = yield* plugin.call("wake_list", {})
        expect(listed.split("\n")[0]).toContain("This lists this session's alarms, monitors and jobs only.")
        expect(listed).toContain(ownId)
        expect(listed).toContain(startId)
        expect(listed).toContain("session ses_other")
        expect(listed).toContain("Start the nightly build.")
        expect(listed).toContain("not cancellable from here")
        expect(listed).not.toContain("Other plain alarm.")
      }),
    ))

  test("the tray's cancel RPC cancels one entry as wake_cancel does, and says why it refuses", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        yield* plugin.call("wake", { afterSeconds: 600, note: "later" })
        yield* plugin.call("wake", { afterSeconds: 900, note: "kept" })
        const [first, second] = (yield* plugin.pending("ses_root")).entries
        const before = plugin.emitted.length
        expect(yield* plugin.cancel({ sessionID: "ses_root", id: first?.id ?? "" })).toEqual({ outcome: "cancelled", ids: [first?.id ?? ""] })
        expect((yield* plugin.pending("ses_root")).entries.map((entry) => entry.note)).toEqual(["kept"])
        expect(plugin.emitted.slice(before)).toContainEqual(["changed", { sessionID: "ses_root" }])
        expect(yield* plugin.cancel({ sessionID: "ses_root", id: "w000000" })).toEqual({
          outcome: "refused",
          reason: `No pending wake w000000 in this session. Pending: ${second?.id}.`,
        })
        expect(yield* plugin.cancel({ sessionID: "ses_root" })).toMatchObject({ outcome: "refused" })
      }),
    ))

  test("the jobs RPC lists the session's jobs for the TUI, and its kill stops one of them; another session's is refused", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        const receipt = yield* plugin.call("job", { command: "sleep 300", note: "Wait it out." })
        const id = /Job (j[0-9a-z]{6}) started/.exec(receipt)?.[1] ?? ""
        MemoryRunner.running(plugin.doubles.runner, id, 0)
        expect((yield* plugin.jobs("ses_child")).jobs).toEqual([])
        const listed = yield* plugin.jobs("ses_root")
        expect(listed.jobs.map((job) => [job.id, job.state, job.note, job.command])).toEqual([[id, "running", "Wait it out.", "sleep 300"]])
        expect(yield* plugin.kill({ sessionID: "ses_child", id })).toEqual({ outcome: "refused", reason: `No job ${id} in this session.` })
        expect(yield* plugin.kill({ sessionID: "ses_root", id })).toEqual({ outcome: "killed" })
        expect(plugin.doubles.runner.killed).toEqual([id])
        expect((yield* plugin.jobs("ses_root")).jobs.map((job) => job.state)).toEqual(["killed"])
        expect(yield* plugin.kill({ sessionID: "ses_root" })).toMatchObject({ outcome: "refused" })
      }),
    ))

  test("the set RPC starts a job for a session, a subagent too, as its job call would, and refuses what the call refuses", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        const started = yield* plugin.set({ sessionID: "ses_child", job: { command: "bun run.ts /tmp/r.json", cwd: "/work/app", note: "Read the saved path.", timeoutSeconds: 900 } })
        expect(started).toMatchObject({ outcome: "set", id: expect.stringMatching(/^j[0-9a-z]{6}$/) })
        expect((yield* plugin.jobs("ses_child")).jobs.map((job): Armed => ({ outcome: "set", id: job.id }))).toEqual([started])
        expect(yield* plugin.set({ sessionID: "ses_root", job: { command: "true", cwd: "relative", note: "n" } })).toEqual({ outcome: "refused", reason: "cwd must be an absolute path" })
      }),
    ))

  test("the set RPC sets an alarm or a repeating monitor for a session as its tool would, and refuses what the tool refuses", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        const alarm = yield* plugin.set({ sessionID: "ses_root", wake: { afterSeconds: 3600, note: "Read /tmp/p.md and do it." } })
        const monitor = yield* plugin.set({
          sessionID: "ses_root",
          monitor: { command: "gh pr view 7", intervalSeconds: 900, timeoutSeconds: 3 * 86_400, repeat: "change", baseline: "7 OPEN", note: "Reviews changed." },
        })
        expect(alarm).toMatchObject({ outcome: "set" })
        expect(monitor).toMatchObject({ outcome: "set" })
        const entries = (yield* plugin.pending("ses_root")).entries
        expect(entries.map((entry) => [entry.kind, entry.note, entry.repeat])).toEqual([
          ["alarm", "Read /tmp/p.md and do it.", undefined],
          ["monitor", "Reviews changed.", "change"],
        ])
        expect(plugin.emitted).toContainEqual(["changed", { sessionID: "ses_root" }])
        expect(yield* plugin.set({ sessionID: "ses_child", wake: { afterSeconds: 60, note: "n" } })).toMatchObject({ outcome: "refused", reason: expect.stringContaining("Wait in a background shell") })
        expect(yield* plugin.set({ sessionID: "ses_root", monitor: { command: "true", repeat: "match", baseline: "x", note: "n" } })).toEqual({
          outcome: "refused",
          reason: 'a baseline is for repeat: "change"',
        })
        expect(yield* plugin.set({ sessionID: "ses_root" })).toMatchObject({ outcome: "refused", reason: expect.stringContaining("not a wake, a monitor or a job") })
      }),
    ))

  test("a repeating monitor wakes the session on each change with a short letter, and stays pending", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        plugin.doubles.checks.answers.set("gh pr list", [MemoryChecks.check(0, "7 REVIEW_REQUIRED"), MemoryChecks.check(0, "7 APPROVED"), MemoryChecks.check(0, "7 APPROVED")])
        const receipt = yield* plugin.call("monitor", { command: "gh pr list", intervalSeconds: 15, repeat: "change", note: "A review changed." })
        expect(receipt).toContain("fires each time its matching output changes")
        expect(receipt).toContain("the first match is the baseline")
        // Its first check ran at once; its row runs the next, as if 15 s passed.
        yield* waitFor("the first check", () => plugin.doubles.checks.runs.length > 0)
        yield* plugin.runRows
        yield* waitFor("a wake in the plugin's inbox", () => plugin.inbox().length > 0)
        const [letter] = plugin.inbox()
        expect(letter?.resume).toBe(true)
        expect(letter?.letter.text).toMatch(/^⏰ Monitor w[0-9a-z]{6} changed \(fire 1\): `gh pr list`\./)
        expect(letter?.letter.text).toContain("Note: A review changed.\nOutput (exit 0):\n7 APPROVED")
        expect((yield* plugin.pending("ses_root")).entries.map((entry) => entry.kind)).toEqual(["monitor"])
      }),
    ))
})

describe("the plugin's events and start", () => {
  test("a notify fire's notice shows until the session's turn takes its message", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        yield* plugin.call("wake", { afterSeconds: 0, mode: "notify", note: "FYI" })
        yield* waitFor("the notice's message", () => plugin.inbox().length > 0)
        const [message] = plugin.inbox()
        expect(message?.resume).toBe(false)
        expect((yield* plugin.pending("ses_root")).notices.map((notice) => notice.delivery)).toEqual([message?.id ?? ""])
        yield* plugin.emit({ type: "session.inbox.delivered", data: { sessionID: "ses_root", inboxID: message?.id ?? "" } })
        expect((yield* plugin.pending("ses_root")).notices).toEqual([])
      }),
    ))

  test("a deleted session's wakes go", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        yield* plugin.call("wake", { afterSeconds: 600, note: "later" })
        yield* plugin.emit({ type: "session.deleted", data: { sessionID: "ses_root" } })
        expect((yield* plugin.pending("ses_root")).entries).toEqual([])
        expect(plugin.doubles.jobs.jobs.size).toBe(0)
      }),
    ))

  test("the start fires a stored wake that came due while no server ran; due then answers gone", () =>
    scenario(
      Effect.gen(function* () {
        const doubles = { store: MemoryStore.empty(), sessions: MemoryCourier.empty("ses_root"), jobs: MemoryBackstop.empty(), checks: MemoryChecks.empty(), opener: MemoryOpener.empty(), runner: MemoryRunner.empty() }
        const now = stamp()
        doubles.store.entries.set(alarm.id, { ...alarm, sessionID: "ses_root", directory: DIR, setAt: now - 3 * 3600_000, dueAt: now - 2 * 3600_000 })
        const plugin = yield* start(doubles)
        expect(plugin.inbox()[0]?.letter.text).toContain("It fired 2h late: no OpenCode server was running at")
        expect(yield* plugin.due(alarm.id)).toEqual({ outcome: "gone" })
        expect(yield* plugin.due("not an id")).toEqual({ outcome: "gone" })
      }),
    ))

  test("latch keeps a held start for its parent, lists it, and opens it through the opener at its time", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        plugin.doubles.opener.answer = () => ({ outcome: "opened" })
        const now = stamp()
        const ask = { sessionID: "ses_root", subagent: latch.subagent, hold: "pace", reason: latch.reason, opensAt: now + 200, recheckAt: now + 200, context: {} }
        const answer = yield* plugin.latched(ask)
        if (answer.outcome !== "latched") return yield* Effect.die(new Error(answer.reason))
        expect((yield* plugin.pending("ses_root")).entries.map((entry) => [entry.kind, entry.note, entry.child])).toEqual([["latch", "Add the export", answer.child]])
        expect(yield* plugin.call("wake_list", {})).toContain(`- ${answer.id}: latch`)
        // The wakes look again no sooner than MIN_RECHECK_MS (1 s) after a latch.
        yield* waitFor("the opener to be asked", () => plugin.doubles.opener.asked.length > 0)
        yield* settle()
        expect(plugin.doubles.opener.asked.map((asked) => asked.id)).toEqual([answer.id])
        expect((yield* plugin.pending("ses_root")).entries).toEqual([])
        expect(yield* plugin.latched({ sessionID: "ses_root" })).toMatchObject({ outcome: "refused" })
      }),
    ))

  test("a malformed option stops the plugin, naming it", async () => {
    const exit = await Effect.runPromiseExit(Effect.scoped(start(undefined, { backstop: "launchd" })))
    expect(Exit.isFailure(exit)).toBe(true)
    expect(String(Exit.isFailure(exit) ? exit.cause : "")).toContain("dotfiles-opencode.wake: invalid options")
  })
})

describe("the job tool", () => {
  test("runs a job, lists it, and its end steers a letter with the exit code, log tail and note into the session", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        // A call that still names the retired `heavy` starts as any other, and the spec keeps false.
        const receipt = yield* plugin.call("job", { command: "bun test", note: "Read the failures.", heavy: true })
        const id = /^Job (j[0-9a-z]{6}) started\. Log: (\S+)/.exec(receipt)?.[1] ?? ""
        expect(id).not.toBe("")
        expect(receipt).not.toContain("niced")
        expect(receipt).toContain("$JOB_DRIP")
        expect(plugin.doubles.runner.jobs.get(id)?.spec).toMatchObject({ command: "bun test", cwd: DIR, heavy: false, sessionID: "ses_root" })
        expect(yield* plugin.call("job", { action: "list" })).toContain(`- ${id}: `)
        expect(plugin.emitted).toContainEqual(["changed", { sessionID: "ses_root" }])

        const job = plugin.doubles.runner.jobs.get(id)
        if (job !== undefined) job.log = "2 pass\n1 fail\n"
        MemoryRunner.ended(plugin.doubles.runner, id, 1, stamp())
        expect(yield* plugin.due(id)).toEqual({ outcome: "fired" })
        const [letter] = plugin.inbox()
        expect(letter?.resume).toBe(true)
        expect(letter?.letter.text).toContain(`Job ${id} `)
        expect(letter?.letter.text).toContain("1 fail")
        expect(letter?.letter.text).toContain("Note: Read the failures.")
        expect(yield* plugin.due(id)).toEqual({ outcome: "gone" })
        expect(yield* plugin.call("job", { action: "list" })).toBe("No jobs are running or waiting to report in this session.")
      }),
    ))

  test("wait and kill take a job's end themselves, so no letter follows; check leaves it", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        const idOf = (receipt: string) => /^Job (j[0-9a-z]{6})/.exec(receipt)?.[1] ?? ""
        const waited = idOf(yield* plugin.call("job", { command: "make", note: "n" }))
        MemoryRunner.ended(plugin.doubles.runner, waited, 0, stamp())
        expect(yield* plugin.call("job", { action: "check", id: waited })).toContain(`Job ${waited} `)
        expect(yield* plugin.call("job", { action: "wait", id: waited, ms: 1000 })).toContain(`Job ${waited} `)
        const killed = idOf(yield* plugin.call("job", { command: "sleep 99", note: "n" }))
        expect(yield* plugin.call("job", { action: "kill", id: killed })).toContain(`Job ${killed} `)
        expect(plugin.doubles.runner.killed).toEqual([killed])
        yield* settle(50)
        expect(yield* plugin.due(waited)).toEqual({ outcome: "gone" })
        expect(yield* plugin.due(killed)).toEqual({ outcome: "gone" })
        expect(plugin.inbox()).toEqual([])
      }),
    ))

  test("refuses a run without a command or note, an action without an id, and a launch the runner refuses", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        expect(yield* plugin.fail("job", { note: "n" })).toContain("needs a command and a note")
        expect(yield* plugin.fail("job", { action: "kill" })).toContain("needs the job's id")
        plugin.doubles.runner.refusing = "no bun"
        expect(yield* plugin.fail("job", { command: "true", note: "n" })).toBe("the job did not start: no bun")
        expect(yield* plugin.call("job", { action: "list" })).toBe("No jobs are running or waiting to report in this session.")
      }),
    ))

  for (const [fact, letters] of [["completed", 0], ["error", 1], ["missing", 1], ["unreadable", 0]] as const) {
    test(`compaction settles a held end by the stored call, not by compaction itself (${fact})`, () =>
      scenario(
        Effect.gen(function* () {
          const plugin = yield* start(defaults(), { backstop: "off" }, false)
          const receipt = yield* plugin.call("job", { command: "true", note: "report once" })
          const id = Option.getOrThrow(Option.flatMapNullishOr(Option.fromNullishOr(/^Job (j[0-9a-z]{6})/.exec(receipt)), (match) => match[1]))
          expect(id).not.toBe("")
          MemoryRunner.ended(plugin.doubles.runner, id, 0, yield* Clock.currentTimeMillis)
          expect(yield* plugin.call("job", { action: "park", id })).toContain("This answer is its end")
          const delivery = Option.getOrThrow(Option.flatMapNullishOr(Option.fromUndefinedOr(plugin.doubles.runner.deliveries.get(id)), (slots) => slots[0]?.delivery))
          yield* plugin.compactWith(fact)
          const reads = plugin.context.reads
          yield* plugin.due(id)
          yield* plugin.due(id)
          const received = plugin.inbox()
          expect(received).toHaveLength(letters)
          if (letters > 0) expect(received[0]?.id).toBe(delivery)
          const listing = yield* plugin.call("job", { action: "list" })
          if (fact === "unreadable") {
            expect(plugin.context.reads).toBeGreaterThan(reads)
            expect(listing).toContain("held, unconfirmed, by call call_2")
          } else expect(listing).not.toContain(id)
        }),
      ))
  }
})
