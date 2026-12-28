// A restart starts no turn in an idle session (owner, 2026-12-28), on the simulated host: what a server's end lost, a
// call or a kernel cell, wakes its session only while its work is still open, which the host says (`session.awaited`).
// Elsewhere its letter waits in the session's inbox for the next turn, told once. Each row counts the model's requests
// after the restart. A session cut mid-turn and a host's own notice of the same command are mods/wake/memory's
// (restart.test.ts), as this host resumes no cut turn and tells of no shell a restart ended.
import { describe, expect, test } from "bun:test"
import { Effect, Option } from "effect"
import * as Handles from "@dotfiles/opencode-wake/handle"
import * as Plugins from "../../sim/plugins.ts"
import * as World from "../../sim/world.ts"

const WORK = "/scratch/restart-wakes-open-work"
const SECOND = 1_000
const MINUTE = 60 * SECOND
const LOST = "cont_lost"

const worldOf = (awaited: boolean) =>
  Effect.gen(function* () {
    const world = World.make({ seed: 1, script: () => World.say("ok"), awaited })
    yield* world.load(Plugins.wake(world), { directory: WORK, options: { backstop: "off" } })
    const primary = (session: string) => world.asked().filter((asked) => asked.sessionID === session && asked.kind === "primary")
    const ask = (session: string, text: string) =>
      world.advance(SECOND).pipe(Effect.andThen(world.prompt(session, text)), Effect.andThen(world.until(() => world.sessions.get(session)?.running !== true, MINUTE, 100)), Effect.andThen(world.advance(SECOND)))
    return {
      world,
      ask,
      root: world.session(WORK),
      /** A subagent of a fresh root. */
      child: Effect.flatMap(world.session(WORK), (parentID) => world.session(WORK, { parentID })),
      /** The session leaves a call running past its turn; `line`: it is a kernel cell's row. */
      leaves: (session: string, kind: "call" | "cell", id = LOST) =>
        world.rpc(Handles.HANDLES, "open", { id, sessionID: session, kind: "call", tool: "slow", note: "Run it", startedAt: world.now(), ...(kind === "cell" && { line: 2, lines: 3 }) }, WORK),
      /** The turns `session` has from a server's stop until well past its next start. */
      turnsOver: (session: string, away = MINUTE) =>
        Effect.gen(function* () {
          const before = primary(session).length
          yield* world.down
          yield* world.advance(away)
          yield* world.up
          yield* world.advance(5 * MINUTE)
          return primary(session).length - before
        }),
      /** The letters among the session's messages that say `id` was lost. */
      told: (session: string, id = LOST) =>
        world.messages(session).filter((message) => message.type === "synthetic" && message.metadata["source"] === "handles" && message.text.includes(id) && message.text.includes("lost")).length,
      lastRequest: (session: string) => Option.getOrElse(Option.map(Option.fromUndefinedOr(primary(session).at(-1)), ({ text }) => text), () => ""),
    }
  })
type Row = Effect.Success<ReturnType<typeof worldOf>>

/** A session as a server's stop finds it, with what it is about to lose. */
interface Case {
  readonly name: string
  readonly make: (row: Row, kind: "call" | "cell") => Effect.Effect<string, World.SimError>
}

const EARLIER: Case = {
  name: "a root, its loss an earlier task's",
  make: ({ root, ask, leaves }, kind) =>
    Effect.gen(function* () {
      const session = yield* root
      yield* ask(session, "one")
      yield* leaves(session, kind)
      yield* ask(session, "two")
      return session
    }),
}
const NEWEST: Case = {
  name: "a root, its loss its newest task's",
  make: ({ root, ask, leaves }, kind) =>
    Effect.gen(function* () {
      const session = yield* root
      yield* ask(session, "one")
      yield* leaves(session, kind)
      return session
    }),
}

