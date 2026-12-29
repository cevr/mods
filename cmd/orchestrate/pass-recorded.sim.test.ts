// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A verifier's hand-back is recorded where the land reads it, on the simulated host (orch-tools-world.ts): its stat block
// alone (the step's batch, the verdict line, the `Head:` line at the candidate) decides the batch and gives each unit its
// receipt, so a land after a pass needs no other call; anything else records nothing, and the refused land names the unit,
// the commit, the missing record and the call that makes it.
import { Effect, Option } from "effect"
import { LedgerStore } from "@dotfiles/opencode-orchestrate/service"
import * as MemoryLedgerStore from "@dotfiles/opencode-orchestrate/memory/ledger-store"
import * as MemoryRifts from "@dotfiles/opencode-work/memory/rifts"
import { simulationRunner } from "../../sim/seed.ts"
import { batchOpenedIn, boot, candidateHeadOf, HAND_BACK, implement, mergedSince, ORCHESTRATE, putFindings, requestHeadFor, type Run, shaFor, suffixOf, WORK } from "./orch-tools-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/pass-recorded.sim.test.ts")

interface Batch {
  readonly run: string
  readonly id: string
}

/** `units` laned, implemented and in one opened verify batch: the root, the batch, its candidate commit and the lanes. */
const verifying = Effect.fn("PassRecorded.verifying")(function* (run: Run, units: ReadonlyArray<string>) {
  const root = yield* run.world.session(WORK)
  const lanes = new Map<string, string>()
  for (const unit of units) {
    const laned = yield* run.probe(root, ORCHESTRATE, { action: "lane", unit })
    lanes.set(unit, suffixOf(laned.text))
    yield* implement(run, root, unit, 1, unit, "ready")
  }
  const verified = yield* run.probe(root, ORCHESTRATE, { action: "verify", units: [...units] })
  const batch: Batch = Option.getOrElse(batchOpenedIn(verified.text), () => ({ run: "", id: "" }))
  return { root, batch, lanes, candidate: candidateHeadOf(run, batch), answer: verified.text }
})

/** The batch's verifier, started with its step, whose last answer is `words`. */
const handsBack = (run: Run, root: string, batch: Batch, words: string) =>
  run
    .probe(root, "subagent", { agent: "verifier", step: { run: batch.run, unit: batch.id, round: 1 }, description: batch.id, prompt: `${HAND_BACK} ${words}`, background: true })
    .pipe(Effect.andThen(run.world.until(run.settled, 60_000)))

const land = (run: Run, root: string, units: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const from = run.memory.landing.steps.length
    const answer = yield* run.probe(root, ORCHESTRATE, { action: "land", units: [...units] })
    return { ...answer, merged: mergedSince(run, from) }
  })

/** Each unit's row on the ledger: `accepted` there only on a passing verify receipt at that head. */
const rowsOf = (run: Run) =>
  LedgerStore.use((store) => store.units("world")).pipe(
    Effect.map((rows) => rows.map((row) => [row.id, row.status, Option.getOrElse(row.head, () => "")])),
    Effect.provide(MemoryLedgerStore.layerOn(run.ledger)),
    Effect.orDie,
  )

const exact = (batch: Batch, candidate: string) => `verifier ${batch.id} r1: pass findings.md\nDigest: fine\nHead: ${candidate}`

seeded("a pass at the candidate, its lines in bold, is recorded and the land needs no other call", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const { root, batch, candidate, answer } = yield* verifying(run, ["u"])
    // The verify answer tells the verifier the two lines that record it.
    expect(answer).toContain(`Head: ${candidate}`)
    yield* handsBack(run, root, batch, `verifier ${batch.id} r1: **pass** findings.md\n**Head:** \`${candidate}\``)
    expect(yield* rowsOf(run)).toEqual([["u", "accepted", requestHeadFor("u", 1)]])
    const landed = yield* land(run, root, ["u"])
    expect([landed.error, landed.text, landed.merged]).toEqual([false, expect.any(String), ["feat/u"]])
  }),
)

