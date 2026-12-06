// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// The interim on a host with no Step to hold (the installed fork): a subagent
// whose request the pool holds still ends its turn, as today, and the pool
// wakes it by itself, once, when it would admit the request again. A root is
// woken the same way only when it orchestrates (a subagent of its own runs, is
// pool-held or latched at the hold); a person's chat is never woken.
// Deleted by the pool-hold-latch unit, whose host holds the Step.
// Split with pool-hold-wake.sim.test.ts, pool-hold-wake-roots.sim.test.ts (the same tests for a pool-held or latched child) and pool-hold-wake-chats.sim.test.ts so each file keeps its CPU budget (their shared setup: pool-hold-wake.fixture.ts).
import * as HoldWake from "@dotfiles/opencode-pool/hold-wake"
import { Array as Arr, Effect, Option } from "effect"
import { line } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { MINUTE, ANSWER, RESTARTS, ORCHESTRATING, heldRoot } from "./pool-hold-wake.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-hold-wake-running.sim.test.ts")

for (const child of ORCHESTRATING.filter((kind) => kind === "running"))
  for (const restart of RESTARTS)
    seeded(`an orchestrator root (a root with a subagent of its own running, pool-held or latched at the hold; here ${child}) is woken once at its opening (server: ${restart})`, ({ seed, expect }) =>
      Effect.gen(function* () {
        const s = yield* heldRoot(seed, child)
        expect(s.running()).toBe(false)
        expect(s.wakes()).toBe(0)
        expect(Option.getOrThrow(s.row())).toMatchObject({ sessionID: s.root, orchestrator: true })
        // Its turn ended on the pool's word that it resumes by itself.
        expect(s.world.messages(s.root).map(line).some((text) => text.includes(HoldWake.SUBAGENT_RESUME_NOTE.trim()))).toBe(true)
        if (restart === "reload") yield* s.world.restart
        if (restart === "down-up") {
          yield* s.world.down
          yield* s.world.advance(30_000)
          yield* s.world.up
        }
        yield* s.world.advance(s.opens - 1 - s.world.now())
        expect(s.wakes()).toBe(0)
        yield* s.world.advance(3 * MINUTE)
        yield* s.world.until(() => !s.running(), 5 * MINUTE)
        expect(s.wakes()).toBe(1)
        expect(s.asked().length).toBeGreaterThanOrEqual(1)
        // `at` is virtual ms since the world's start.
        expect(Option.getOrThrow(Arr.head(s.asked())).at).toBeGreaterThanOrEqual(s.opens - World.START)
        expect(s.world.messages(s.root).map(line).some((text) => text.includes(ANSWER))).toBe(true)
        // Nothing wakes it again, a restart later either.
        yield* s.world.restart
        yield* s.world.advance(30 * MINUTE)
        expect(s.wakes()).toBe(1)
      }))
