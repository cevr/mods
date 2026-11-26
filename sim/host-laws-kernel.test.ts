// The host laws the kernel's cut rests on (sim/host-laws.ts `KERNEL_LAWS`: HL1a, HL1b and HL1c of the kernel-wake
// spec), on the world at every seed, as tests/host-laws.test.ts runs them in real OpenCode beside the rest. They run in
// a world of their own (sim/law-world.ts), so each file's seeds stay within a simulated file's CPU budget.
import { Effect } from "effect"
import { KERNEL_LAWS } from "./host-laws.ts"
import { KEPT, outcome } from "./law-names.ts"
import { lawsOn } from "./law-world.ts"
import { simulationRunner } from "./seed.ts"

const { seeded } = simulationRunner("sim/host-laws-kernel.test.ts")

for (const law of KERNEL_LAWS)
  seeded(law.name, ({ seed, expect: check }) =>
    Effect.gen(function* () {
      const lines = yield* lawsOn(KERNEL_LAWS, seed)
      check(outcome(lines, law.name)).toEqual([`${KEPT}${law.name}`])
    }),
  )
