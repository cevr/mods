// @reads all
// @reads-reason computed read at cmd/queue/server.test.ts: yield* Effect.suspend(() => (existsSync(FileStore.fileOf(dir, "ses_root")) ? Effect.fail("present") : Eff
// The plugin seam: the composition root on a stand-in host, over the memory
// store and the file store. It checks what OpenCode sees: the queue tool's
// answers and refusals, the RPC's answer after a call, a subagent's queue kept
// apart from its parent's, and a deleted session's queue going.
// tests/queue.test.ts runs it in OpenCode, directly and from a kernel cell.
import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Tool } from "@opencode/plugin/effect"
import { Array as Arr, Clock, Context, Data, DateTime, Effect, Layer, Match, Option, Queue, Schedule, Schema, type Scope, Stream } from "effect"
import * as MemoryStore from "@dotfiles/opencode-queue/memory/store"
import { type ItemInput, NEEDS_ASK, WAITING_ON } from "@dotfiles/opencode-queue/item"
import { QUEUE, type QueueInput, Snapshot } from "@dotfiles/opencode-queue/queue"
import * as FileStore from "@dotfiles/opencode-queue/filestore/store"
import * as Fresh from "@dotfiles/opencode-queue/fresh"
import { QueueHost, QueueStore } from "@dotfiles/opencode-queue/service"
import { foldLogRecords } from "../../mods/log-view/fold.ts"
/** A record's id. */
const decodeId = (record: Schema.Json) => Option.map(Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }))(record), (each) => each.id)
import QueuePlugin, { live, make, Options, QUESTIONS_ANSWERED } from "./server.ts"

type Host = Parameters<(typeof QueuePlugin)["effect"]>[0]
type Handler = (input: unknown) => Effect.Effect<unknown>

/** The queue tool as the host's editor receives it: only what the tests read. */
interface Added {
  readonly name: string
  readonly description: string
  readonly options?: { readonly codemode?: boolean }
  readonly execute: (input: QueueInput, context: unknown) => Effect.Effect<{ readonly content: ReadonlyArray<Tool.Content> }, Tool.Error>
}

/** A synthetic message as the plugin puts it into a session. */
interface Synthetic {
  readonly sessionID: string
  readonly text: string
  readonly description: string
  readonly delivery: string
  readonly resume: boolean
  readonly metadata: { readonly plugin: string; readonly kind: string; readonly record?: Schema.Json }
}

/** The log record a tool result carries in its metadata, if it carries one. */
const recordOf = Schema.decodeUnknownOption(Schema.Struct({ metadata: Schema.Struct({ record: Schema.Json }) }))

const scenario = <A, E>(body: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(body))

/** The plugin started on a stand-in host: the tool it added, a call of it per session, its RPC, and a session deletion. */
/**
 * The owner questions the stand-in questions plugin knows, by `<session>:<id>`, as its `answered` says each; one it does
 * not hold is unknown. `down`: the plugin does not answer.
 */
type Questions = ReadonlyMap<string, "open" | "answered"> | "down"

/** A memory store of its own, empty. */
const fresh = () => MemoryStore.layer(MemoryStore.empty())

