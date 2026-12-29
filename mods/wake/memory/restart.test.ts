// A server killed under a cell that awaited a shell, whose end the host tells in a notice of its own: the session has one
// turn that carries both, or none and both at its next turn (registry.ts `awaited`, `fate`). The host here is the notice's
// rule alone: whether that notice starts a turn, and what the host says of the session. cmd/wake's
// restart-wakes-open-work.sim.test.ts holds the rest of the law on the simulated host.
import { describe, expect } from "bun:test"
import { Context, Effect, Layer, Option } from "effect"
import { it } from "effect-bun-test"
import { TestClock } from "effect/testing"
import type { Standing } from "../awaited.ts"
import * as Handles from "../handle.ts"
import { layer, NOTICE_MS, Registry } from "../registry.ts"
import type { ServerRecord } from "../service.ts"
import * as MemoryCourier from "./courier.ts"
import * as MemoryStore from "./store.ts"

const SES = "ses_a"
const SHELL = "sh_1"
const ASKED = 1_000

interface Host {
  /** What it says of the session; none: it cannot say. */
  readonly says: Option.Option<Standing>
  /** Its notice of the shell starts a turn. */
  readonly wakes: boolean
  /** The restart cut the session's turn, which it resumes. */
  readonly cut?: boolean
  /** The cell waited on the handle of a shell it left in the background: no record names that shell. */
  readonly handle?: boolean
}

/** The turns the session has once the host starts again over a killed server, and the letters it was sent. */
const restarted = ({ says, wakes, cut = false, handle = false }: Host) =>
  Effect.gen(function* () {
    const alive = new Set([7])
    const sessions = MemoryCourier.empty(SES)
    const stores = MemoryStore.empty()
    const instance = Effect.gen(function* () {
      const registry = layer({
        server: "srv_1",
        location: "/work/app",
        live: () => Effect.succeed(true),
        busy: () => Effect.succeed(cut),
        awaited: () => Effect.succeed(says),
        fate: () => Effect.succeedSome(Handles.ShellFate.cases.Noticed.make({})),
        processes: { find: (pid) => Effect.sync(() => Option.map(Option.liftPredicate(pid, (each) => alive.has(each)), () => ({ start: "then", group: pid }))), signal: () => Effect.void },
      }).pipe(Layer.provide(Layer.merge(MemoryStore.layer(stores), MemoryCourier.layer(sessions))))
      return Context.get(yield* Layer.build(registry), Registry)
    })
    const first = yield* instance
    yield* first.open({ id: "c1", sessionID: SES, kind: "call", tool: Option.some("continuation"), note: "Await the shell", startedAt: ASKED + 1, line: 1, lines: 2, call: "tools.shell" })
    if (!handle) yield* first.waitsOn({ shell: SHELL, sessionID: SES, command: "make", pid: 7, created: ASKED + 2 })
    alive.clear()
    const next = yield* instance
    yield* next.start
    // The turn the host starts, by its notice or by the claim of the cut turn, takes what is due.
    if (wakes || cut) yield* next.began(SES)
    yield* TestClock.adjust(NOTICE_MS * 4 + Handles.WINDOW_MS)
    const letters = sessions.inboxes.get(SES) ?? []
    const ofHost = Number(wakes || cut)
    // The host steers its notice. A letter in the queue goes out behind it, in a turn of its own.
    return { letters, turns: ofHost + letters.filter(({ resume }) => resume && ofHost === 0).length, queued: letters.filter(({ joins }) => joins !== true).length }
  }).pipe(Effect.scoped)

const standing = (owner: Standing["owner"], askedAt = ASKED): Option.Option<Standing> => Option.some({ owner, askedAt, claimed: false, notices: [SHELL] })

describe("a restart that killed a cell and the shell it awaited", () => {
  for (const { name, host, turns, letter = "the shell's own notice tells its end" } of [
    { name: "one turn, the notice's, where the host cannot say and its notice wakes", host: { says: Option.none<Standing>(), wakes: true }, turns: 1 },
    { name: "one turn, the notice's, in a subagent that owes its report", host: { says: standing("owing"), wakes: true }, turns: 1 },
    { name: "one turn, the letter's, in a root on that task, whose notice waits", host: { says: standing("root"), wakes: false }, turns: 1 },
    { name: "one turn, the resumed one, in a session cut mid-turn", host: { says: Option.some<Standing>({ owner: "root", askedAt: ASKED, claimed: true }), wakes: false, cut: true }, turns: 1 },
    { name: "one turn, the notice's, in a root whose cell waited on a background shell", host: { says: standing("root"), wakes: true, handle: true }, turns: 1, letter: "lost" },
    { name: "one turn, the resumed one, in a session cut mid-turn whose cell waited on a background shell", host: { says: Option.some<Standing>({ owner: "root", askedAt: ASKED, claimed: true }), wakes: false, cut: true, handle: true }, turns: 1, letter: "lost" },
    { name: "no turn in a root since asked another thing", host: { says: standing("root", ASKED + 3), wakes: false }, turns: 0 },
    { name: "no turn in a subagent whose parent has its report", host: { says: standing("reported"), wakes: false }, turns: 0 },
  ])
    // Of a shell it waited on the letter points to the host's notice; of another handle it tells the loss.
    it.effect(`gives ${name}, and tells the loss once`, () =>
      Effect.gen(function* () {
        const seen = yield* restarted(host)
        expect(seen.turns).toBe(turns)
        expect(seen.letters).toHaveLength(1)
        expect(seen.letters[0]?.letter.text).toContain(letter)
        expect(seen.queued).toBe(0)
      }),
    )
})

