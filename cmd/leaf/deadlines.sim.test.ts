import { expect } from "bun:test"
import { Effect, Option, Schema } from "effect"
import { Review } from "@dotfiles/opencode-leaf/review"
import * as Seed from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { leafWrites, letters, machine, plugin, resultJson, reviewIdOf, script, WORK } from "./drive.ts"
import { PLAN } from "./server.ts"

// An independent calendar: these are the lifetimes the tool promises, not the implementation's constants.
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const DEADLINE = 10 * MINUTE
const Stored = Schema.Struct({ value: Review })
const CALL = { messageID: "msg_deadline", callID: "call_deadline" }
const stops = [
  { boundary: "first identity note", writes: 0, record: false, claimed: false, files: 0, accepted: false },
  { boundary: "second identity note", writes: 1, record: false, claimed: false, files: 0, accepted: false },
  { boundary: "review write", writes: 2, record: false, claimed: false, files: 0, accepted: false },
  { boundary: "call claim", writes: 3, record: true, claimed: false, files: 0, accepted: false },
  { boundary: "series head", writes: 4, record: true, claimed: true, files: 0, accepted: false },
  { boundary: "spool", writes: 0, record: true, claimed: true, files: 0, accepted: false },
  { boundary: "accept write", writes: 5, record: true, claimed: true, files: 1, accepted: false },
  { boundary: "accepted", writes: 0, record: true, claimed: true, files: 1, accepted: true },
] as const
const gaps = [DEADLINE - 1, DEADLINE, 2 * HOUR, 8 * DAY] as const
const values = (world: World.World, id: string) =>
  Option.getOrElse(Option.map(Option.fromUndefinedOr(world.storage.get(id)), (rows) => [...rows.values()]), () => [])
const expectFor = <A>(boundary: string, gap: number, observed: string, actual: A, expected: A) =>
  expect({ boundary, gap, observed, value: actual }).toEqual({ boundary, gap, observed, value: expected })

const phaseAt = (spec: (typeof stops)[number], age: number) => {
  if (!spec.record) return "absent"
  if (spec.accepted && age >= 7 * DAY) return "Delivered"
  if (spec.accepted) return "Pending"
  if (age >= DEADLINE) return "Refused"
  return "Staging"
}

const submission = (gap: number, fault: (typeof stops)[number]) =>
  Effect.gen(function* () {
    const { boundary } = fault
    const m = machine()
    m.files.set("notes.md", "# Submission\n")
    const world = World.make({ seed: 100 + fault.writes, script })
    const leaf = plugin(m)
    yield* world.load(leaf, { directory: WORK, options: { intervalMs: HOUR } })
    const owner = yield* world.session(WORK, { title: "root" })
    const call = () => world.toolAgain(owner, CALL, PLAN, { path: "notes.md" })
    const row = () => Option.fromUndefinedOr(values(world, leaf.id).flatMap((raw) => Option.toArray(Schema.decodeUnknownOption(Stored)(raw))).at(0))
    // Begin with a reconciler that has already gone idle.
    yield* world.advance(1)
    if (boundary === "spool") m.stageFails = true
    if (boundary !== "spool" && !fault.accepted) world.faults.failWrites(leaf.id, 1, fault.writes)
    const first = yield* call()
    const before = row()
    expectFor(boundary, gap, "first answer", first.error, !fault.accepted)
    expectFor(boundary, gap, "files on first attempt", m.reviews.size, fault.files)
    m.stageFails = false
    yield* world.advance(gap)
    const phase = Option.getOrElse(Option.map(row(), ({ value }) => value.phase._tag), () => "absent")
    expectFor(boundary, gap, "phase without a retry or nudge", phase, phaseAt(fault, gap))
    const retried = yield* call()
    const shouldRefuse = fault.claimed && !fault.accepted && gap >= DEADLINE
    expectFor(boundary, gap, "retry", retried.error, shouldRefuse)
    if (shouldRefuse) return expectFor(boundary, gap, "expiry diagnosed", retried.output.includes("the request stopped before its files were staged"), true)
    if (fault.accepted) {
      expectFor(boundary, gap, "historical receipt (even after result expiry)", retried.output, first.output)
      if (gap >= 7 * DAY) expectFor(boundary, gap, "expiry letter once", letters(world, owner).map((letter) => letter.metadata.outcome), ["expired"])
      return
    }
    const accepted = yield* Effect.fromOption(reviewIdOf(retried.output))
    if (boundary === "call claim") expectFor(boundary, gap, "orphan is not acknowledged", Option.exists(before, (found) => found.value.id === accepted), false)
  })

Seed.simulationTest(
  "staging's exact deadline is scheduled from storage, including an orphan or a stage failure that leaves no files",
  Effect.gen(function* () {
    for (const fault of stops) for (const gap of gaps) yield* submission(gap, fault)
  }),
)

const settleFault = (world: World.World, id: string, fault: string) => {
  if (fault === "settle") world.faults.failWrites(id, 1)
  if (fault === "deliver marker") world.faults.failWrites(id, 1, 1)
}

Seed.simulationTest(
  "accepted result, failed prune and failed tombstone sweep keep their own due times without a new tool call",
  Effect.gen(function* () {
    for (const fault of ["settle", "deliver marker", "prune files", "prune call", "sweep"]) {
      const m = machine()
      m.files.set("notes.md", "# Plan\n")
      const world = World.make({ seed: 8709, script })
      const leaf = plugin(m)
      yield* world.load(leaf, { directory: WORK, options: { intervalMs: HOUR } })
      const owner = yield* world.session(WORK, { title: "root" })
      const receipt = yield* world.toolAgain(owner, CALL, PLAN, { path: "notes.md" })
      const id = yield* Effect.fromOption(reviewIdOf(receipt.output))
      settleFault(world, leaf.id, fault)
      yield* leafWrites(m, id, resultJson("approve"))
      yield* world.advance(2 * HOUR)
      expectFor(fault, 2 * HOUR, "one admitted verdict", letters(world, owner).map((letter) => letter.metadata.verdict), ["approve"])
      if (fault === "prune files") m.discardFails = true
      if (fault === "prune call") world.faults.failWrites(leaf.id, 1, 1)
      yield* world.advance(30 * DAY)
      m.discardFails = false
      yield* world.advance(2 * HOUR)
      expectFor(fault, 30 * DAY, "unattended prune", m.reviews.has(id), false)
      if (fault === "sweep") world.faults.failWrites(leaf.id, 1)
      yield* world.advance(90 * DAY + 2 * HOUR)
      const callState = Schema.Struct({ value: Schema.Struct({ state: Schema.Struct({ _tag: Schema.String }) }) })
      const states = values(world, leaf.id).flatMap((value) => Option.toArray(Schema.decodeUnknownOption(callState)(value)))
      expectFor(fault, 90 * DAY, "unattended sweep", states.map(({ value }) => value.state._tag), ["Swept"])
    }
  }),
)
