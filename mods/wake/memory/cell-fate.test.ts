// What a lost cell's letter says of the shell it awaited, by what the host shows of that shell (registry.ts `fate`): the
// host's notice is named only when there is one. tests/child-shell-restart.test.ts holds it in OpenCode.
import { describe, expect } from "bun:test"
import { Context, Effect, Layer, Option } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import * as Handles from "../handle.ts"
import { endedOf, isNoticed, isTold, runningOf, wasIdle } from "../opencode/fate.ts"
import { layer, NOTICE_MS, Registry } from "../registry.ts"
import * as MemoryCourier from "./courier.ts"
import * as MemoryStore from "./store.ts"

const SES = "ses_a"
const { Ended, Noticed, Running, Unknown } = Handles.ShellFate.cases

/** The next instance after a server was killed under a cell that awaited a shell, which is over. `starting`, `later`: what the host shows as a turn starts, and once its time is up. `answers`: the shell ended and its call answered before the server went. */
const world = (starting: Option.Option<Handles.ShellFate>, later: Handles.ShellFate, answers = false) =>
  Effect.gen(function* () {
    const alive = new Set([7])
    const sessions = MemoryCourier.empty(SES)
    const stores = MemoryStore.empty()
    const instance = Effect.gen(function* () {
      const registry = layer({
        server: "srv_1",
        location: "/work/app",
        live: () => Effect.succeed(true),
        busy: () => Effect.succeed(false),
        turn: () => Effect.succeedNone,
        fate: (_session, _shell, asked) => {
          if (asked !== "later") return Effect.succeed(starting)
          return Effect.succeedSome(later)
        },
        processes: { find: (pid) => Effect.sync(() => Option.map(Option.liftPredicate(pid, (each) => alive.has(each)), () => ({ start: "then", group: pid }))), signal: () => Effect.void },
      }).pipe(Layer.provide(Layer.merge(MemoryStore.layer(stores), MemoryCourier.layer(sessions))))
      return Context.get(yield* Layer.build(registry), Registry)
    })
    const first = yield* instance
    yield* first.open({ id: "c1", sessionID: SES, kind: "call", tool: Option.some("continuation"), note: "Await the shell", line: 1, lines: 2, call: "tools.shell" })
    const shell = { shell: "sh_1", sessionID: SES, command: "make", pid: 7, created: 0 }
    yield* first.waitsOn(shell)
    alive.clear()
    // The host tells a shell's end before the call that ran it answers.
    if (answers) yield* first.shellOver(shell.shell).pipe(Effect.andThen(first.answered(shell)))
    const next = yield* instance
    yield* next.start
    yield* next.began(SES)
    return { letters: () => (sessions.inboxes.get(SES) ?? []).map(({ letter }) => letter.text) }
  })

describe("what a lost cell's letter says of the shell it awaited", () => {
  it.effect("names the host's notice, in the turn it starts, when there is one", () =>
    Effect.gen(function* () {
      const { letters } = yield* world(Option.some(Noticed.make({})), Unknown.make({ output: "" }))
      expect(letters()).toHaveLength(1)
      expect(letters()[0]).toContain("the shell's own notice tells its end; nothing was rerun")
    }).pipe(Effect.scoped),
  )

  for (const { name, fate, words } of [
    { name: "its exit and last output", fate: Ended.make({ exit: 5, output: "a\nb" }), words: "the shell exited 5; nothing was rerun\n  The shell's last output:\n    a\n    b" },
    { name: "that its end is not known, and the output it left", fate: Unknown.make({ output: "a" }), words: "no record of how the shell ended was found; nothing was rerun\n  The shell's last output:\n    a" },
  ])
    it.effect(`with no notice as the turn starts, says nothing yet, then once ${name}`, () =>
      Effect.gen(function* () {
        const { letters } = yield* world(Option.none(), fate)
        expect(letters()).toEqual([])
        yield* TestClock.adjust(NOTICE_MS + Handles.WINDOW_MS)
        expect(letters()).toHaveLength(1)
        expect(letters()[0]).toContain(words)
        expect(letters()[0]).not.toContain("own notice")
        yield* TestClock.adjust(NOTICE_MS * 4)
        expect(letters()).toHaveLength(1)
      }).pipe(Effect.scoped),
    )
})

describe("a cell whose shell ended, then answered its call", () => {
  it.effect("waits on that shell no more: its loss is told at once, with no word of a notice", () =>
    Effect.gen(function* () {
      const { letters } = yield* world(Option.some(Noticed.make({})), Unknown.make({ output: "" }), true)
      expect(letters()).toHaveLength(1)
      expect(letters()[0]).toContain("lost")
      expect(letters()[0]).not.toContain("own notice")
    }).pipe(Effect.scoped),
  )
})

describe("what the host shows of a shell", () => {
  it.effect("a notice waiting unread counts as the host lists it; only a host that lists none is judged by the turn that starts", () =>
    Effect.sync(() => {
      const idle = { messages: [{ type: "assistant" }, { type: "idle" }], heard: false, started: true }
      const listing = (listed: Option.Option<ReadonlyArray<string>>, started = true) => isNoticed("sh_1", { ...idle, listed, started })
      expect([listing(Option.some(["sh_1"])), listing(Option.some(["sh_1"]), false)]).toEqual([true, true])
      expect([listing(Option.some(["sh_2"])), listing(Option.some([]))]).toEqual([false, false])
      expect([listing(Option.none()), listing(Option.none(), false)]).toEqual([true, false])
      expect(isNoticed("sh_1", { ...idle, heard: true, listed: Option.some([]), started: false })).toBe(true)
    }),
  )

  it.effect("a notice counts for its own shell; an idle mark counts until the session's next answer; a running shell has no end", () =>
    Effect.sync(() => {
      const notice = { type: "synthetic", metadata: { source: "shell", shellID: "sh_1" } }
      expect([isTold([notice], "sh_1"), isTold([notice], "sh_2")]).toEqual([true, false])
      const [said, idle, restart] = [{ type: "assistant" }, { type: "idle" }, { type: "synthetic", metadata: { notice: "restart" } }]
      expect([wasIdle([said, idle]), wasIdle([idle, said, restart]), wasIdle([])]).toEqual([true, false, false])
      expect(endedOf({ state: "running", output: "a" })).toEqual(Option.none())
      expect(runningOf({ state: "running", output: "a\n" }, "sh_1")).toEqual(Option.some(Running.make({ shell: "sh_1", output: "a" })))
      expect(runningOf({ state: "exited", exitCode: 5, output: "a" }, "sh_1")).toEqual(Option.none())
      expect(endedOf({ state: "exited", exitCode: 5, output: "a\n" })).toEqual(Option.some(Ended.make({ exit: 5, output: "a" })))
    }),
  )
})