/** The next server over one killed as a cell awaited a shell, both still there for the test to end; no event tells it either end. `before`, `here`: what each says of itself. */
const lingeringAs = (before: Option.Option<ServerRecord>, here: Option.Option<ServerRecord>) =>
  Effect.gen(function* () {
    const alive = new Set([7])
    const running = new Set(["srv_1", "srv_2"])
    const sessions = MemoryCourier.empty(SES)
    const stores = MemoryStore.empty()
    const instance = (server: string, self: Option.Option<ServerRecord>) =>
      Effect.gen(function* () {
        const registry = layer({
          server,
          ...Option.match(self, { onNone: () => ({}), onSome: (each) => ({ self: each }) }),
          location: "/work/app",
          live: (id) => Effect.sync(() => running.has(id)),
          busy: () => Effect.succeed(false),
          processes: { find: (pid) => Effect.sync(() => Option.map(Option.liftPredicate(pid, (each) => alive.has(each)), () => ({ start: "then", group: pid }))), signal: () => Effect.void },
        }).pipe(Layer.provide(Layer.merge(MemoryStore.layer(stores), MemoryCourier.layer(sessions))))
        return Context.get(yield* Layer.build(registry), Registry)
      })
    const first = yield* instance("srv_1", before)
    yield* first.open({ id: "c1", sessionID: SES, kind: "call", tool: Option.some("continuation"), startedAt: ASKED, line: 1, lines: 2, call: "tools.shell" })
    yield* first.waitsOn({ shell: SHELL, sessionID: SES, command: "make", pid: 7, created: ASKED })
    const start = Effect.tap(instance("srv_2", here), (next) => next.start)
    return { start, shellGoes: Effect.sync(() => alive.delete(7)), serverGoes: Effect.sync(() => running.delete("srv_1")), letters: () => (sessions.inboxes.get(SES) ?? []).map(({ letter }) => letter.text), wakes: () => (sessions.inboxes.get(SES) ?? []).filter(({ resume }) => resume).length }
  })
const lingering = lingeringAs(Option.none(), Option.none())

describe("a waiting session whose awaited work ends with no event to tell it", () => {
  it.effect("is woken once the shell its lost cell awaited is over, though the host tells no end of it", () =>
    Effect.gen(function* () {
      const { start, shellGoes, serverGoes, wakes } = yield* lingering
      yield* serverGoes
      yield* start
      yield* TestClock.adjust("3 minutes")
      expect(wakes()).toBe(0)
      yield* shellGoes
      yield* TestClock.adjust("2 minutes")
      expect(wakes()).toBe(1)
      yield* TestClock.adjust("1 hour")
      expect(wakes()).toBe(1)
    }).pipe(Effect.scoped),
  )

  it.effect("hears of the loss in a turn that starts while the shell still runs, and no more once it ends", () =>
    Effect.gen(function* () {
      const { start, shellGoes, serverGoes, letters } = yield* lingering
      yield* serverGoes
      const next = yield* start
      yield* next.began(SES)
      expect(letters()).toHaveLength(1)
      expect(letters()[0]).toContain("the shell still ran when this was written, and no record of its end exists yet")
      yield* shellGoes
      yield* TestClock.adjust("1 hour")
      expect(letters()).toHaveLength(1)
    }).pipe(Effect.scoped),
  )

  it.effect("hears in the next turn of a cell whose server still runs only when both are the host's service and this one started later", () =>
    Effect.gen(function* () {
      const service = (started: number) => Option.some({ managed: true, started })
      const peer = (started: number) => Option.some({ managed: false, started })
      const heard = (before: Option.Option<ServerRecord>, here: Option.Option<ServerRecord>) =>
        Effect.gen(function* () {
          const { start, letters } = yield* lingeringAs(before, here)
          const next = yield* start
          yield* next.began(SES)
          return letters().length
        }).pipe(Effect.scoped)
      expect(yield* heard(service(1), service(2))).toBe(1)
      // A server of an earlier build said nothing of itself.
      expect(yield* heard(Option.none(), service(2))).toBe(0)
      expect(yield* heard(service(1), Option.none())).toBe(0)
      expect(yield* heard(peer(1), service(2))).toBe(0)
      expect(yield* heard(service(1), peer(2))).toBe(0)
      expect(yield* heard(service(2), service(1))).toBe(0)
      expect(yield* heard(service(1), service(1))).toBe(0)
    }),
  )

  it.effect("is woken once the server that ran its cell is gone, though it still ran as the next one started", () =>
    Effect.gen(function* () {
      const { start, shellGoes, serverGoes, wakes } = yield* lingering
      yield* shellGoes
      yield* start
      yield* TestClock.adjust("8 seconds")
      expect(wakes()).toBe(0)
      yield* serverGoes
      yield* TestClock.adjust("2 minutes")
      expect(wakes()).toBe(1)
    }).pipe(Effect.scoped),
  )
})