seeded("a pass on a batch gives each unit its receipt, whatever words its findings hold, and both land", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const { root, batch, candidate } = yield* verifying(run, ["u1", "u2"])
    putFindings(run, batch, "No issues are left, no changes needed.\n\n| Check | Runs | Result |\n| --- | --- | --- |\n| load | 5 | accepted |\n")
    yield* handsBack(run, root, batch, `verifier ${batch.id} r1: pass findings.md\nHead: ${candidate}`)
    expect((yield* rowsOf(run)).toSorted()).toEqual([
      ["u1", "accepted", requestHeadFor("u1", 1)],
      ["u2", "accepted", requestHeadFor("u2", 1)],
    ])
    const landed = yield* land(run, root, ["u1", "u2"])
    expect([landed.error, landed.text, landed.merged]).toEqual([false, expect.any(String), ["feat/u1", "feat/u2"]])
  }),
)

seeded("a lane at another commit than the pass is refused, naming the commit with no verdict and the one that has it", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const { root, batch, candidate, lanes } = yield* verifying(run, ["u"])
    yield* handsBack(run, root, batch, exact(batch, candidate))
    const other = shaFor("u-other")
    MemoryRifts.change(run.memory.rifts, lanes.get("u") ?? "", (lane) => ({ ...lane, head: other }))
    const refused = yield* land(run, root, ["u"])
    expect([refused.error, refused.merged]).toEqual([true, []])
    expect(refused.text).toContain(`u at ${other}: the missing record is a verify batch's pass at this commit (batch ${batch.id} passed it at ${requestHeadFor("u", 1)})`)
    expect(refused.text).toContain('orchestrate({ action: "verify", units: ["u"] })')
  }),
)

seeded("issues refuse the land and name the findings; the batch keeps that verdict", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const { root, batch, candidate } = yield* verifying(run, ["u"])
    yield* handsBack(run, root, batch, `verifier ${batch.id} r1: **issues** round-1-findings.md\nDigest: all else would pass\nHead: ${candidate}`)
    const expected = `u at ${requestHeadFor("u", 1)}: batch ${batch.id} handed back issues; its findings: round-1-findings.md (document findings-${batch.id} of run ${batch.run})`
    const refused = yield* land(run, root, ["u"])
    expect([refused.error, refused.text, refused.merged]).toEqual([true, expect.stringContaining(expected), []])
    // A pass after it on the same batch changes nothing: neither the verdict nor a receipt.
    yield* handsBack(run, root, batch, exact(batch, candidate))
    expect((yield* rowsOf(run)).map(([, status]) => status)).toEqual(["open"])
    const again = yield* land(run, root, ["u"])
    expect([again.error, again.text, again.merged]).toEqual([true, expect.stringContaining(expected), []])
  }),
)

seeded("a pass with no Head line is not recorded, the refused land says so, and the batch is not spoiled: an exact pass after it lands", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true)
    const { root, batch, candidate } = yield* verifying(run, ["u"])
    yield* handsBack(run, root, batch, `verifier ${batch.id} r1: pass findings.md`)
    const refused = yield* land(run, root, ["u"])
    expect([refused.error, refused.merged]).toEqual([true, []])
    expect(refused.text).toContain(
      `u at ${requestHeadFor("u", 1)}: the missing record is the verdict of batch ${batch.id}: its verifier's hand-back is not recorded: no \`Head: ${candidate}\` line follows its verdict line. orchestrate({ action: "verify", units: ["u"] })`,
    )
    yield* handsBack(run, root, batch, exact(batch, candidate))
    const landed = yield* land(run, root, ["u"])
    expect([landed.error, landed.text, landed.merged]).toEqual([false, expect.any(String), ["feat/u"]])
  }),
)
