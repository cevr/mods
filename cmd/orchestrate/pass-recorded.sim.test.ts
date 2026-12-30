// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// What a batch's run says is recorded where the next call reads it, on the simulated host (orch-tools-world.ts): a green run
// gives each unit its receipt at the head it was queued at, a red one names its line in the letter and on the batch. No
// agent's words record anything: a verifier's hand-back, whatever its verdict, moves no unit and decides no batch.
import { Effect, Option } from "effect"
import { LedgerStore } from "@dotfiles/opencode-orchestrate/service"
import * as MemoryLedgerStore from "@dotfiles/opencode-orchestrate/memory/ledger-store"
import * as MemoryRifts from "@dotfiles/opencode-work/memory/rifts"
import { simulationRunner } from "../../sim/seed.ts"
import { batchIn, boot, handBack, HAND_BACK, landed, mergedSince, ORCHESTRATE, putFindings, recorded, recordOf, redLines, requestHeadFor, type Run, said, shaFor, suffixOf, WORK } from "./orch-tools-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/pass-recorded.sim.test.ts")

/** `units` laned and handed back: the root and the lanes. */
const ready = Effect.fn("PassRecorded.ready")(function* (run: Run, units: ReadonlyArray<string>) {
  const root = yield* run.world.session(WORK)
  const lanes = new Map<string, string>()
  for (const unit of units) {
    const laned = yield* run.probe(root, ORCHESTRATE, { action: "lane", unit })
    lanes.set(unit, suffixOf(laned.text))
    yield* handBack(run, root, unit)
  }
  return { root, lanes }
})

/** Each unit's row on the ledger: `accepted` there only on a passing receipt at that head. */
const rowsOf = (run: Run) =>
  LedgerStore.use((store) => store.units("world")).pipe(
    Effect.map((rows) => rows.map((row) => [row.id, row.status, Option.getOrElse(row.head, () => "")])),
    Effect.provide(MemoryLedgerStore.layerOn(run.ledger)),
    Effect.orDie,
  )

const letters = (run: Run, root: string) => run.world.messages(root).filter((message) => message.type === "synthetic").map(said)

seeded("a green run records each unit accepted at its queued head and lands both, with no other call", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const { root } = yield* ready(run, ["u1", "u2"])
    const done = yield* landed(run, root)
    expect([done.error, done.merged]).toEqual([false, ["feat/u1", "feat/u2"]])
    expect((yield* rowsOf(run)).toSorted()).toEqual([
      ["u1", "landed", requestHeadFor("u1", 1)],
      ["u2", "landed", requestHeadFor("u2", 1)],
    ])
    const record = recordOf(run, batchIn(done.text))
    expect(record).toContain("Verdict: accepted")
    expect([record.includes("| u1 | r1 | accepted |"), record.includes("| u2 | r1 | accepted |")]).toEqual([true, true])
    // No letter means green.
    expect(letters(run, root).filter((letter) => letter.includes("sent back"))).toEqual([])
  }),
)

seeded("a lane that moved after its land is run at the head it was queued at, and its new commit is not taken for landed", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const { root, lanes } = yield* ready(run, ["u"])
    const answer = yield* run.probe(root, ORCHESTRATE, { action: "land", units: ["u"] })
    expect(answer.error).toBe(false)
    MemoryRifts.change(run.memory.rifts, lanes.get("u") ?? "", (lane) => ({ ...lane, head: shaFor("u-other") }))
    yield* run.world.until(() => run.logs.get("u")?.state !== "verify", 15 * 60_000, 1_000)
    expect((yield* rowsOf(run))[0]?.[2]).not.toBe(shaFor("u-other"))
  }),
)

seeded("a red line pushes nothing, and the letter and the batch's record name the line; the batch keeps that verdict", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const { root } = yield* ready(run, ["u"])
    const green = redLines(run, "red gate: src/x.ts\n")
    const done = yield* landed(run, root)
    green()
    const batch = batchIn(done.text)
    expect(run.logs.get("u")).toEqual({ state: "implement", round: 2 })
    const letter = letters(run, root).filter((each) => each.includes("sent back u"))
    expect(letter).toEqual([expect.stringContaining("- u: gate: exit 1")])
    const record = recordOf(run, batch)
    expect(record).toContain("Verdict: changes")
    expect(record).toContain("| u | r1 | changes | gate |")
    // A pass a verifier hands back after it changes nothing: neither the record nor the unit.
    yield* run.probe(root, "subagent", { agent: "verifier", step: { run: batch.run, unit: batch.id, round: 1 }, description: batch.id, prompt: `${HAND_BACK} verifier ${batch.id} r1: pass findings.md`, background: true })
    yield* run.world.until(run.settled, 60_000)
    expect(recordOf(run, batch)).toBe(record)
    expect(run.logs.get("u")).toEqual({ state: "implement", round: 2 })
  }),
)

seeded("no agent's verdict lands or returns a unit: a verifier's pass or issues on a waiting batch leaves its units where they are", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const { root } = yield* ready(run, ["u"])
    const answer = yield* run.probe(root, ORCHESTRATE, { action: "land" })
    const batch = batchIn(answer.text)
    for (const verdict of ["pass", "issues"]) {
      putFindings(run, batch, `verifier ${batch.id} r1: ${verdict}\n`)
      yield* run.probe(root, "subagent", { agent: "verifier", step: { run: batch.run, unit: batch.id, round: 1 }, description: batch.id, prompt: `${HAND_BACK} verifier ${batch.id} r1: ${verdict} findings.md\nHead: ${shaFor("c")}`, background: true })
      yield* run.world.until(run.settled, 60_000)
      expect([run.logs.get("u"), mergedSince(run, 0)]).toEqual([{ state: "verify", round: 1 }, []])
    }
    yield* recorded(run, batch)
    expect(run.logs.get("u")).toEqual({ state: "merged", round: 1 })
  }),
)
