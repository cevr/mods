// @reads mods/wake/Handle.tla
// The registry's TLA+ model (mods/wake/Handle.tla) checked exhaustively by everystate with its mutants:
// the model holds Safe; each mutant breaks the exact invariant it targets (C23 race -> NoLoss,
// C24 global restart -> OwnLoss, H5/H1 unguarded late send -> Quiet and Once); and the witness
// RaceNeverSeen is violated on the safe model, proving the C23 race is reached and delivered.
import { describe, expect } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { check } from "everystate"
import { Effect, FileSystem } from "effect"
import { it } from "effect-bun-test"
import { matchingInput } from "../../tests/read-path.ts"

const ALL_INVARIANTS = ["TypeOK", "Once", "SettledOnly", "StartedOnce", "Durable", "OwnLoss", "CutHasHandle", "NoLoss", "Quiet"] as const

const cfgFor = (mutant: string, invariants: ReadonlyArray<string>) =>
  [`CONSTANT Mutant = "${mutant}"`, "SPECIFICATION Spec", ...invariants.map((inv) => `INVARIANT ${inv}`), "CHECK_DEADLOCK FALSE"].join("\n")

const runCheck = (source: string, mutant: string, invariants: ReadonlyArray<string>) =>
  check({ root: "Handle", modules: { Handle: source }, config: cfgFor(mutant, invariants) }).result

describe("mods/wake/Handle.tla", () => {
  it.effect.layer(BunServices.layer)("holds Safe, each mutant breaks its invariant, and the C23 race witness is reached", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const source = yield* fs.readFileString(matchingInput("mods/wake/Handle.tla", "mods/wake/Handle.tla"))

      const safe = runCheck(source, "none", ALL_INVARIANTS)
      expect({ status: safe.status, states: safe.distinct > 0 }).toEqual({ status: "ok", states: true })

      const race = runCheck(source, "race", ALL_INVARIANTS)
      expect({ status: race.status, name: race.name }).toEqual({ status: "invariant", name: "NoLoss" })

      const restart = runCheck(source, "globalRestart", ALL_INVARIANTS)
      expect({ status: restart.status, name: restart.name }).toEqual({ status: "invariant", name: "OwnLoss" })

      const lateQuiet = runCheck(source, "late", ALL_INVARIANTS)
      expect({ status: lateQuiet.status, name: lateQuiet.name }).toEqual({ status: "invariant", name: "Quiet" })

      const lateOnce = runCheck(
        source,
        "late",
        ALL_INVARIANTS.filter((inv) => inv !== "Quiet"),
      )
      expect({ status: lateOnce.status, name: lateOnce.name }).toEqual({ status: "invariant", name: "Once" })

      const witness = runCheck(source, "none", ["RaceNeverSeen"])
      expect({ status: witness.status, name: witness.name }).toEqual({ status: "invariant", name: "RaceNeverSeen" })
    }),
  )
})
