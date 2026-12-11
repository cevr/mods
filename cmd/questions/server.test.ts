// The plugin seam: the composition root on a stand-in host over the memory
// doubles. It checks what OpenCode sees: the tool's answer and refusals, the
// RPC's open list, an answer reaching the asking session (a subagent's too)
// with a `changed` event per change, the /answer form's submit (the host's
// `form.replied`) reaching the session as one message, a refused delivery
// sent at the next start, and a deleted session's questions going.
// tests/questions.test.ts runs it in OpenCode.
import { describe, expect, test } from "bun:test"
import type { Tool } from "@opencode/plugin/effect"
import { Array as Arr, Cause, Context, Effect, Exit, Layer, Logger, Option, Queue, References, Schedule, Schema, type Scope, Stream } from "effect"
import type { AskInput } from "@dotfiles/opencode-questions/ask"
import * as MemoryCourier from "@dotfiles/opencode-questions/memory/courier"
import * as MemoryStore from "@dotfiles/opencode-questions/memory/store"
import * as OpenCodeStore from "@dotfiles/opencode-questions/opencode/store"
import { EMPTY, Open, QUESTIONS, Reply } from "@dotfiles/opencode-questions/question"
import { QuestionStore } from "@dotfiles/opencode-questions/service"
import { entryOf, fieldsOf, jsonOf, storesObserved } from "../../mods/log-view/lv2b-laws.ts"
import QuestionsPlugin, { make } from "./server.ts"

type Host = Parameters<(typeof QuestionsPlugin)["effect"]>[0]
type Handler = (input: unknown) => Effect.Effect<unknown>

/** The tool as the host's editor receives it: only what the tests read. */
interface Added {
  readonly name: string
  readonly description: string
  readonly options?: { readonly codemode?: boolean }
  readonly execute: (input: AskInput, context: unknown) => Effect.Effect<{ readonly content: ReadonlyArray<Tool.Content> }, Tool.Error>
}

const scenario = <A, E>(body: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(body))

/**
 * The plugin started on a stand-in host over `sheets` and `sessions`; with `storage`, its sheets are the host's
 * storage, read through the plugin's own OpenCode store instead.
 */
