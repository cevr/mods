// A running cell's row (mods/kernel/CELL-OUTLIVES-TURN.md (d), (h); its model: mods/wake/CellRow.tla): the line it holds
// is stored before the line runs, its letter names the lines not run, and the row goes once the letter is known to have
// arrived, or once the cell is stopped. A row with no line, as every build before this wrote it, keeps its rules and stays.
import { describe, expect } from "bun:test"
import { Context, Effect, Exit, Layer, Option, Schema, Scope } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import * as Handles from "../handle.ts"
import { layer, Registry, RETRY_MS, SESSION_BYTES, VALUE_BYTES } from "../registry.ts"
import * as MemoryCourier from "./courier.ts"
import * as MemoryStore from "./store.ts"

const SES = "ses_a"
const world = () => ({ handles: new Map<string, Handles.Handle>(), sessions: MemoryCourier.empty(SES), turns: new Map<string, number>() })
type World = ReturnType<typeof world>

const instance = (w: World, store: MemoryStore.MemoryWakes) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const registry = layer({
      server: "srv_1",
      location: "/work/app",
      live: () => Effect.succeed(true),
      busy: (sessionID) => Effect.sync(() => w.turns.has(sessionID)),
      turn: (sessionID) => Effect.sync(() => Option.fromUndefinedOr(w.turns.get(sessionID))),
    }).pipe(Layer.provide(Layer.merge(MemoryStore.layer(store), MemoryCourier.layer(w.sessions))))
    return { registry: Context.get(yield* Layer.buildWithScope(registry, scope), Registry), stop: Scope.close(scope, Exit.void) }
  })

/** A registry over a fresh world; `next` is the instance after this one is killed (its finalizer never ran). */
const started = Effect.gen(function* () {
  const w = world()
  const store = { ...MemoryStore.empty(), handles: w.handles }
  const { registry } = yield* instance(w, store)
  const next = Effect.gen(function* () {
    const after = yield* instance(w, store)
    yield* after.registry.start
    return after.registry
  })
  return { w, registry, next }
})

const texts = (w: World) => (w.sessions.inboxes.get(SES) ?? []).map((each) => each.letter.text)
const cell = (id: string, at: { readonly line?: number; readonly lines?: number; readonly call?: string } = { line: 3, lines: 9, call: "tools.slow" }) => ({ id, sessionID: SES, kind: "call" as const, tool: Option.some("continuation"), note: "Start the run", ...at })
const ended = (id: string, outcome: Handles.Outcome, value: Option.Option<Schema.Json> = Option.none()) => ({ id, outcome, value, to: Option.none() })
const told = TestClock.adjust(Handles.WINDOW_MS)

/** Rows as the build before this one stored them. */
const OLD = `[
  { "version": 1, "id": "cont_open", "session": "ses_a", "kind": "call", "owner": "srv_1//work/app/0", "tool": "continuation", "routine": false, "note": "left", "startedAt": 1, "turn": 1, "ended": 2, "phase": { "_tag": "Open" } },
  { "version": 1, "id": "cont_told", "session": "ses_a", "kind": "call", "owner": "srv_1//work/app/0", "tool": "continuation", "awaited": true, "phase": { "_tag": "Delivered", "disposition": "succeeded", "at": 5, "delivery": "msg_1", "mode": "wake" } }
]`
const Rows = Schema.fromJsonString(Schema.Array(Handles.Handle))
const asStored = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