const start = (options: Record<string, unknown> = {}, externals: Parameters<typeof make>[0] = fresh, questions: Questions = new Map()) =>
  Effect.gen(function* () {
    const rpc: Record<string, Record<string, Handler>> = {}
    const deletions = yield* Queue.unbounded<{ readonly type: "session.deleted"; readonly data: { readonly sessionID: string } }>()
    const replies = yield* Queue.unbounded<{ readonly type: "form.replied"; readonly data: { readonly sessionID: string; readonly answer: Readonly<Record<string, string>> } }>()
    const synthetic: Array<Synthetic> = []
    let added: Added | undefined
    const host = {
      options,
      tool: {
        transform: (callback: (editor: { add: (tool: Added) => void }) => void) =>
          Effect.sync(() => {
            callback({ add: (tool) => void (added = tool) })
            return { dispose: Effect.void }
          }),
      },
      event: {
        // Each subscriber reads its own events: the form's submits, or the deletions.
        subscribe: ({ types }: { readonly types: ReadonlyArray<string> }) =>
          Option.match(Option.liftPredicate(types, (each) => each.includes("form.replied")), {
            onSome: () => Stream.fromQueue(replies),
            onNone: () => Stream.fromQueue(deletions),
          }),
      },
      session: { synthetic: (input: Synthetic) => Effect.sync(() => void synthetic.push(input)) },
      // The client: only the questions plugin's `answered` is called, on the questions `questions` holds.
      rpc: Object.assign(
        (definition: { readonly id: string }) => ({
          answered: (input: { readonly sessionID: string; readonly id: string }) =>
            Option.match(Option.liftPredicate(questions, (known): known is ReadonlyMap<string, "open" | "answered"> => known !== "down" && definition.id === QUESTIONS_ANSWERED.id), {
              onNone: () => Effect.fail("no such rpc"),
              onSome: (known) => Effect.succeed({ state: Option.getOrElse(Option.fromNullishOr(known.get(`${input.sessionID}:${input.id}`)), () => "unknown"), id: input.id }),
            }),
        }),
        {
          register: (definition: { readonly id: string }, handlers: Record<string, Handler>) =>
            Effect.sync(() => {
              rpc[definition.id] = handlers
              return { dispose: Effect.void, events: { emit: () => Effect.void } }
            }),
        },
      ),
    } as unknown as Host
    yield* make(externals).effect(host)
    const tool = added
    if (tool === undefined) return yield* Effect.die(new Error("the queue tool was not added"))
    const handler = rpc[QUEUE.id]?.get
    if (handler === undefined) return yield* Effect.die(new Error(`not registered: ${QUEUE.id}`))
    const execute = (input: QueueInput, sessionID = "ses_root") =>
      tool.execute(input, { sessionID, agent: "build", messageID: "msg_1", id: "call_1", progress: () => Effect.void })
    const call = (input: QueueInput, sessionID?: string) =>
      execute(input, sessionID).pipe(Effect.map((result) => result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")))
    const fail = (input: QueueInput, sessionID?: string) => Effect.flip(execute(input, sessionID)).pipe(Effect.map((error) => error.message))
    const get = (sessionID: string) => handler({ sessionID }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Snapshot)), Effect.orDie)
    const deleteSession = (sessionID: string) => Queue.offer(deletions, { type: "session.deleted", data: { sessionID } })
    /** The host's form submit, in the session on screen. */
    const reply = (answer: Readonly<Record<string, string>>, sessionID = "ses_root") => Queue.offer(replies, { type: "form.replied", data: { sessionID, answer } })
    /** The synthetic messages sent so far, once there are `count`. */
    const sent = (count: number) =>
      Effect.suspend(() => Effect.fromOption(Option.liftPredicate([...synthetic], (all) => all.length >= count))).pipe(
        Effect.retry({ schedule: Schedule.spaced("10 millis"), times: 200 }),
        Effect.orDie,
      )
    /** The RPC's `answer`, as the digest page calls it. */
    const answer = (input: Parameters<Handler>[0]) => Effect.suspend(() => Option.match(Option.fromUndefinedOr(rpc[QUEUE.id]?.answer), { onNone: () => Effect.die(new Error("no answer method")), onSome: (each) => each(input) }))
    /** A call of its own (its own message and call id), as the host runs each: the record it wrote, none when refused. */
    let calls = 0
    const recorded = (input: QueueInput, sessionID = "ses_root") =>
      Effect.suspend(() => {
        calls += 1
        return tool.execute(input, { sessionID, agent: "build", messageID: `msg_law${calls}`, id: `call_law${calls}`, progress: () => Effect.void })
      }).pipe(
        Effect.map((result) => Option.toArray(Option.map(recordOf(result), (carried) => carried.metadata.record))),
        Effect.orElseSucceed((): ReadonlyArray<Schema.Json> => []),
      )
    /**
     * A call inside one kernel cell: every call of a cell shares its message and its call id (the kernel's), so this
     * is one more of the cell's calls, and the record it wrote; none when refused or when it wrote nothing.
     */
    const inCell = (input: QueueInput, cell = 1, sessionID = "ses_root") =>
      tool.execute(input, { sessionID, agent: "build", messageID: `msg_cell${cell}`, id: `call_cell${cell}`, progress: () => Effect.void }).pipe(
        Effect.map((result) => Option.toArray(Option.map(recordOf(result), (carried) => carried.metadata.record))),
        Effect.orElseSucceed((): ReadonlyArray<Schema.Json> => []),
      )
    /** The records the plugin's synthetic messages carried, from the `from`th on. */
    const notedRecords = (from: number) => synthetic.slice(from).flatMap((each) => Option.toArray(Option.fromUndefinedOr(each.metadata.record)))
    const noted = () => synthetic.length
    return { tool, call, fail, get, deleteSession, reply, sent, answer, recorded, inCell, notedRecords, noted }
  })

/** A small seeded generator (mulberry32) of numbers in [0, 1), so a failing sequence replays from its seed. */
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

const MARKS = { "needs-you": "!", running: "●", waiting: "…", scheduled: "◷", next: "○", done: "✓" }

/** A read's answer as it was before updates answered only their change, written out again: a read keeps it byte for byte. */
const wholeQueue = (items: Snapshot["items"]): string =>
  Arr.match(items, {
    onEmpty: () => "The queue is empty.",
    onNonEmpty: (held) =>
      [
        `Queue (${held.length}):`,
        ...held.map((item) =>
          [
            `${MARKS[item.state]} ${item.id} [${item.state}]: ${item.text}`,
            ...Arr.fromNullishOr(item.at).map((at) => `at ${at}`),
            ...Arr.fromNullishOr(item.after).map((ids) => `after ${ids.join(", ")}`),
            ...Arr.fromNullishOr(item.on).flatMap((on) => Object.entries(on).map(([outcome, next]) => `on ${outcome} ⇥ ${next}`)),
          ].join(" · "),
        ),
      ].join("\n"),
  })

describe("the options", () => {
  test("dir defaults under the state directory", () => {
    const decode = Schema.decodeUnknownSync(Options)
    expect(decode({}).dir).toEndWith("/opencode-queue")
    expect(decode({ dir: undefined }).dir).toEndWith("/opencode-queue")
    expect(decode({ dir: "/q" })).toEqual({ dir: "/q" })
  })

  test("a malformed option stops the plugin and says which", async () => {
    const exit = await Effect.runPromise(Effect.exit(Effect.scoped(start({ dir: 7 }))))
    const reason = exit._tag === "Failure" ? exit.cause.reasons[0] : undefined
    const message = reason?._tag === "Die" && reason.defect instanceof Error ? reason.defect.message : ""
    expect(message).toStartWith("dotfiles-opencode.queue: invalid options: ")
    expect(message).toContain('at ["dir"]')
  })
})