const start = (sheets = MemoryStore.empty(), sessions = MemoryCourier.empty("ses_root", "ses_child"), storage = Option.none<ReturnType<typeof storageOf>>()) =>
  Effect.gen(function* () {
    const rpc: Record<string, Record<string, Handler>> = {}
    const emitted: Array<readonly [string, unknown]> = []
    const deletions = yield* Queue.unbounded<{ readonly type: "session.deleted" | "session.archived"; readonly data: { readonly sessionID: string } }>()
    const replies = yield* Queue.unbounded<{ readonly type: "form.replied"; readonly data: { readonly id: string; readonly sessionID: string; readonly answer: Record<string, unknown> } }>()
    let added: Added | undefined
    const host = {
      options: {},
      storage: Option.getOrUndefined(storage),
      tool: {
        hook: () => Effect.void,
        transform: (callback: (editor: { add: (tool: Added) => void }) => void) =>
          Effect.sync(() => {
            callback({ add: (tool) => void (added = tool) })
            return { dispose: Effect.void }
          }),
      },
      session: { hook: () => Effect.void },
      event: {
        subscribe: (input: { readonly types: ReadonlyArray<string> }) =>
          input.types.includes("form.replied")
            ? Stream.fromQueue(replies)
            : Stream.fromQueue(deletions).pipe(Stream.filter((event) => input.types.includes(event.type))),
      },
      rpc: {
        register: (definition: { readonly id: string }, handlers: Record<string, Handler>) =>
          Effect.sync(() => {
            rpc[definition.id] = handlers
            return { dispose: Effect.void, events: { emit: (name: string, data: unknown) => Effect.sync(() => void emitted.push([name, data])) } }
          }),
      },
    } as unknown as Host
    yield* make((ctx) => Layer.merge(Option.match(storage, { onNone: () => MemoryStore.layer(sheets), onSome: () => OpenCodeStore.fromContext(ctx) }), MemoryCourier.layer(sessions))).effect(host)
    const tool = added
    if (tool === undefined) return yield* Effect.die(new Error("the tool was not added"))
    const handlers = rpc[QUESTIONS.id]
    if (handlers === undefined) return yield* Effect.die(new Error(`not registered: ${QUESTIONS.id}`))
    const method = (name: string) => {
      const handler = handlers[name]
      return handler === undefined ? Effect.die(new Error(`no method ${name}`)) : Effect.succeed(handler)
    }
    const execute = (input: AskInput, sessionID = "ses_root") =>
      tool.execute(input, { sessionID, agent: "build", messageID: "msg_1", id: "call_1", progress: () => Effect.void })
    const call = (input: AskInput, sessionID?: string) =>
      execute(input, sessionID).pipe(Effect.map((result) => result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")))
    const fail = (input: AskInput, sessionID?: string) => Effect.flip(execute(input, sessionID)).pipe(Effect.map((error) => error.message))
    const open = (...sessionIDs: ReadonlyArray<string>) =>
      method("open").pipe(
        Effect.flatMap((handler) => handler({ sessionIDs })),
        Effect.flatMap(Schema.decodeUnknownEffect(Open)),
        Effect.map((result) => result.questions),
        Effect.orDie,
      )
    const reply = (name: "answer" | "dismiss", input: unknown) =>
      method(name).pipe(Effect.flatMap((handler) => handler(input)), Effect.flatMap(Schema.decodeUnknownEffect(Reply)), Effect.orDie)
    const deleteSession = (sessionID: string) => Queue.offer(deletions, { type: "session.deleted", data: { sessionID } })
    const archiveSession = (sessionID: string) => Queue.offer(deletions, { type: "session.archived", data: { sessionID } })
    const inbox = (sessionID: string) => (sessions.inboxes.get(sessionID) ?? []).map((message) => message.letter)
    const waking = (sessionID: string) => (sessions.inboxes.get(sessionID) ?? []).filter((message) => !sessions.quiet.has(message.id)).map((message) => message.letter)
    /** The host's form submitted in `sessionID` with `answer`. */
    const submit = (sessionID: string, answer: Record<string, unknown>) =>
      Queue.offer(replies, { type: "form.replied", data: { id: `frm_${sessionID}`, sessionID, answer } })
    /** Wait until `sessionID` holds `count` messages. */
    const received = (sessionID: string, count: number) =>
      Effect.suspend(() => (inbox(sessionID).length < count ? Effect.fail("not yet") : Effect.void)).pipe(
        Effect.retry({ schedule: Schedule.spaced("10 millis"), times: 100 }),
        Effect.orDie,
      )
    /** The records a call wrote (the metadata of its result); none when it was refused. */
    const recorded = (input: AskInput, sessionID = "ses_root") =>
      execute(input, sessionID).pipe(
        Effect.map((result) => recordsIn(result)),
        Effect.orElseSucceed((): ReadonlyArray<Schema.Json> => []),
      )
    return { tool, call, fail, recorded, open, reply, method, deleteSession, archiveSession, inbox, waking, emitted, submit, received }
  })

const decodeCarried = Schema.decodeUnknownOption(
  Schema.Struct({ metadata: Schema.Struct({ record: Schema.optional(Schema.Json), records: Schema.optional(Schema.Array(Schema.Json)) }) }),
)
/** The records a tool result or a letter carries in its metadata. */
const recordsIn = <C,>(carrier: C): ReadonlyArray<Schema.Json> =>
  Option.match(decodeCarried(carrier), {
    onNone: () => [],
    onSome: ({ metadata }) => [...Option.toArray(Option.fromUndefinedOr(metadata.record)), ...(metadata.records ?? [])],
  })

const port = { question: "Which port should the dev server use?", header: "Port", options: [{ label: "8080" }, { label: "3000" }], assume: "8080" }

describe("the ask_user_async tool", () => {
  test("is a direct tool that says it returns at once", () =>
    scenario(
      Effect.gen(function* () {
        const { tool } = yield* start()
        expect(tool.name).toBe("ask_user_async")
        expect(tool.options).toEqual({ codemode: false })
        expect(tool.description).toContain("Returns immediately")
      }),
    ))

  test("returns the ids and assumptions at once, and the RPC lists the question", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        expect(yield* plugin.call({ questions: [port] })).toBe(
          [
            "Asked in the background; nobody has answered yet:",
            "- q1: Which port should the dev server use? · assuming 8080",
            "Continue on your assumption now. An answer arrives as a message in this session if the user gives one; if it differs from your assumption, revise the work that rests on it.",
          ].join("\n"),
        )
        const open = yield* plugin.open("ses_root")
        expect(open.map((question) => [question.id, question.sessionID, question.header])).toEqual([["q1", "ses_root", "Port"]])
        expect(plugin.emitted).toEqual([["changed", { sessionID: "ses_root" }]])
      }),
    ))

  test("a refused call is a tool error that says why and asks nothing", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        expect(yield* plugin.fail({ questions: [{ question: "Port?", assume: " " }] })).toBe(
          "Question 1: assume is empty: say what you do until an answer arrives. Nothing was asked.",
        )
        expect(yield* plugin.fail({ withdraw: ["q4"] })).toBe("No open question q4 to withdraw. Open: none. Nothing was asked.")
        expect(yield* plugin.open("ses_root")).toEqual([])
      }),
    ))
})