describe("a running cell's row", () => {
  it.effect("a row an earlier build stored reads as it was; its open one is told as a call of the cell with no answer, and both stay", () =>
    Effect.gen(function* () {
      const rows = Schema.decodeUnknownSync(Rows)(OLD)
      expect(asStored(Schema.encodeSync(Rows)(rows))).toEqual(asStored(OLD))
      const { w, next } = yield* started
      for (const row of rows) w.handles.set(row.id, row)
      const registry = yield* next
      yield* told
      expect(texts(w)).toHaveLength(1)
      expect(texts(w)[0]).toContain("its server went (a stop, a kill or a restart); a call the cell made had no answer yet and may have acted (a kill() may have ended its command); nothing was rerun")
      expect(yield* registry.line({ id: "cont_open", line: 2 })).toBe(false)
      expect([...w.handles.values()].map((row) => [row.id, row.phase._tag])).toEqual([["cont_open", "Delivered"], ["cont_told", "Delivered"]])
      expect(yield* registry.get(SES, "cont_told")).toMatchObject({ state: "settled", disposition: "succeeded" })
    }).pipe(Effect.scoped),
  )

  it.effect("the line is stored when `line` returns, and the earlier line's call goes; a row not open takes none", () =>
    Effect.gen(function* () {
      const { w, registry } = yield* started
      yield* registry.open(cell("c1"))
      expect(yield* registry.line({ id: "c1", line: 4 })).toBe(true)
      const row = Option.fromUndefinedOr(w.handles.get("c1"))
      expect(Option.map(row, ({ line, lines }) => ({ line, lines }))).toEqual(Option.some({ line: 4, lines: 9 }))
      expect(Option.exists(row, (stored) => "call" in stored)).toBe(false)
      // A row with a line and no call is stored with no call, and reads back.
      expect(Option.map(row, (stored) => Schema.decodeUnknownSync(Handles.Handle)(Schema.encodeSync(Handles.Handle)(stored)))).toEqual(row)
      expect(yield* registry.line({ id: "c1", line: 4 })).toBe(true)
      yield* registry.settle(ended("c1", "succeeded"))
      expect(yield* registry.line({ id: "c1", line: 5 })).toBe(false)
      expect(yield* registry.line({ id: "never", line: 1 })).toBe(false)
    }).pipe(Effect.scoped),
  )

  it.effect("the row is kept while its letter is refused or parked, goes when the letter arrives, and is told once", () =>
    Effect.gen(function* () {
      const { w, registry } = yield* started
      w.sessions.refusing.set(SES, "busy disk")
      yield* registry.open(cell("c1"))
      yield* registry.settle(ended("c1", "succeeded", Option.some("the rest")))
      yield* told
      expect(texts(w)).toEqual([])
      expect(w.handles.has("c1")).toBe(true)
      w.sessions.refusing.clear()
      w.sessions.archived?.add(SES)
      yield* TestClock.adjust(RETRY_MS)
      expect(w.handles.has("c1")).toBe(true)
      w.sessions.archived?.clear()
      yield* registry.unpark(SES)
      yield* TestClock.adjust(RETRY_MS)
      expect(texts(w)).toHaveLength(1)
      expect(w.handles.has("c1")).toBe(false)
    }).pipe(Effect.scoped),
  )

  it.effect("a told cell's value is read by its id while this server runs, by its own session; after a restart the id is unknown", () =>
    Effect.gen(function* () {
      const { w, registry, next } = yield* started
      const long = "x".repeat(Handles.VALUE_CHARS + 1)
      yield* registry.open(cell("c1"))
      yield* registry.settle(ended("c1", "failed", Option.some(long)))
      yield* told
      expect(texts(w)[0]).toContain(long)
      expect(w.handles.size).toBe(0)
      expect(yield* registry.get(SES, "c1")).toEqual({ state: "settled", disposition: "failed", value: long })
      expect(yield* registry.get("ses_other", "c1")).toEqual({ state: "unknown" })
      expect(yield* (yield* next).get(SES, "c1")).toEqual({ state: "unknown" })
    }).pipe(Effect.scoped),
  )

  it.effect("a server that dies between a cell's settle and its letter, even one parked, loses none of the value: the next letter has it once, and it goes with the row", () =>
    Effect.gen(function* () {
      const { w, registry, next } = yield* started
      const said = "the rest\nand the last value"
      yield* registry.open(cell("c1"))
      yield* registry.settle({ ...ended("c1", "succeeded", Option.some(`${said}${"x".repeat(50)}`)), view: (text) => text.slice(0, said.length) })
      expect(Option.map(Option.fromUndefinedOr(w.handles.get("c1")), (row) => row.value)).toEqual(Option.some(said))
      // Killed before its letter; the next server's meets an archived session, and the one after it sends.
      w.sessions.archived?.add(SES)
      const second = yield* next
      yield* told
      expect(texts(w)).toEqual([])
      expect(yield* second.get(SES, "c1")).toEqual({ state: "settled", disposition: "succeeded", value: said })
      w.sessions.archived?.clear()
      yield* next
      yield* told
      expect(texts(w)).toHaveLength(1)
      expect(texts(w)[0]).toContain("  the rest\n  and the last value")
      expect(w.handles.size).toBe(0)
      yield* next
      yield* told
      expect(texts(w)).toHaveLength(1)
    }).pipe(Effect.scoped),
  )

  it.effect("a call's value is never stored with its row", () =>
    Effect.gen(function* () {
      const { w, registry } = yield* started
      yield* registry.open({ id: "h1", sessionID: SES, kind: "call", tool: Option.some("queue") })
      yield* registry.settle(ended("h1", "succeeded", Option.some("a call's answer")))
      expect(Option.exists(Option.fromUndefinedOr(w.handles.get("h1")), (row) => "value" in row)).toBe(false)
    }).pipe(Effect.scoped),
  )

  it.effect("a cell whose server was killed is told by its row's line; one settled lost says its words once", () =>
    Effect.gen(function* () {
      const { w, registry, next } = yield* started
      yield* registry.open(cell("c1"))
      const after = yield* next
      yield* told
      expect(texts(w)[0]).toContain(
        "its server went (a stop, a kill or a restart): stopped in line 3 (tools.slow), which may have run in part; lines 4 to 9 did not run; what the call answered is not known; nothing was rerun",
      )
      const words = Handles.lostCell({ line: 3, lines: 9, call: "tools.slow", answered: "b answered" })
      yield* after.open(cell("c2"))
      yield* after.settle(ended("c2", "lost", Option.some(words)))
      yield* told
      expect(texts(w)[1]?.split("stopped in line 3")).toHaveLength(2)
      expect(texts(w)[1]).toContain("lines 4 to 9 did not run; the call answered: b answered; nothing was rerun")
      expect(w.handles.size).toBe(0)
    }).pipe(Effect.scoped),
  )

  it.effect("the words follow what is known: the last line, one line left, no last line, no call", () =>
    Effect.sync(() => {
      expect(Handles.lostCell({ line: 9, lines: 9 })).toBe("stopped in line 9, which may have run in part")
      expect(Handles.lostCell({ line: 8, lines: 9 })).toBe("stopped in line 8, which may have run in part; line 9 did not run")
      expect(Handles.lostCell({ line: 2 })).toBe("stopped in line 2, which may have run in part; the lines after it did not run")
    }),
  )

  it.effect("one letter of many lost cells names each one's lines within its bound", () =>
    Effect.gen(function* () {
      const { w, registry, next } = yield* started
      const ids = Array.from({ length: 10 }, (_, at) => `cont_c661738ed2e${at}`)
      for (const id of ids) yield* registry.open({ ...cell(id), note: "n".repeat(100), startedAt: 1 })
      yield* next
      yield* told
      expect(texts(w)).toHaveLength(1)
      expect(texts(w)[0]?.length).toBeLessThanOrEqual(Handles.LETTER_CHARS)
      for (const id of ids) expect(texts(w)[0]).toContain(`${id} lost in line 3 (tools.slow); lines 4 to 9 did not run`)
    }).pipe(Effect.scoped),
  )

  it.effect("a stopped cell's row goes at once with no letter of its own, and what its turn left settled is still told", () =>
    Effect.gen(function* () {
      const { w, registry } = yield* started
      w.turns.set(SES, 1)
      yield* registry.open(cell("c1"))
      yield* registry.open(cell("c2"))
      w.turns.clear()
      yield* registry.ended(SES, 2)
      yield* registry.settle(ended("c1", "succeeded", Option.some("one")))
      yield* told
      expect(texts(w)).toEqual([])
      expect(yield* registry.cancel(SES, "c2")).toBe(true)
      yield* told
      expect(texts(w)).toHaveLength(1)
      expect(texts(w)[0]).toContain("c1")
      expect(w.handles.size).toBe(0)
      yield* registry.open(cell("c3"))
      expect(yield* registry.stopped(SES)).toEqual(["c3"])
      yield* told
      expect(texts(w)).toHaveLength(1)
      expect(w.handles.size).toBe(0)
    }).pipe(Effect.scoped),
  )

  it.effect("H13: a cell whose end is routine starts no turn and goes with the next letter; one that said something, failed or was awaited wakes once", () =>
    Effect.gen(function* () {
      const { w, registry } = yield* started
      const resumed = () => (w.sessions.inboxes.get(SES) ?? []).map((each) => each.resume)
      const ends = [
        { ...ended("quiet", "succeeded"), routine: true },
        ended("said", "succeeded", Option.some("the rest")),
        { ...ended("failed", "failed"), routine: true },
        { ...ended("awaited", "succeeded"), routine: true, awaited: true },
      ]
      for (const end of ends) {
        yield* registry.open(cell(end.id))
        yield* registry.settle(end)
        yield* told
      }
      expect(resumed()).toEqual([true, true, true])
      expect(texts(w)[0]).toContain("quiet")
      expect(w.handles.size).toBe(0)
    }).pipe(Effect.scoped),
  )

  it.effect("H13: the cap letter wakes for a running cell and names it; its routine end later starts no turn", () =>
    Effect.gen(function* () {
      const { w, registry } = yield* started
      w.turns.set(SES, 1)
      yield* registry.open(cell("c1"))
      w.turns.clear()
      yield* registry.ended(SES, 2)
      yield* TestClock.adjust(Handles.CAP_MS + 2)
      expect(texts(w)).toHaveLength(1)
      expect(texts(w)[0]).toContain("- c1 call continuation `Start the run` (a cell; it holds this session's kernel worker until it ends or is cancelled): still running after 10 min")
      yield* registry.settle({ ...ended("c1", "succeeded"), routine: true })
      yield* told
      expect(texts(w)).toHaveLength(1)
      yield* registry.began(SES)
      expect((w.sessions.inboxes.get(SES) ?? []).map((each) => each.resume)).toEqual([true, false])
      expect(w.handles.size).toBe(0)
    }).pipe(Effect.scoped),
  )

  /** Lines of what a cell printed, `chars` long together. */
  const printed = (name: string, chars: number) => `${`${name} says ${"y".repeat(60)}\n`.repeat(chars)}`.slice(0, chars - 1) + "!"
  /** What a letter says below a cell's line, with the letter's own indent taken off. */
  const below = (text: string, id: string) => {
    const lines = text.split("\n")
    const from = lines.findIndex((line) => line.startsWith(`- ${id} `)) + 1
    const rest = lines.slice(from)
    const end = rest.findIndex((line) => line.startsWith("- "))
    return rest.slice(0, Option.getOrElse(Option.liftPredicate(end, (at) => at >= 0), () => rest.length)).map((line) => line.replace(/^ {2}/, "")).join("\n")
  }

  it.effect("a cell that printed 3,000 characters is told with all of them in its one letter, which the session still has after a restart", () =>
    Effect.gen(function* () {
      const { w, registry, next } = yield* started
      const said = printed("c1", 3_000)
      yield* registry.open(cell("c1"))
      yield* registry.settle(ended("c1", "succeeded", Option.some(said)))
      yield* told
      yield* next
      yield* told
      expect(texts(w)).toHaveLength(1)
      expect(below(texts(w)[0] ?? "", "c1")).toBe(said)
      expect(texts(w)[0]).not.toContain("tools.handles.get")
    }).pipe(Effect.scoped),
  )

  it.effect("each cell of one letter has its whole value, however many they are, before the calls, which keep the letter's bound", () =>
    Effect.gen(function* () {
      const { w, registry } = yield* started
      w.turns.set(SES, 1)
      const ids = Array.from({ length: 10 }, (_, at) => `c${at}`)
      const calls = Array.from({ length: 9 }, (_, at) => `h${at}`)
      for (const id of calls) yield* registry.open({ id, sessionID: SES, kind: "call", tool: Option.some("webfetch"), note: "n".repeat(100) })
      for (const id of ids) yield* registry.open({ ...cell(id), note: "n".repeat(100), startedAt: 1 })
      w.turns.clear()
      yield* registry.ended(SES, 2)
      for (const id of calls) yield* registry.settle(ended(id, "succeeded", Option.some("z".repeat(Handles.VALUE_CHARS + 1))))
      for (const id of ids) yield* registry.settle(ended(id, "succeeded", Option.some(printed(id, 8_000))))
      yield* told
      expect(texts(w)).toHaveLength(1)
      const text = texts(w)[0] ?? ""
      for (const id of ids.slice(0, -1)) expect(below(text, id)).toBe(printed(id, 8_000))
      expect(text).toContain("Read each with `await tools.handles.get(id)`")
      expect(text).not.toContain("zzz")
      expect(text.split("\n").filter((line) => !line.startsWith("  ")).join("\n").length).toBeLessThanOrEqual(Handles.LETTER_CHARS)
    }).pipe(Effect.scoped),
  )

  it.effect("a settle's view bounds a cell's value, never another handle's", () =>
    Effect.gen(function* () {
      const { w, registry } = yield* started
      const view = (text: string) => text.slice(0, 5)
      yield* registry.open(cell("c1"))
      yield* registry.settle({ ...ended("c1", "failed", Option.some("0123456789")), view })
      yield* told
      expect(texts(w)[0]).toContain("Z: 01234")
      expect(texts(w)[0]).not.toContain("012345")
      yield* registry.open({ id: "h1", sessionID: SES, kind: "call", tool: Option.some("webfetch") })
      yield* registry.settle({ ...ended("h1", "failed", Option.some("0123456789")), view })
      yield* told
      expect(texts(w)[1]).toContain('Z: "0123456789"')
    }).pipe(Effect.scoped),
  )

  it.effect("a session's told cells make room for a later one's value, so its letter has it", () =>
    Effect.gen(function* () {
      const { w, registry } = yield* started
      const big = "v".repeat(VALUE_BYTES - 2)
      const count = SESSION_BYTES / VALUE_BYTES + 1
      for (const at of Array.from({ length: count }, (_, index) => index)) {
        yield* registry.open(cell(`c${at}`))
        yield* registry.settle(ended(`c${at}`, "succeeded", Option.some(big)))
        yield* told
      }
      expect(texts(w)).toHaveLength(count)
      expect(texts(w).at(-1)).toContain(big)
      expect(yield* registry.get(SES, "c0")).toEqual({ state: "unknown" })
    }).pipe(Effect.scoped),
  )
})