describe("the queue tool", () => {
  test("is a direct tool named queue that tells the agent to link subagent sessions", () =>
    scenario(
      Effect.gen(function* () {
        const { tool } = yield* start()
        expect(tool.name).toBe("queue")
        expect(tool.options).toEqual({ codemode: false })
        expect(tool.description).toContain("session set to its sessionID")
        expect(tool.description).toContain("Prefer a patch")
      }),
    ))

  test("a call answers the queue, and the RPC answers it with a new revision", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({}, fresh, new Map([["ses_root:q1", "open"]]))
        expect(yield* plugin.get("ses_root")).toEqual({ revision: 0, items: [] })
        expect(
          yield* plugin.call({
            set: [
              { id: "pool", text: "Sidebar pool worker", state: "running", session: "ses_child" },
              { id: "panes", text: "Close old Claude panes", state: "needs-you", ask: "q1" },
            ],
          }),
        ).toBe("Queue: 2 open (1 needs-you, 1 running). Changed:\n● pool [running]: Sidebar pool worker · session ses_child\n! panes [needs-you]: Close old Claude panes · ask q1")
        const first = yield* plugin.get("ses_root")
        expect(first.revision).toBe(1)
        expect(first.items.map((item) => [item.id, item.state])).toEqual([
          ["pool", "running"],
          ["panes", "needs-you"],
        ])
        yield* plugin.call({ upsert: [{ id: "panes", state: "done" }] })
        const second = yield* plugin.get("ses_root")
        expect(second.revision).toBe(2)
        expect(second.items[1]?.state).toBe("done")
        expect(second.items[1]?.doneAt).toBeNumber()
        // The same change again changes nothing, and the revision stays.
        yield* plugin.call({ upsert: [{ id: "panes", state: "done" }] })
        expect((yield* plugin.get("ses_root")).revision).toBe(2)
      }),
    ))

  test("a subagent's calls keep its own queue, never its parent's", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        yield* plugin.call({ set: [{ id: "a", text: "Parent's", state: "next" }] })
        yield* plugin.call({ set: [{ id: "b", text: "Child's", state: "running" }] }, "ses_child")
        expect((yield* plugin.get("ses_root")).items.map((item) => item.id)).toEqual(["a"])
        expect((yield* plugin.get("ses_child")).items.map((item) => item.id)).toEqual(["b"])
      }),
    ))

  test("law: a change answers in the size of what it changed, naming every changed item and no other; a read answers the whole queue as before", () =>
    scenario(
      Effect.forEach(Array.from({ length: 60 }, (_, seed) => seed), (seed) =>
        Effect.gen(function* () {
          const plugin = yield* start()
          const random = randomOf(seed + 1)
          const ids = Array.from({ length: 48 }, (_, index) => `item-${String(index).padStart(2, "0")}`)
          const some = (chance: number) => ids.filter(() => random() < chance)
          /** An item of a random state; a waiting one links to other items by id, which an answer must not name. */
          const written = (id: string): ItemInput => {
            const state = ["running", "next", "done", "scheduled", "waiting"][Math.floor(random() * 5)] ?? "next"
            const others = some(0.3).filter((other) => other !== id)
            const text = `Rework the thing number ${Math.floor(random() * 3)} ${"and say how it went ".repeat(4)}`
            return { id, text, state, at: "2099-01-01T00:00:00Z", after: others.slice(0, 3), on: { accepted: others[3] ?? "land" } }
          }
          // 0 to 40 items: the seeds walk the sizes, both ends included.
          yield* plugin.call({ set: ids.slice(0, seed % 41).map(written) })
          yield* Effect.forEach(Array.from({ length: 12 }, (_, step) => step), () =>
            Effect.gen(function* () {
              const before = (yield* plugin.get("ses_root")).items
              const held = before.map((item) => item.id)
              const wrote = some(0.06)
              const restated = held.filter((id) => !wrote.includes(id) && random() < 0.2)
              const removed = held.filter((id) => !wrote.includes(id) && !restated.includes(id) && random() < 0.05)
              const kept = held.filter((id) => !wrote.includes(id) && !removed.includes(id))
              const upsert = [...wrote.map(written), ...restated.map((id) => ({ id }))]
              // A set of the same change: the items kept restated by id, a removed one left out. An empty patch is a read.
              const change = Option.match(Option.liftPredicate(upsert, () => random() < 0.5 && upsert.length + removed.length > 0), {
                onNone: (): QueueInput => ({ set: [...kept.map((id) => ({ id })), ...wrote.map(written)] }),
                onSome: (upsert): QueueInput => ({ upsert, remove: removed }),
              })
              const said = yield* plugin.call(change)
              const after = (yield* plugin.get("ses_root")).items
              const was = new Map(before.map((item) => [item.id, item]))
              const is = new Map(after.map((item) => [item.id, item]))
              const changed = ids.filter((id) => !Bun.deepEquals(was.get(id), is.get(id), true))
              expect({ seed, named: ids.filter((id) => said.includes(id)) }).toEqual({ seed, named: changed })
              expect(said.length).toBeLessThanOrEqual(120 + 200 * changed.length)
              expect(said.split("\n")).toHaveLength(1 + changed.length)
              const read = yield* plugin.call({})
              expect(read).toBe(wholeQueue(after))
              expect(yield* plugin.call({ upsert: [], remove: [] })).toBe(read)
            }), { discard: true })
        }), { discard: true }),
    ))

  test("a change counts the open items by state; one that changes nothing says so, and a removed item is named", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        const set = { set: [{ id: "a", text: "A", state: "running" }, { id: "b", text: "B", state: "next" }, { id: "c", text: "C", state: "next" }, { id: "d", text: "D", state: "done" }] }
        yield* plugin.call(set)
        expect(yield* plugin.call({ upsert: [{ id: "a", text: "A2" }] })).toBe("Queue: 3 open (1 running, 2 next). Changed:\n● a [running]: A2")
        expect(yield* plugin.call({ upsert: [{ id: "a" }] })).toBe("Queue: 3 open (1 running, 2 next). No item changed.")
        expect(yield* plugin.call({ remove: ["b"] })).toBe("Queue: 2 open (1 running, 1 next). Changed:\n- b removed")
        expect(yield* plugin.call({ set: [] })).toBe("Queue: nothing open. Changed:\n- a removed\n- c removed\n- d removed")
      }),
    ))

  test("a refused change is a tool error that says why, and changes nothing", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        yield* plugin.call({ set: [{ id: "a", text: "A", state: "next" }] })
        expect(yield* plugin.fail({ upsert: [{ id: "a", state: "blocked" }] })).toBe(
          'Item "a": unknown state "blocked". Use one of: needs-you, running, waiting, scheduled, next, done.',
        )
        expect(yield* plugin.fail({ remove: ["gone"] })).toBe('No item "gone" to remove. The queue holds: a.')
        expect(yield* plugin.get("ses_root")).toEqual({ revision: 1, items: [{ id: "a", text: "A", state: "next", owner: "mine" }] })
      }),
    ))

  test("a call that gives nothing reads the queue, and changes nothing", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        expect(yield* plugin.call({})).toBe("The queue is empty.")
        yield* plugin.call({ set: [{ id: "a", text: "A", state: "next" }] })
        expect(yield* plugin.call({})).toBe(yield* plugin.call({ upsert: [] }))
        expect(yield* plugin.call({})).toContain("A")
        expect(yield* plugin.get("ses_root")).toEqual({ revision: 1, items: [{ id: "a", text: "A", state: "next", owner: "mine" }] })
      }),
    ))

  test("calls at once each see the other's change", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        yield* Effect.all(
          ["a", "b", "c", "d"].map((id) => plugin.call({ upsert: [{ id, text: id, state: "next" }] })),
          { concurrency: "unbounded" },
        )
        const snapshot = yield* plugin.get("ses_root")
        expect(snapshot.revision).toBe(4)
        expect(snapshot.items.map((item) => item.id).sort()).toEqual(["a", "b", "c", "d"])
      }),
    ))
})