describe("answering", () => {
  test("an answer reaches the session that asked, once, and the question leaves the list", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        yield* plugin.call({ questions: [port] })
        expect(yield* plugin.reply("answer", { sessionID: "ses_root", answers: [{ id: "q1", answer: "3000" }] })).toEqual({ ok: true })
        const [letter, ...more] = plugin.inbox("ses_root")
        expect(more).toEqual([])
        expect(letter?.text).toContain("You assumed: 8080\nA: 3000\nThis differs from your assumption")
        expect(letter?.description).toBe("answered q1 · 3000 · ≠ differs from the assumption")
        expect(yield* plugin.open("ses_root")).toEqual([])
        expect(yield* plugin.reply("answer", { sessionID: "ses_root", answers: [{ id: "q1", answer: "3000" }] })).toEqual({
          ok: false,
          message: "Question q1 is not open.",
          closed: true,
        })
      }),
    ))

  test("the form's submit sends every answer given as one message; a blank one stays open, another form's reply is ignored", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        yield* plugin.call({ questions: [port, { question: "Keep the --legacy flag?", assume: "yes" }] })
        yield* plugin.call({ questions: [{ question: "Which test runner?", assume: "bun test" }, { question: "Fourth?", assume: "no" }] })
        yield* plugin.submit("ses_root", { q0: "a built-in question's answer" })
        yield* plugin.submit("ses_root", {
          "ask_user_async:q1": "3000",
          "ask_user_async:q2": "yes",
          "ask_user_async:q3": "vitest",
          "ask_user_async:q4": "",
        })
        yield* plugin.received("ses_root", 1)
        const [letter, ...more] = plugin.inbox("ses_root")
        expect(more).toEqual([])
        expect(letter?.text.split("\n")[0]).toBe("Answers to your background questions q1, q2 and q3:")
        expect(letter?.text.split("\n").at(-1)).toBe("Revise the work that rests on q1 and q3, and say what you changed; the rest are what you assumed.")
        expect((yield* plugin.open("ses_root")).map((question) => question.id)).toEqual(["q4"])
      }),
    ))

  test("a submit whose questions all closed elsewhere first (the digest page) is a quiet refusal per question, no warning, and sends nothing", () => {
    const logged: Array<readonly [string, string]> = []
    const logger = Logger.make(({ logLevel, message }) => void logged.push([logLevel, String(message)]))
    return scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        yield* plugin.call({ questions: [port, { question: "Keep the --legacy flag?", assume: "yes" }] })
        yield* plugin.reply("answer", { sessionID: "ses_root", answers: [{ id: "q1", answer: "3000" }, { id: "q2", answer: "no" }], via: "page" })
        yield* plugin.received("ses_root", 1)
        // The tray's form, open from before, is submitted after the page answered both.
        yield* plugin.submit("ses_root", { "ask_user_async:q1": "8080", "ask_user_async:q2": "yes" })
        // A later question's submit goes after it, so once that one lands the stale one was handled.
        yield* plugin.call({ questions: [{ question: "Which test runner?", assume: "bun test" }] })
        yield* plugin.submit("ses_root", { "ask_user_async:q3": "vitest" })
        yield* plugin.received("ses_root", 2)
        expect(plugin.inbox("ses_root")).toHaveLength(2)
        expect(logged.filter(([level]) => level === "Warn" || level === "Error")).toEqual([])
        expect(logged.filter(([, message]) => message.includes("was not open when the form was submitted"))).toEqual([
          ["Debug", "questions: ses_root:q1 was not open when the form was submitted; nothing sent"],
          ["Debug", "questions: ses_root:q2 was not open when the form was submitted; nothing sent"],
        ])
      }).pipe(Effect.provide(Logger.layer([logger])), Effect.provideService(References.MinimumLogLevel, "Debug")),
    )
  })

  test("two sessions' forms are two messages, each in the session that asked; a subagent's question shows with its parent's", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        yield* plugin.call({ questions: [port] })
        yield* plugin.call({ questions: [{ question: "Scan vendored code too?", assume: "no" }] }, "ses_child")
        const open = yield* plugin.open("ses_root", "ses_child")
        expect(open.map((question) => [question.sessionID, question.id])).toEqual([
          ["ses_root", "q1"],
          ["ses_child", "q1"],
        ])
        yield* plugin.submit("ses_child", { "ask_user_async:q1": "yes" })
        yield* plugin.submit("ses_root", { "ask_user_async:q1": "8080" })
        yield* plugin.received("ses_root", 1)
        yield* plugin.received("ses_child", 1)
        expect(plugin.inbox("ses_child").map((letter) => letter.description)).toEqual(["answered q1 · yes · ≠ differs from the assumption"])
        expect(plugin.inbox("ses_root").map((letter) => letter.description)).toEqual(["answered q1 · 8080 · = as assumed"])
      }),
    ))

  test("the root's one form answers its subagent too: the subagent gets its letter, the root its own and a notice naming the subagent", () =>
    scenario(
      Effect.gen(function* () {
        const sessions = MemoryCourier.empty("ses_root")
        MemoryCourier.child(sessions, { id: "ses_child", parentID: "ses_root", title: "implementor auth r1", agent: "implementor" })
        const plugin = yield* start(MemoryStore.empty(), sessions)
        yield* plugin.call({ questions: [port] })
        yield* plugin.call({ questions: [{ question: "Scan vendored code too?", assume: "no" }, { question: "Keep the cache?", assume: "yes" }] }, "ses_child")
        yield* plugin.submit("ses_root", { "ask_user_async:q1": "3000", "ask_user_async:ses_child:q1": "yes", "ask_user_async:ses_child:q2": "" })
        yield* plugin.received("ses_root", 2)
        yield* plugin.received("ses_child", 1)
        expect(plugin.inbox("ses_child").map((letter) => letter.description)).toEqual(["answered q1 · yes · ≠ differs from the assumption"])
        // The subagent's answers go first, so the root's own wake reads the notice too; the notice does not wake it.
        expect(sessions.inboxes.get("ses_root")?.map((message) => [message.letter.description, sessions.quiet.has(message.id)])).toEqual([
          ["implementor auth r1's question q1 answered · Scan vendored code too? → yes", true],
          ["answered q1 · 3000 · ≠ differs from the assumption", false],
        ])
        expect((yield* plugin.open("ses_root", "ses_child")).map((question) => [question.sessionID, question.id])).toEqual([["ses_child", "q2"]])
      }),
    ))

  test("a subagent's withdraw takes its question off the root's list", () =>
    scenario(
      Effect.gen(function* () {
        const sessions = MemoryCourier.empty("ses_root")
        MemoryCourier.child(sessions, { id: "ses_child", parentID: "ses_root", title: "implementor auth r1", agent: "implementor" })
        const plugin = yield* start(MemoryStore.empty(), sessions)
        yield* plugin.call({ questions: [port] }, "ses_child")
        expect((yield* plugin.open("ses_root", "ses_child")).map((question) => question.sessionID)).toEqual(["ses_child"])
        yield* plugin.call({ withdraw: ["q1"] }, "ses_child")
        expect(yield* plugin.open("ses_root", "ses_child")).toEqual([])
        expect(plugin.emitted.at(-1)).toEqual(["changed", { sessionID: "ses_child" }])
      }),
    ))

  test("a form submitted after some of its questions closed elsewhere answers the open ones alone; one whose questions all closed sends nothing", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        yield* plugin.call({ questions: [port, { question: "Keep the --legacy flag?", assume: "yes" }, { question: "Which test runner?", assume: "bun test" }] })
        // While the form shows: q1 is answered on the digest page, q2 withdrawn by the agent.
        yield* plugin.reply("answer", { sessionID: "ses_root", answers: [{ id: "q1", answer: "3000" }] })
        yield* plugin.call({ withdraw: ["q2"] })
        yield* plugin.submit("ses_root", { "ask_user_async:q1": "8080", "ask_user_async:q2": "no", "ask_user_async:q3": "vitest" })
        yield* plugin.received("ses_root", 2)
        const [, letter, ...more] = plugin.inbox("ses_root")
        expect(more).toEqual([])
        expect(letter?.text.split("\n")[0]).toMatch(/^Answer to your background question q3 /)
        expect(letter?.text).toContain("A: vitest")
        expect(yield* plugin.open("ses_root")).toEqual([])
        // A stale form of the same questions, submitted again: nothing more reaches the session.
        yield* plugin.submit("ses_root", { "ask_user_async:q3": "jest" })
        yield* plugin.call({ questions: [{ question: "Fifth?", assume: "no" }] })
        yield* plugin.submit("ses_root", { "ask_user_async:q4": "yes" })
        yield* plugin.received("ses_root", 3)
        expect(plugin.inbox("ses_root").map((sent) => sent.text).filter((text) => text.includes("jest"))).toEqual([])
      }),
    ))

  test("the form's dismiss (ctrl+x) alone closes the question and sends nothing; the assumed choice with a note sends the note on it", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        yield* plugin.call({ questions: [port, { question: "Keep the --legacy flag?", assume: "yes" }] })
        yield* plugin.submit("ses_root", { "ask_user_async:q1": "ask_user_async:dismiss", "ask_user_async:q2": "" })
        yield* Effect.suspend(() => plugin.open("ses_root")).pipe(
          Effect.flatMap((open) => (open.length === 1 ? Effect.void : Effect.fail("not yet"))),
          Effect.retry({ schedule: Schedule.spaced("10 millis"), times: 100 }),
          Effect.orDie,
        )
        expect((yield* plugin.open("ses_root")).map((question) => question.id)).toEqual(["q2"])
        expect(plugin.waking("ses_root")).toEqual([])
        yield* plugin.submit("ses_root", { "ask_user_async:q2": "yes (note: drop it next release)" })
        yield* plugin.received("ses_root", 2)
        expect(plugin.waking("ses_root").map((letter) => letter.text.split("\n").slice(-2))).toEqual([
          ["A: yes (note: drop it next release)", "This is what you assumed: carry on."],
        ])
        expect(yield* plugin.open("ses_root")).toEqual([])
      }),
    ))

  test("dismiss drops the question and the agent is told nothing", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        yield* plugin.call({ questions: [port] })
        expect(yield* plugin.reply("dismiss", { sessionID: "ses_root", id: "q1" })).toEqual({ ok: true })
        expect(yield* plugin.open("ses_root")).toEqual([])
        expect(plugin.waking("ses_root")).toEqual([])
        expect(plugin.emitted.length).toBe(2)
      }),
    ))

  test("another plugin asks over the RPC, reads the answer the form gave, and withdraws it; the session is sent nothing", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        const ask = { sessionID: "ses_root", plugin: "dotfiles-opencode.pool", key: "hold-1", question: "Claim it?", options: [{ label: "Claim it" }, { label: "Don't claim" }], assume: "Don't claim" }
        const call = (name: string, input: unknown) => plugin.method(name).pipe(Effect.flatMap((handler) => handler(input)), Effect.orDie)
        expect(yield* call("askFor", ask)).toEqual({ ok: true })
        expect(yield* call("askFor", ask)).toEqual({ ok: true })
        expect((yield* plugin.open("ses_root")).map((question) => question.id)).toEqual(["q1"])
        expect(yield* plugin.reply("answer", { sessionID: "ses_root", answers: [{ id: "q1", answer: "Claim it" }] })).toEqual({ ok: true })
        expect(yield* call("asked", { plugin: "dotfiles-opencode.pool" })).toEqual({ questions: [{ sessionID: "ses_root", id: "q1", key: "hold-1", answer: "Claim it" }] })
        expect(plugin.waking("ses_root")).toEqual([])
        expect(yield* call("withdrawFor", { plugin: "dotfiles-opencode.pool", key: "hold-1" })).toEqual({ ok: true })
        expect(yield* call("asked", { plugin: "dotfiles-opencode.pool" })).toEqual({ questions: [] })
        expect(((yield* call("askFor", { plugin: "x" })) as { ok: boolean }).ok).toBe(false)
      }),
    ))

  test("a malformed request is refused, not a failure", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        const reply = yield* plugin.reply("answer", { sessionID: "ses_root" })
        expect(reply.ok).toBe(false)
        expect(reply.message).toStartWith("malformed request: ")
      }),
    ))

  test("a refused delivery keeps the answer, and the next start sends it once", () =>
    scenario(
      Effect.gen(function* () {
        const sheets = MemoryStore.empty()
        const sessions = MemoryCourier.empty("ses_root")
        const first = yield* start(sheets, sessions)
        yield* first.call({ questions: [port] })
        sessions.refusing.set("ses_root", "the session is reverting")
        expect(yield* first.reply("answer", { sessionID: "ses_root", answers: [{ id: "q1", answer: "3000" }] })).toEqual({
          ok: false,
          message: "The answer is saved and goes when the session takes it: the session is reverting",
        })
        sessions.refusing.delete("ses_root")
        const again = yield* start(sheets, sessions)
        // The resend runs in the background: wait for the message.
        yield* Effect.suspend(() => (again.inbox("ses_root").length === 0 ? Effect.fail("none yet") : Effect.void)).pipe(
          Effect.retry({ schedule: Schedule.spaced("10 millis"), times: 100 }),
        )
        expect(again.inbox("ses_root").map((letter) => letter.description)).toEqual(["answered q1 · 3000 · ≠ differs from the assumption"])
        expect(sheets.sheets.get("ses_root")?.rows).toEqual([])
      }),
    ))

  test("a deleted session's questions go", () =>
    scenario(
      Effect.gen(function* () {
        const sheets = MemoryStore.empty()
        const plugin = yield* start(sheets)
        yield* plugin.call({ questions: [port] })
        yield* plugin.deleteSession("ses_root")
        yield* Effect.suspend(() => (sheets.sheets.has("ses_root") ? Effect.fail("present") : Effect.void)).pipe(
          Effect.retry({ schedule: Schedule.spaced("10 millis"), times: 100 }),
        )
        expect(sheets.sheets.has("ses_root")).toBe(false)
      }),
    ))

  test("an archived (ended) subagent's questions go, and the root is told they changed", () =>
    scenario(
      Effect.gen(function* () {
        const sheets = MemoryStore.empty()
        const plugin = yield* start(sheets)
        yield* plugin.call({ questions: [port] }, "ses_child")
        yield* plugin.archiveSession("ses_child")
        yield* Effect.suspend(() => (sheets.sheets.has("ses_child") ? Effect.fail("present") : Effect.void)).pipe(
          Effect.retry({ schedule: Schedule.spaced("10 millis"), times: 100 }),
          Effect.orDie,
        )
        expect(yield* plugin.open("ses_root", "ses_child")).toEqual([])
        expect(plugin.emitted.at(-1)).toEqual(["changed", { sessionID: "ses_child" }])
      }),
    ))
})

