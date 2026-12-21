// The forced-start law over a run that waits on its own background work: a forced child whose turn ends while a
// background shell of its own still runs has not handed back, and the shell's end wakes the same run (hel, 2026-12-21:
// two forced children were held again by the month line at each wake after such a turn). Each seed draws a child's life:
// turns that start one or two shells, from a second to forty minutes long, wakes, plugin reloads and server restarts in
// the waits. No request before the hand-back is held by pace, and the first turn after it without force is.
import { Array as Arr, Effect, Option } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { below, generator } from "../../sim/runtime.ts"
import { ANSWER, goWorld, HOUR, MINUTE, shellAnswer } from "./pool-law-forced.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-law-forced-background.sim.test.ts")

/** Past the meter's freshness (a reading under 10 minutes old serves), so the next request reads the meters again. */
const STALE = 11 * MINUTE

/** How long a background shell runs. */
const LENGTHS = [1000, 5 * MINUTE, 13 * MINUTE, 40 * MINUTE] as const

seeded("a forced run that waits on its own background shells is never held by pace before its hand-back, and is after it", ({ seed, expect }) =>
  Effect.gen(function* () {
    const random = generator(seed)
    const waits = 1 + below(random, 3)
    /** What each reply of the child does: starts a background shell of so many ms, or (none) ends its turn. */
    const moves = Arr.makeBy(waits, () => [
      ...Arr.makeBy(1 + below(random, 2), () => Arr.get(LENGTHS, below(random, LENGTHS.length))),
      Option.none<number>(),
    ]).flat()
    const commands = new Map<string, number>()
    const go = yield* goWorld(seed, {
      answer: () => Option.match(Option.flatten(Option.fromUndefinedOr(moves.shift())), {
        onNone: () => ANSWER,
        onSome: (ms) => {
          const command = `bun test part-${commands.size}`
          commands.set(command, ms)
          return shellAnswer(`call_${commands.size}`, command)
        },
      }),
      processes: (command) => ({ exitCode: 0, stdout: "", ms: Option.getOrElse(Option.fromUndefinedOr(commands.get(command)), () => 20) }),
    })
    const child = yield* go.child()
    const session = () => go.world.sessions.get(child)!
    const errors = () => go.world.messages(child).filter((message) => message.type === "error")
    /** The child's turn ended with no shell of its own running: it handed back. */
    const handedBack = () => !session().running && session().shells.length === 0
    yield* go.forceRun(child)
    yield* go.world.prompt(child, "work")
    let restarts = 0
    for (let waited = 0; waited < 12 * HOUR && !handedBack(); waited += 2 * MINUTE) {
      yield* go.world.advance(2 * MINUTE)
      if (handedBack() || session().running) continue
      // It waits on its shells: the run goes on, forced.
      expect(go.forcedRuns()).toEqual([child])
      const fault = below(random, 12)
      if (fault === 0) yield* go.world.restart
      if (fault === 1 && restarts === 0) {
        // The server restarts; the shells live on in their daemon, which the world does not keep: their notice is given here.
        restarts += 1
        yield* go.world.down
        session().shells.length = 0
        yield* go.world.up
        yield* go.world.prompt(child, "Background shell finished")
      }
    }
    expect(handedBack()).toBe(true)
    expect(commands.size).toBeGreaterThan(0)
    expect(errors()).toEqual([])
    // It handed back: its force ended with its run, and its next round without force is held on the month line.
    expect(go.forcedRuns()).toEqual([])
    yield* go.world.advance(STALE)
    moves.length = 0
    expect(yield* go.turn(child)).toBe("held")
  }))