describe("what an item waits on", () => {
  test("a needs-you item with no ask, or a waiting item that names nothing, is refused saying what to do, and changes nothing", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        expect(yield* plugin.fail({ set: [{ id: "go", text: "Units 2-7", state: "needs-you", detail: "waits on your word" }] })).toBe(`Item "go": ${NEEDS_ASK}.`)
        expect(yield* plugin.fail({ set: [{ id: "go", text: "Units 2-7", state: "waiting", detail: "owner" }] })).toBe(`Item "go": ${WAITING_ON}.`)
        // A wait on a monitor named only in the text, or a session cleared with '': the refusal says which field takes it.
        const cleared = yield* plugin.fail({ set: [{ id: "go", text: "Waits on the install (monitor w1)", state: "waiting", session: "" }] })
        expect(cleared).toContain("wake to the id of the alarm or monitor")
        expect(cleared).toContain("at to an ISO time to look again")
        expect(cleared).toContain("'' names nothing")
        expect(yield* plugin.get("ses_root")).toEqual({ revision: 0, items: [] })
      }),
    ))

  test("an item naming an ask goes in only while it is an open owner question, of this session or the one its ref names", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({}, fresh, new Map([["ses_root:q1", "open"], ["ses_root:q2", "answered"], ["ses_other:q4", "open"]]))
        const go = (ask: string, state = "needs-you") => ({ upsert: [{ id: "go", text: "Units 2-7", state, ask }] })
        expect(yield* plugin.fail(go("q2"))).toBe(
          'Nothing changed: item "go" waits on ask q2, which the owner has answered. Act on the answer, then set the item done, or ask again (ask_user_async) and set ask to the new id.',
        )
        expect(yield* plugin.fail(go("q3", "waiting"))).toBe(
          'Nothing changed: item "go" names ask q3, which is not an open question of yours (never asked here, withdrawn, dismissed or put to another session). Ask it (ask_user_async) and set ask to its id, or say what the item waits on: after, session or at.',
        )
        expect(yield* plugin.fail(go("ses_root:q4"))).toContain("ask ses_root:q4, which is not an open question")
        expect((yield* plugin.get("ses_root")).revision).toBe(0)
        expect(yield* plugin.call(go("ses_other:q4"))).toBe("Queue: 1 open (1 needs-you). Changed:\n! go [needs-you]: Units 2-7 · ask ses_other:q4")
        expect(yield* plugin.call(go("q1", "waiting"))).toBe("Queue: 1 open (1 waiting). Changed:\n… go [waiting]: Units 2-7 · ask q1")
      }),
    ))

  test("a patch that keeps an ask since answered is refused; setting the item done is not", () =>
    scenario(
      Effect.gen(function* () {
        const questions = new Map<string, "open" | "answered">([["ses_root:q1", "open"]])
        const plugin = yield* start({}, fresh, questions)
        yield* plugin.call({ upsert: [{ id: "go", text: "Units 2-7", state: "needs-you", ask: "q1" }] })
        questions.set("ses_root:q1", "answered")
        expect(yield* plugin.fail({ upsert: [{ id: "go", text: "Units 2 to 7" }] })).toContain('item "go" waits on ask q1, which the owner has answered')
        expect(yield* plugin.call({ upsert: [{ id: "go", state: "done" }] })).toBe("Queue: nothing open. Changed:\n✓ go [done]: Units 2-7")
      }),
    ))

  test("a questions plugin that does not answer refuses an ask, saying to try again; an item naming none goes in", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({}, fresh, "down")
        expect(yield* plugin.fail({ set: [{ id: "go", text: "Units 2-7", state: "needs-you", ask: "q1" }] })).toBe(
          'Nothing changed: the questions plugin did not answer, so ask q1 of item "go" cannot be checked now; try again.',
        )
        expect(yield* plugin.call({ set: [{ id: "a", text: "A", state: "waiting", after: ["b"] }] })).toBe("Queue: 1 open (1 waiting). Changed:\n… a [waiting]: A")
      }),
    ))

  test("items stored before asks were asked for still load and show, and a patch of another item keeps them", () =>
    scenario(
      Effect.gen(function* () {
        const memory = MemoryStore.empty()
        const old: Snapshot = {
          revision: 3,
          items: [
            { id: "word", text: "Ledger units 2-7", state: "needs-you", owner: "mine", detail: "waits on your word" },
            { id: "review", text: "Owner review", state: "waiting", owner: "mine", detail: "owner" },
          ],
        }
        memory.queues.set("ses_root", old)
        const plugin = yield* start({}, () => MemoryStore.layer(memory))
        expect(yield* plugin.get("ses_root")).toEqual({ revision: 3, items: old.items })
        yield* plugin.call({ upsert: [{ id: "next", text: "Next", state: "next" }] })
        expect(yield* plugin.call({})).toBe(
          "Queue (3):\n! word [needs-you]: Ledger units 2-7 · waits on your word\n… review [waiting]: Owner review · owner\n○ next [next]: Next",
        )
        expect(yield* plugin.call({ upsert: [{ id: "word", state: "done" }] })).toContain("✓ word [done]: Ledger units 2-7")
      }),
    ))
})

