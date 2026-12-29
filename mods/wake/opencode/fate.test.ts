// What a lost cell's letter says of its shell, by what the host types of that shell's notice and by what is left of the
// shell's process group (fate.ts, registry.ts `leftOf`, handle.ts `fateWords`): never that a later notice tells an end
// none will, and a second run offered only for a command that is gone. An older host types nothing, and has today's words.
import { describe, expect } from "bun:test"
import { Context, Effect, Layer, Option, Schedule } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import type { Standing } from "../awaited.ts"
import * as Handles from "../handle.ts"
import * as MemoryCourier from "../memory/courier.ts"
import * as MemoryStore from "../memory/store.ts"
import { processes } from "../process/handle-processes.ts"
import { ranOf } from "../process/supervise.ts"
import { layer, type Left, NOTICE_MS, Registry } from "../registry.ts"
import * as Fate from "./fate.ts"
import * as Inbox from "./inbox.ts"

const SES = "ses_a"
const SHELL = "sh_1"
const PROMISE = "own notice tells its end"
const SENTENCE = "To run it again so that it survives a restart, start it with the job tool."
const ASKED: Standing = { owner: "root", askedAt: 0, claimed: true }

interface World {
  readonly says: Standing
  /** The metadata of the shell's notice, once the host brought it to the inbox. */
  readonly heard?: unknown
  /** What is left of the shell's group, its leader being gone; or the start of another process that has its pid. */
  readonly left?: Left
  readonly reused?: boolean
}

/** The letter of a cell whose server was killed as it awaited a shell, whose leader is gone at the next start. */
const letterIn = ({ says, heard, left = "gone", reused = false }: World) =>
  Effect.gen(function* () {
    let start = Option.some("then")
    const sessions = MemoryCourier.empty(SES)
    const stores = MemoryStore.empty()
    const inboxes = Inbox.make()
    for (const { shell, fate } of Option.toArray(Inbox.noticeOf(heard))) inboxes.noticed.set(shell, fate)
    const host: Fate.Host = { session: { context: () => Effect.succeed([]) }, tool: { list: () => Effect.succeed([]) } }
    const instance = Effect.gen(function* () {
      const registry = layer({
        server: "srv_1",
        location: "/work/app",
        live: () => Effect.succeed(true),
        busy: () => Effect.succeed(true),
        job: () => Effect.succeed(true),
        awaited: () => Effect.succeedSome(says),
        fate: Fate.make(host, inboxes, () => Effect.succeedSome(says), () => Effect.succeed("")),
        processes: { find: (pid) => Effect.sync(() => Option.map(start, (at) => ({ start: at, group: pid }))), left: () => Effect.succeed(left), signal: () => Effect.void },
      }).pipe(Layer.provide(Layer.merge(MemoryStore.layer(stores), MemoryCourier.layer(sessions))))
      return Context.get(yield* Layer.build(registry), Registry)
    })
    const first = yield* instance
    yield* first.open({ id: "c1", sessionID: SES, kind: "call", tool: Option.some("continuation"), startedAt: 1, line: 1, lines: 2, call: "tools.shell" })
    yield* first.waitsOn({ shell: SHELL, sessionID: SES, command: "make", pid: 7, created: 1 })
    start = Option.filter(Option.some("later"), () => reused)
    const next = yield* instance
    yield* next.start
    yield* next.began(SES)
    yield* TestClock.adjust(NOTICE_MS * 4 + Handles.WINDOW_MS)
    const letters = (sessions.inboxes.get(SES) ?? []).map(({ letter }) => letter.text)
    expect(letters).toHaveLength(1)
    return letters.join()
  }).pipe(Effect.scoped)

const listing = (state: Handles.CommandState, endFollows = false): Standing => ({ ...ASKED, notices: [SHELL], commands: [{ shellID: SHELL, state, endFollows }] })
const typed = (state: Handles.CommandState) => ({ source: "shell", shellID: SHELL, state, endFollows: false })
const NONE: Standing = { ...ASKED, notices: [], commands: [] }
const NO_END = "no record of its end will come"
const GONE = "no record of how the shell ended was found"