/** The plugin's storage over `entries`, as the fork's is (setIf over the stored rev), or as an older fork's: no setIf. */
const storageOf = (entries: Map<string, Schema.Json>, conditional: boolean) => {
  const plain = {
    get: (key: string) => Effect.sync(() => entries.get(key)),
    set: (key: string, value: Schema.Json) => Effect.sync(() => void entries.set(key, value)),
    remove: (key: string) => Effect.sync(() => void entries.delete(key)),
    scan: () => Effect.succeed({ entries: [] }),
  }
  const setIf = (key: string, value: Schema.Json) => Effect.sync(() => (entries.set(key, value), true))
  return Option.getOrElse(Option.as(Option.liftPredicate(plain, () => conditional), { ...plain, setIf }), () => plain)
}

describe("a fork without storage.setIf (older than this plugin)", () => {
  // The fork's loader runs each plugin's start under Effect.exit and logs "failed to load plugin" for one that fails,
  // then goes on to the next (packages/core/src/plugin.ts `load`; its packages/core/test/plugin-failure.test.ts keeps
  // the healthy plugins beside a failed one). So the questions plugin's start failing is the whole of it.
  test("the questions plugin's start fails and says why, and writes nothing; on a fork with setIf it starts", () =>
    scenario(
      Effect.gen(function* () {
        const sessions = MemoryCourier.empty("ses_root")
        const entries = new Map<string, Schema.Json>()
        const over = (conditional: boolean) => Option.some(storageOf(entries, conditional))
        const old = yield* Effect.exit(start(MemoryStore.empty(), sessions, over(false)))
        expect(Exit.isFailure(old)).toBe(true)
        expect(Exit.match(old, { onSuccess: () => "", onFailure: Cause.pretty })).toContain("this OpenCode build has no storage.setIf, so an answer cannot close its question once")
        expect(entries.size).toBe(0)
        const plugin = yield* start(MemoryStore.empty(), sessions, over(true))
        expect(yield* plugin.call({ questions: [port] })).toContain("q1")
      }),
    ))
})