describe("the owner's answer to an item", () => {
  test("the host form's submit reaches the session that owns the queue as one waking message, read in order; another form's keys send nothing", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start()
        yield* plugin.call({ set: [{ id: "pool", text: "Pool token", state: "next", choices: [{ label: "Rotate it" }, { label: "Keep it" }] }] })
        // The form opened in a subagent's session on screen still answers the root's queue its key names.
        yield* plugin.reply({ "ask_user_async:q1": "SQLite", "queue:ses_root:pool": "Rotate it" }, "ses_child")
        yield* plugin.reply({ "queue:ses_root:pool": "Wait for Friday" })
        expect(yield* plugin.sent(2)).toEqual([
          {
            sessionID: "ses_root",
            text: "Owner on queue item pool (Pool token): Rotate it",
            description: "Queue answer: pool",
            delivery: "steer",
            resume: true,
            metadata: {
              plugin: "dotfiles-opencode.queue",
              kind: "answer",
              record: expect.objectContaining({ v: 1, t: "queue.answer", sessionID: "ses_root", id: "pool", answer: "Rotate it" }),
            },
          },
          {
            sessionID: "ses_root",
            text: "Owner on queue item pool (Pool token): Wait for Friday",
            description: "Queue answer: pool",
            delivery: "steer",
            resume: true,
            metadata: {
              plugin: "dotfiles-opencode.queue",
              kind: "answer",
              record: expect.objectContaining({ v: 1, t: "queue.answer", sessionID: "ses_root", id: "pool", answer: "Wait for Friday" }),
            },
          },
        ])
        expect((yield* plugin.get("ses_root")).items.map((item) => item.answered)).toEqual([{ answer: "Wait for Friday", at: expect.any(Number) }])
      }),
    ))

  test("the RPC's answer sends as the form does, says what it replaced, and refuses an unknown item or a malformed call", () =>
    scenario(
      Effect.gen(function* () {
        const plugin = yield* start({}, fresh, new Map([["ses_root:q1", "open"]]))
        yield* plugin.call({ set: [{ id: "pool", text: "Pool token", state: "needs-you", ask: "q1", choices: [{ label: "Rotate it" }, { label: "Keep it" }] }] })
        expect(yield* plugin.answer({ sessionID: "ses_root", id: "pool", answer: "Rotate it" })).toEqual({ ok: true })
        expect(yield* plugin.answer({ sessionID: "ses_root", id: "pool", answer: "Keep it" })).toEqual({ ok: true, replaced: { answer: "Rotate it", at: expect.any(Number) } })
        expect((yield* plugin.sent(2)).map((each) => each.text)).toEqual(["Owner on queue item pool (Pool token): Rotate it", "Owner on queue item pool (Pool token): Keep it"])
        expect(yield* plugin.answer({ sessionID: "ses_root", id: "nope", answer: "x" })).toMatchObject({ ok: false })
        expect(yield* plugin.answer({ sessionID: "ses_root" })).toMatchObject({ ok: false, message: expect.stringContaining("malformed") })
      }),
    ))
})