describe("the letter of a cell that awaited a shell a restart cut", () => {
  for (const { name, world, words, promise = false, sentence = 0 } of [
    { name: "a listed notice that calls it running", world: { says: listing("running") }, words: `the shell still ran when its own notice was written, and ${NO_END}` },
    { name: "a listed notice that cannot say", world: { says: listing("unknown") }, words: `whether the shell still runs is not known, and ${NO_END}` },
    { name: "a listed notice that calls it cancelled, and has the job sentence itself", world: { says: listing("cancelled") }, words: "the shell was cancelled by the restart, as its own notice says" },
    { name: "a listed notice whose end follows", world: { says: listing("running", true) }, words: PROMISE, promise: true },
    { name: "a notice a turn took already, that calls it running", world: { says: NONE, heard: typed("running") }, words: `the shell still ran when its own notice was written, and ${NO_END}` },
    { name: "a notice that tells its end, and types no other", world: { says: listing("completed"), heard: { source: "shell", shellID: SHELL, state: "completed" } }, words: PROMISE, promise: true },
    { name: "no notice, its group gone", world: { says: NONE, left: "gone" }, words: GONE, sentence: 1 },
    { name: "no notice, its pid another's by now", world: { says: NONE, left: "running", reused: true }, words: GONE, sentence: 1 },
    { name: "no notice, its group still running", world: { says: NONE, left: "running" }, words: "the shell still ran when this was written, and no record of its end exists yet" },
    { name: "no notice, and nothing known of its group", world: { says: NONE, left: "unknown" }, words: "whether it still runs is not known" },
    { name: "a notice of a host that types nothing", world: { says: { ...ASKED, notices: [SHELL] }, heard: { source: "shell", shellID: SHELL, state: "cancelled" } }, words: PROMISE, promise: true },
    { name: "no notice, of a host that types nothing", world: { says: { ...ASKED, notices: [] }, left: "unknown" }, words: GONE, sentence: 1 },
  ] satisfies ReadonlyArray<{ readonly name: string; readonly world: World; readonly words: string; readonly promise?: boolean; readonly sentence?: number }>)
    it.effect(`is true of ${name}`, () =>
      Effect.gen(function* () {
        const letter = yield* letterIn(world)
        expect(letter).toContain(words)
        expect({ promise: letter.includes(PROMISE), sentence: letter.split(SENTENCE).length - 1 }).toEqual({ promise, sentence })
      }),
    )
})

describe("the processes of a group", () => {
  it.live("are left while one runs, though its leader is gone, and none once it ended", () =>
    Effect.gen(function* () {
      // A job of its own group, whose leader ends at once; what it left in the group sleeps on. Each says its pid.
      const ran = ranOf(["/bin/bash", "-c", "set -m; (sleep 30 >/dev/null 2>&1 & echo sleeper $!) & echo leader $!; wait"])
      const said = Option.match(ran, { onNone: () => "", onSome: ({ stdout }) => stdout.toString() })
      const pidOf = (name: string) => Number(new RegExp(`${name} (\\d+)`).exec(said)?.[1])
      const [leader, sleeper] = [pidOf("leader"), pidOf("sleeper")]
      expect(Math.min(leader, sleeper)).toBeGreaterThan(1)
      const left = Effect.suspend(() => processes.left?.(leader) ?? Effect.succeed("unknown" as const))
      const before = yield* left.pipe(Effect.ensuring(Effect.sync(() => process.kill(sleeper, "SIGKILL"))))
      expect({ found: Option.isSome(yield* processes.find(leader)), before }).toEqual({ found: false, before: "running" })
      expect(yield* left.pipe(Effect.repeat({ until: (now) => now === "gone", schedule: Schedule.spaced("20 millis") }), Effect.timeout("10 seconds"))).toBe("gone")
    }),
  )
})