describe("the records of one kernel cell (every call shares the cell's message and call id)", () => {
  /** A small seeded generator (mulberry32), so a failing sequence replays from its seed. */
  const randomOf = (seed: number) => {
    let state = seed >>> 0
    return () => {
      state = (state + 0x6d2b79f5) >>> 0
      let t = state
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }
  const IDS = ["q1", "q2", "q3", "q4", "q5"]
  const ASKED = [port, { question: "Keep telemetry?", assume: "yes" }]
  const decodeId = (record: Schema.Json) => Option.map(Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }))(record), (each) => each.id)
  const ROWS = ["next", "rows", "kept", "rev"]

  test("a generated sequence of asks, withdrawals, answers and dismissals made inside ONE cell: one record per write, each id its own, and the fold of the log equals the store after every step", () =>
    scenario(
      Effect.forEach(
        Array.from({ length: 30 }, (_, seed) => seed + 1),
        (seed) =>
          Effect.gen(function* () {
            const sheets = MemoryStore.empty()
            const sessions = MemoryCourier.empty("ses_root", "ses_child")
            const plugin = yield* start(sheets, sessions)
            const store = Context.get(yield* Layer.build(MemoryStore.layer(sheets)), QuestionStore)
            const random = randomOf(seed)
            const pick = <A,>(values: ReadonlyArray<A>): A => Arr.getUnsafe(values, Math.floor(random() * values.length))
            const fromCalls: Array<Schema.Json> = []
            for (let step = 0; step < 20; step++) {
              const roll = random()
              const label = `seed ${seed} step ${step}`
              if (roll < 0.35) fromCalls.push(...(yield* plugin.recorded({ questions: [pick(ASKED)] })))
              else if (roll < 0.5) fromCalls.push(...(yield* plugin.recorded({ withdraw: [pick(IDS)], why: "no longer matters" })))
              else if (roll < 0.6) fromCalls.push(...(yield* plugin.recorded({ questions: [pick(ASKED)], withdraw: [pick(IDS)] })))
              else if (roll < 0.85) yield* Effect.ignore(plugin.reply("answer", { sessionID: "ses_root", answers: [{ id: pick(IDS), answer: "yes" }] }))
              else yield* Effect.ignore(plugin.reply("dismiss", { sessionID: "ses_root", id: pick(IDS) }))
              const letters = (sessions.inboxes.get("ses_root") ?? []).flatMap((message) => recordsIn(message.letter))
              const records = [...fromCalls, ...letters]
              const ids = records.flatMap((record) => Option.toArray(decodeId(record)))
              const folded = entryOf(storesObserved(records).questions, "ses_root", jsonOf(EMPTY))
              const stored = jsonOf(yield* store.read("ses_root"))
              expect([label, fieldsOf(folded, ROWS), new Set(ids).size === ids.length]).toEqual([label, fieldsOf(stored, ROWS), true])
            }
          }),
        { discard: true },
      ),
    ))

  test("a call inside the cell that wrote nothing (a withdrawal of what is already withdrawn) adds no record", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        const asked = yield* plugin.recorded({ questions: [port] })
        const withdrawn = yield* plugin.recorded({ withdraw: ["q1"] })
        const again = yield* plugin.recorded({ withdraw: ["q1"] })
        expect({ asked: asked.length, withdrawn: withdrawn.length, again: again.length }).toEqual({ asked: 1, withdrawn: 1, again: 0 })
      }),
    ))
})