/**
 * The bare packages server.ts reaches at run time, through every file it imports in this
 * checkout (types are erased, so `import type` counts for nothing).
 */
const runtimePackages = (entry: string) => {
  const transpiler = new Bun.Transpiler({ loader: "ts" })
  const seen = new Set<string>()
  const packages = new Set<string>()
  const visit = (file: string) => {
    if (seen.has(file)) return
    seen.add(file)
    for (const { path } of transpiler.scanImports(readFileSync(file, "utf8"))) {
      if (path.startsWith("node:")) continue
      if (path.startsWith(".") || path.startsWith("@dotfiles/")) visit(Bun.resolveSync(path, dirname(file)))
      else packages.add(path)
    }
  }
  visit(entry)
  return [...packages].sort()
}

describe("in OpenCode", () => {
  // OpenCode gives a plugin only `effect` and `@opencode/plugin`; any other package comes from
  // the checkout's node_modules links, which point nowhere in a copy of it, and one import that
  // does not resolve stops the whole plugin, queue RPC and tool included.
  test("the plugin needs no package at run time but what OpenCode provides", () => {
    const foreign = runtimePackages(fileURLToPath(new URL("server.ts", import.meta.url))).filter(
      (path) => !/^(effect|@opencode\/plugin)(\/|$)/.test(path),
    )
    expect(foreign).toEqual([])
  })
})

describe("on the file store", () => {
  const scratch = Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "queue-plugin-"))),
    (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  )

  test("a queue survives a restart, and a deleted session's queue goes", () =>
    scenario(
      Effect.gen(function* () {
        const dir = yield* scratch
        const first = yield* start({ dir }, live)
        yield* first.call({ set: [{ id: "a", text: "A", state: "scheduled", at: "2026-11-04T22:07:00Z" }] })
        const again = yield* start({ dir }, live)
        expect(yield* again.get("ses_root")).toEqual({
          revision: 1,
          items: [{ id: "a", text: "A", state: "scheduled", owner: "mine", at: "2026-11-04T22:07:00.000Z" }],
        })
        yield* again.deleteSession("ses_root")
        // The deletion is handled in the background: wait for the file to go.
        yield* Effect.suspend(() => (existsSync(FileStore.fileOf(dir, "ses_root")) ? Effect.fail("present") : Effect.void)).pipe(
          Effect.retry({ schedule: Schedule.spaced("10 millis"), times: 100 }),
        )
        expect(existsSync(FileStore.fileOf(dir, "ses_root"))).toBe(false)
      }),
    ))

  test("set replaces a queue file that does not decode; a patch reports it", () =>
    scenario(
      Effect.gen(function* () {
        const dir = yield* scratch
        const plugin = yield* start({ dir }, live)
        yield* Effect.promise(() => Bun.write(FileStore.fileOf(dir, "ses_root"), "{ broken"))
        expect(yield* plugin.fail({ remove: ["a"] })).toStartWith(`The queue could not be read: ${FileStore.fileOf(dir, "ses_root")}: `)
        yield* plugin.call({ set: [{ id: "a", text: "A", state: "next" }] })
        expect((yield* plugin.get("ses_root")).items.map((item) => item.id)).toEqual(["a"])
      }),
    ))
})


/**
 * The session log is the truth, and the queue a fold over it: after every step of a queue's life (a whole new list, a
 * patch in every state, an ask the owner answers, the owner's answer to an item, a staleness pass, the session's
 * deletion), folding the records written so far gives exactly the store's queue as `get` answers it: its revision and
 * each item's fields the record carries (id, text, state, ask, answer). Generated sequences, on the memory store and
 * on the file store, and the publish verifier's script as a fixed case.
 */
