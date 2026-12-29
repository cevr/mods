// A running cell that awaits a shell, when its server goes: the cell's lost letter waits for that shell's end, which the
// host tells by a notice of its own, and joins the turn the notice starts. A host that tells nothing leaves the letter a
// turn of its own, NOTICE_MS after the end; it is steered all the same (`joins`), as the host steers its notice. tests/shell-restart.test.ts holds it in OpenCode.
import { describe, expect } from "bun:test"
import { Context, Effect, Layer, Option } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import * as Handles from "../handle.ts"
import { layer, NOTICE_MS, Registry } from "../registry.ts"
import * as MemoryCourier from "./courier.ts"
import * as MemoryStore from "./store.ts"

const SES = "ses_a"
const PID = 4_321
const SHELL = { shell: "sh_1", sessionID: SES, command: "sleep 9", pid: PID, created: 0 }

/** A cell that runs on; `waits`: on SHELL, which outlives its server. `next` is the instance after that server was killed. */
const world = (input: { readonly waits: boolean; readonly queued?: boolean }) =>
  Effect.gen(function* () {
    const alive = new Set([PID])
    const sessions = MemoryCourier.empty(SES)
    const stores = MemoryStore.empty()
    const instance = Effect.gen(function* () {
      const registry = layer({
        server: "srv_1",
        location: "/work/app",
        live: () => Effect.succeed(true),
        busy: () => Effect.succeed(false),
        turn: () => Effect.succeedNone,
        queued: () => input.queued === true,
        processes: {
          find: (pid) => Effect.sync(() => Option.map(Option.liftPredicate(pid, (each) => alive.has(each)), () => ({ start: "then", group: pid }))),
          signal: () => Effect.void,
        },
      }).pipe(Layer.provide(Layer.merge(MemoryStore.layer(stores), MemoryCourier.layer(sessions))))
      return Context.get(yield* Layer.build(registry), Registry)
    })
    const first = yield* instance
    yield* first.open({ id: "c1", sessionID: SES, kind: "call", tool: Option.some("continuation"), note: "Await the shell", line: 1, lines: 2, call: "tools.shell" })
    yield* first.waitsOn(SHELL)
    if (!input.waits) yield* first.answered(SHELL)
    const next = yield* instance
    yield* next.start
    const letters = () => (sessions.inboxes.get(SES) ?? []).map(({ letter, joins }) => ({ lost: letter.text.includes("c1") && letter.text.includes("lost"), joins: joins === true }))
    return { next, letters, exit: Effect.suspend(() => (alive.delete(PID), next.shellOver(SHELL.shell))) }
  })

describe("a lost cell that awaited a shell", () => {
  it.effect("goes with a turn that starts while the shell runs, and says nothing of its end after", () =>
    Effect.gen(function* () {
      const { next, letters, exit } = yield* world({ waits: true })
      yield* TestClock.adjust(NOTICE_MS * 4)
      yield* next.began(SES)
      expect(letters()).toEqual([{ lost: true, joins: true }])
      yield* exit
      yield* next.began(SES)
      yield* TestClock.adjust(NOTICE_MS * 4)
      expect(letters()).toHaveLength(1)
    }).pipe(Effect.scoped),
  )

  it.effect("says nothing while the shell runs and no turn starts, then joins the turn the host's notice of its end starts, once", () =>
    Effect.gen(function* () {
      const { next, letters, exit } = yield* world({ waits: true })
      yield* TestClock.adjust(NOTICE_MS * 4)
      expect(letters()).toEqual([])
      yield* exit
      yield* next.began(SES)
      expect(letters()).toEqual([{ lost: true, joins: true }])
      yield* TestClock.adjust(NOTICE_MS * 4)
      expect(letters()).toHaveLength(1)
    }).pipe(Effect.scoped),
  )

  it.effect("goes behind a notice that waits in the queue, to be delivered with it", () =>
    Effect.gen(function* () {
      const { next, letters, exit } = yield* world({ waits: true, queued: true })
      yield* exit
      yield* next.began(SES)
      expect(letters()).toEqual([{ lost: true, joins: false }])
    }).pipe(Effect.scoped),
  )

  it.effect("has a turn of its own when the host tells nothing", () =>
    Effect.gen(function* () {
      const { letters, exit } = yield* world({ waits: true })
      yield* exit
      yield* TestClock.adjust(NOTICE_MS - 1)
      expect(letters()).toEqual([])
      yield* TestClock.adjust(1 + Handles.WINDOW_MS)
      expect(letters()).toEqual([{ lost: true, joins: true }])
    }).pipe(Effect.scoped),
  )

  it.effect("is told at once when the shell had answered before its server went", () =>
    Effect.gen(function* () {
      const { letters } = yield* world({ waits: false })
      yield* TestClock.adjust(Handles.WINDOW_MS)
      expect(letters()).toEqual([{ lost: true, joins: true }])
    }).pipe(Effect.scoped),
  )
})
