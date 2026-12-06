// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// The interim on a host with no Step to hold (the installed fork): a subagent
// whose request the pool holds still ends its turn, as today, and the pool
// wakes it by itself, once, when it would admit the request again. A root is
// woken the same way only when it orchestrates (a subagent of its own runs, is
// pool-held or latched at the hold); a person's chat is never woken.
// Deleted by the pool-hold-latch unit, whose host holds the Step.
// Split with pool-hold-wake.sim.test.ts, pool-hold-wake-roots.sim.test.ts and pool-hold-wake-running.sim.test.ts so each file keeps its CPU budget (their shared setup: pool-hold-wake.fixture.ts).
import * as HoldWake from "@dotfiles/opencode-pool/hold-wake"
import { Effect, Option } from "effect"
import { line } from "../../sim/runtime.ts"
import { simulationRunner } from "../../sim/seed.ts"
import { MINUTE, CHILDREN, ORCHESTRATING, heldRoot } from "./pool-hold-wake.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-hold-wake-chats.sim.test.ts")

for (const child of CHILDREN.filter((kind) => !ORCHESTRATING.includes(kind)))
  seeded(`a held root with no subagent of its own running, pool-held or latched at the hold (here ${child}) is a person's chat: never woken`, ({ seed, expect }) =>
    Effect.gen(function* () {
      const s = yield* heldRoot(seed, child)
      const before = s.executions()
      // Its turn ended held, and the row does not say it orchestrates.
      expect(Option.getOrThrow(s.row())).toMatchObject({ sessionID: s.root })
      expect(Option.getOrThrow(s.row())).not.toHaveProperty("orchestrator")
      expect(s.world.messages(s.root).map(line).some((text) => text.includes(HoldWake.SUBAGENT_RESUME_NOTE.trim()))).toBe(false)
      yield* s.world.advance(s.opens + 30 * MINUTE - s.world.now())
      expect(s.wakes()).toBe(0)
      expect(s.executions() - before).toBe(0)
    }))

seeded("an orchestrator root the person types to before its opening is not woken by the pool: typing first cancels the wake", ({ seed, expect }) =>
  Effect.gen(function* () {
    const s = yield* heldRoot(seed, "latched")
    expect(Option.getOrThrow(s.row())).toMatchObject({ orchestrator: true })
    const before = s.executions()
    // The accounts open early; the person's message goes out and its turn ends.
    s.hold(s.world.now())
    yield* s.world.prompt(s.root, "the person again")
    yield* s.world.advance(MINUTE)
    yield* s.world.until(() => !s.running(), 5 * MINUTE)
    expect(s.executions() - before).toBe(1)
    expect(Option.isNone(s.row())).toBe(true)
    yield* s.world.advance(s.opens + 30 * MINUTE - s.world.now())
    expect(s.wakes()).toBe(0)
    expect(s.executions() - before).toBe(1)
  }))