describe("the log's records fold to the store's queue", () => {
  /** One step of a queue's life: a tool call, the owner answering an ask, the owner's answer to an item, a staleness pass, the session's deletion. */
  type Step = Data.TaggedEnum<{
    Call: { readonly input: QueueInput }
    OwnerAnswersAsk: { readonly ask: string }
    AnswerItem: { readonly id: string; readonly answer: string }
    Sweep: {}
    DeleteSession: {}
  }>
  const Step = Data.taggedEnum<Step>()

  /** The store's queue through the record's fields. */
  const projected = (snapshot: Snapshot) => ({
    revision: snapshot.revision,
    items: snapshot.items.map((item) => ({
      id: item.id,
      text: item.text,
      state: item.state,
      ...Option.match(Option.fromUndefinedOr(item.ask), { onNone: () => ({}), onSome: (ask) => ({ ask }) }),
      ...Option.match(Option.fromUndefinedOr(item.answered), { onNone: () => ({}), onSome: (answered) => ({ answer: answered.answer }) }),
    })),
  })
  const folded = (records: ReadonlyArray<Schema.Json>) => Option.getOrElse(Option.fromUndefinedOr(foldLogRecords(records).queues.ses_root), () => ({ revision: 0, items: [] }))

  /** A store for one run: the plugin's store, the same store for the staleness pass, and how many removes it has done. */
  interface StoreKind {
    readonly name: string
    readonly make: Effect.Effect<{ readonly externals: Parameters<typeof make>[0]; readonly store: Layer.Layer<QueueStore>; readonly removes: () => number }, never, Scope.Scope>
  }
  /** `store` counting its removes, so a step can wait for the deletion the plugin handles in the background. */
  const counted = (store: Layer.Layer<QueueStore>) => {
    let removes = 0
    const layer = Layer.effect(
      QueueStore,
      Effect.map(QueueStore.use(Effect.succeed), (inner) => QueueStore.of({ ...inner, remove: (sessionID) => inner.remove(sessionID).pipe(Effect.tap(() => Effect.sync(() => void (removes += 1)))) })),
    ).pipe(Layer.provide(store))
    return { externals: () => layer, store, removes: () => removes }
  }
  const memoryKind: StoreKind = { name: "memory", make: Effect.sync(() => counted(MemoryStore.layer(MemoryStore.empty()))) }
  const fileKind: StoreKind = {
    name: "file",
    make: Effect.map(
      Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "queue-fold-"))),
        (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
      ),
      (dir) => counted(FileStore.layer(dir)),
    ),
  }

  /** One staleness pass over the root's queue as the plugin runs it, on the same store; its notes carry no record. */
  const sweepOnce = (store: Layer.Layer<QueueStore>) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const notes: Array<Option.Option<Schema.Json>> = []
      const host = Layer.succeed(
        QueueHost,
        QueueHost.of({
          roots: Effect.succeed([{ id: "ses_root", busy: false, updated: now }]),
          linked: () => Effect.succeed(Option.none()),
          wakes: () => Effect.succeed(Option.none()),
          questions: () => Effect.succeed(Option.none()),
          lost: () => Effect.succeed(Option.none()),
          note: (_sessionID, _text, _description, _wake, _kind, record) => Effect.sync(() => void notes.push(Option.fromUndefinedOr(record))),
        }),
      )
      const freshness = Context.get(yield* Layer.build(Fresh.layer.pipe(Layer.provide(host), Layer.provide(store))), Fresh.Freshness)
      yield* freshness.sweep
      return notes.flatMap(Option.toArray)
    })

  /** Play `steps` on a fresh plugin over `kind`; after each, the fold of the records so far equals the store. */
  const play = (kind: StoreKind, label: string, steps: ReadonlyArray<Step>, calls: "own" | "cell" = "own") =>
    Effect.gen(function* () {
      const { externals, store, removes } = yield* kind.make
      const questions = new Map<string, "open" | "answered">([["ses_root:q1", "open"], ["ses_root:q2", "open"], ["ses_root:q3", "open"]])
      const plugin = yield* start({}, externals, questions)
      let records: Array<Schema.Json> = []
      /** The ids of the records the tool's calls wrote: one per write the store made, never two alike. */
      const callIds: Array<string> = []
      /** The kernel cell the calls are made in. */
      let cell = 1
      for (const [index, step] of steps.entries()) {
        switch (step._tag) {
          case "Call":
          {
            const written = yield* Match.value(calls).pipe(Match.when("own", () => plugin.recorded(step.input)), Match.orElse(() => plugin.inCell(step.input, cell)))
            records.push(...written)
            callIds.push(...written.flatMap((record) => Option.toArray(decodeId(record))))
          }
            break
          case "OwnerAnswersAsk":
            questions.set(`ses_root:${step.ask}`, "answered")
            break
          case "AnswerItem": {
            const from = plugin.noted()
            yield* plugin.answer({ sessionID: "ses_root", id: step.id, answer: step.answer })
            records.push(...plugin.notedRecords(from))
            break
          }
          case "Sweep":
            records.push(...(yield* sweepOnce(store)))
            break
          case "DeleteSession": {
            const before = removes()
            yield* plugin.deleteSession("ses_root")
            // The deletion is handled in the background; the session's log goes with it.
            yield* Effect.suspend(() => Option.match(Option.liftPredicate(removes(), (count) => count > before), { onNone: () => Effect.fail("pending"), onSome: () => Effect.void })).pipe(
              Effect.retry({ schedule: Schedule.spaced("5 millis"), times: 200 }),
              Effect.orDie,
            )
            records = []
            callIds.splice(0, callIds.length)
            // A deleted session makes no more calls: the cell after is another session's life, its own message.
            cell += 1
            break
          }
        }
        const live = projected(yield* plugin.get("ses_root"))
        expect({ label, store: kind.name, step: index, did: step, queue: folded(records), distinct: new Set(callIds).size === callIds.length }).toEqual({ label, store: kind.name, step: index, did: step, queue: live, distinct: true })
      }
    })

  /** The publish verifier's script (I1): an item's ask the owner answers, then the item marked done beside a removal. */
  const verifierScript: ReadonlyArray<Step> = [
    Step.Call({ input: { set: [{ id: "task-1", text: "First", state: "next" }, { id: "task-2", text: "Wait for owner", state: "needs-you", ask: "q1" }] } }),
    Step.OwnerAnswersAsk({ ask: "q1" }),
    Step.Call({ input: { upsert: [{ id: "task-2", state: "done" }], remove: ["task-1"] } }),
  ]

  const IDS: Arr.NonEmptyReadonlyArray<string> = ["a", "b", "c"]
  const ASKS: Arr.NonEmptyReadonlyArray<string> = ["q1", "q2", "q3"]
  const STATES: Arr.NonEmptyReadonlyArray<string> = ["needs-you", "running", "waiting", "scheduled", "next", "done"]
  const AT = DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2099, 0, 1)))

  const generated = (seed: number, length: number): ReadonlyArray<Step> => {
    const random = randomOf(seed)
    const pick = <A>(values: Arr.NonEmptyReadonlyArray<A>): A => Option.getOrElse(Arr.get(values, Math.floor(random() * values.length)), () => Arr.headNonEmpty(values))
    /** `fields` with chance `chance`, else none. */
    const sometimes = <A extends object>(chance: number, fields: A): Partial<A> => Option.getOrElse(Option.liftPredicate(fields, () => random() < chance), (): Partial<A> => ({}))
    /** An item in `state`, naming what it waits on as that state asks (sometimes not, which a patch may keep). */
    const itemIn = (id: string, state: string, patch: boolean): ItemInput => {
      const text = `Item ${id} ${Math.floor(random() * 3)}`
      // A patch sometimes names only the state, keeping every other field the item has.
      const base: ItemInput = { id, state, ...sometimes(Number(!patch) * 0.5 + 0.5, { text }) }
      if (state === "needs-you") return { ...base, ...sometimes(0.8, { ask: pick(ASKS) }) }
      if (state === "waiting") {
        const on = Math.floor(random() * 5)
        if (on === 0) return { ...base, ask: pick(ASKS) }
        if (on === 1) return { ...base, after: [pick(IDS)] }
        if (on === 2) return { ...base, session: "ses_child" }
        if (on === 3) return { ...base, at: AT }
        return base
      }
      if (state === "scheduled") return { ...base, at: AT }
      // Leaving an ask state: sometimes clear the ask, mostly leave it for the item to keep.
      return { ...base, ...sometimes(0.2, { ask: "" }) }
    }
    return Array.from({ length }, (): Step => {
      const roll = random()
      if (roll < 0.15) {
        const ids = IDS.filter(() => random() < 0.6)
        return Step.Call({ input: { set: ids.map((id) => itemIn(id, pick(STATES), false)) } })
      }
      if (roll < 0.55) {
        const ids = IDS.filter(() => random() < 0.5)
        const removed = IDS.filter((id) => !ids.includes(id) && random() < 0.15)
        return Step.Call({ input: { upsert: ids.map((id) => itemIn(id, pick(STATES), true)), remove: removed } })
      }
      if (roll < 0.65) return Step.Call({ input: { remove: [pick(IDS)] } })
      if (roll < 0.75) return Step.OwnerAnswersAsk({ ask: pick(ASKS) })
      if (roll < 0.9) return Step.AnswerItem({ id: pick(IDS), answer: pick(["Yes", "No", " Rotate\n it "]) })
      if (roll < 0.96) return Step.Sweep()
      return Step.DeleteSession()
    })
  }

  for (const kind of [memoryKind, fileKind]) {
    test(`on the ${kind.name} store, the verifier's script folds to the store after every step`, () => scenario(play(kind, "verifier I1", verifierScript)))

    test(`on the ${kind.name} store, generated sequences fold to the store after every step`, () =>
      scenario(Effect.forEach(Array.from({ length: 40 }, (_, seed) => seed + 1), (seed) => play(kind, `seed ${seed}`, generated(seed, 24)), { discard: true })))

    // Every call of one kernel cell shares the cell's message and call id: each write the store made is still its own
    // record (its id carries the store's revision), and a call that wrote nothing (a host's retry of a write already
    // made, or a patch that changes nothing) adds none.
    test(`on the ${kind.name} store, generated sequences made inside ONE kernel cell fold to the store after every step, each record its own id`, () =>
      scenario(Effect.forEach(Array.from({ length: 40 }, (_, seed) => seed + 1), (seed) => play(kind, `cell seed ${seed}`, generated(seed, 24), "cell"), { discard: true })))

    test(`on the ${kind.name} store, a host retry of the same write inside one cell claims once`, () =>
      scenario(
        Effect.gen(function* () {
          const { externals } = yield* kind.make
          const plugin = yield* start({}, externals)
          const write = { set: [{ id: "a", text: "Item a", state: "running" }] }
          const first = yield* plugin.inCell(write)
          const retried = yield* plugin.inCell(write)
          expect({ first: first.length, retried: retried.length, revision: (yield* plugin.get("ses_root")).revision }).toEqual({ first: 1, retried: 0, revision: 1 })
        }),
      ))
  }
})