/** The sessions nobody waits on. */
const IDLE: ReadonlyArray<Case> = [
  EARLIER,
  {
    name: "a subagent whose parent has its report",
    make: ({ child, ask, leaves }, kind) =>
      Effect.gen(function* () {
        const session = yield* child
        yield* ask(session, "one")
        yield* leaves(session, kind)
        return session
      }),
  },
]

/** The sessions whose work is still open. */
const OPEN: ReadonlyArray<Case> = [
  NEWEST,
  {
    name: "a subagent that has not reported",
    make: ({ child, leaves }, kind) => Effect.tap(child, (session) => leaves(session, kind)),
  },
]

const run = (body: Effect.Effect<void, World.SimError>) => Effect.runPromise(body)

for (const kind of ["call", "cell"] as const)
  describe(`a restart that lost a ${kind}`, () => {
    for (const { name, make } of IDLE)
      test(`starts no turn in ${name}: its next turn tells it, once, a second restart later too`, () =>
        run(
          Effect.gen(function* () {
            for (const restarts of [1, 2]) {
              const row = yield* worldOf(true)
              const session = yield* make(row, kind)
              for (let each = 0; each < restarts; each++) expect(yield* row.turnsOver(session)).toBe(0)
              expect(row.told(session)).toBe(0)
              yield* row.ask(session, "go on")
              expect(row.told(session)).toBe(1)
              expect(row.lastRequest(session)).toContain(LOST)
              yield* row.ask(session, "and on")
              expect(row.told(session)).toBe(1)
            }
          }),
        ))

    for (const { name, make } of OPEN)
      test(`starts one turn in ${name}`, () =>
        run(
          Effect.gen(function* () {
            const row = yield* worldOf(true)
            const session = yield* make(row, kind)
            expect(yield* row.turnsOver(session)).toBe(1)
            expect(row.told(session)).toBe(1)
            expect(yield* row.turnsOver(session)).toBe(0)
          }),
        ))

    test("says nothing of one the session cancelled", () =>
      run(
        Effect.gen(function* () {
          const row = yield* worldOf(true)
          const session = yield* NEWEST.make(row, kind)
          yield* row.world.rpc(Handles.HANDLES, "cancel", { sessionID: session, id: LOST }, WORK)
          expect(yield* row.turnsOver(session)).toBe(0)
          yield* row.ask(session, "go on")
          expect(row.told(session)).toBe(0)
        }),
      ))

    test("wakes an idle session for an end the stopped server had not told, with the loss beside it", () =>
      run(
        Effect.gen(function* () {
          const row = yield* worldOf(true)
          const session = yield* EARLIER.make(row, kind)
          yield* row.leaves(session, kind, "cont_done")
          yield* row.world.rpc(Handles.HANDLES, "settle", { id: "cont_done", outcome: "succeeded", value: "the rest" }, WORK)
          expect(yield* row.turnsOver(session)).toBe(1)
          expect(row.lastRequest(session)).toContain("cont_done")
          expect(row.told(session)).toBe(1)
        }),
      ))

    test("starts the turn of an alarm that came due meanwhile, and that turn tells the loss", () =>
      run(
        Effect.gen(function* () {
          const row = yield* worldOf(true)
          const session = yield* EARLIER.make(row, kind)
          yield* row.world.tool(session, "wake", { afterSeconds: 60, note: "look again" })
          expect(yield* row.turnsOver(session, 5 * MINUTE)).toBe(1)
          expect(row.lastRequest(session)).toContain("look again")
          expect(row.told(session)).toBe(1)
        }),
      ))

    // The installed fork answers no `session.awaited`: nothing says the work is over, so nothing owed is held back.
    for (const { name, make } of IDLE)
      test(`on a host that cannot say, wakes ${name} as before`, () =>
        run(
          Effect.gen(function* () {
            const row = yield* worldOf(false)
            const session = yield* make(row, kind)
            expect(yield* row.turnsOver(session)).toBe(1)
            expect(row.told(session)).toBe(1)
          }),
        ))
  })
