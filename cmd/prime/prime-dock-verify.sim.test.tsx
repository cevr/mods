// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The dock shows a candidate batch's verifier on the units it verifies (verify-before-land), on the simulated TUI
// (sim-tui/): the root's orchestrate verify records the batch and its units in the root's dock record (the plugin's
// write to the session's metadata, decider/dock-record.ts, played here as the server tells it), its land the unit
// landed on the host's ledger (the plugin's dock RPC, stood in for by sim-tui/dock-ledger.ts), and the verifier,
// described for the batch (`verifier batch-u-<sha> r1`), works those units' own rows. Unit u goes plan → implement →
// verify → implement → verify → landed on its own row, three marks on its track (plan, implement, verify; landing is
// none: a landed unit's marks are all done), visible at each point (the landed one under ctrl+o, as every finished
// unit), and no row is named for its batch of one; a batch of two units is one row while its verifier works, named for
// the batch with `2 units`, and ctrl+o lists the units' names under it.
import { DockChange, metadataWith } from "../../decider/dock-record.ts"
import { Effect, Option } from "effect"
import * as App from "../../sim-tui/app.ts"
import { dockLedger, type Landed } from "../../sim-tui/dock-ledger.ts"
import { called, MODEL_REF, type Model, stall, subagent, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-dock-verify.sim.test.tsx"
const { seeded } = App.runner(FILE, 1)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime", "cmd/escape"], width: 140, height: 40 }

App.bootTest(BOOT)

const LANE_U = "/w/.work/mods/u"
const BATCH_1 = "batch-u-1111111"
const BATCH_2 = "batch-u-2222222"
const PAIR = "batch-cand-3333333"
const OK = "On it."

/** One step of the run: the root's prompt, the calls it makes (a verify or land first), the agent it starts. */
type Phase = {
  readonly prompt: string
  /** What the phase's call records in the root's dock record, given the server's now. */
  readonly records?: (at: number) => DockChange
  /** What the phase's land writes to the host's ledger, given the server's now. */
  readonly lands?: (at: number) => ReadonlyArray<Landed>
  readonly call: ReadonlyArray<Parameters<typeof called>[0]>
  readonly agents: ReadonlyArray<{ readonly id: string; readonly agent: string; readonly step?: { readonly run: string; readonly unit: string; readonly round: number }; readonly description: string; readonly brief: string; readonly says: string }>
}
const verifyCall = (id: string, batch: string, units: ReadonlyArray<string>) => ({
  id,
  tool: "orchestrate",
  input: { action: "verify", units },
  output: `orchestrate: verify ${batch}: candidate.`,
  metadata: { action: "verify", batch, units: [...units] },
})
const verified = (batch: string, units: ReadonlyArray<string>): DockChange => DockChange.cases.Verified.make({ batch: { batch, units } })
const PHASES: ReadonlyArray<Phase> = [
  { prompt: "Plan u.", call: [], agents: [{ id: "call_p1", agent: "planner", description: `planner u r1 — the plan (lane: ${LANE_U})`, brief: "Brief P1.", says: "planning u r1" }] },
  { prompt: "Implement u.", call: [], agents: [{ id: "call_i1", agent: "implementor", step: { run: "repository", unit: "u", round: 1 }, description: `the work (lane: ${LANE_U})`, brief: "Brief I1.", says: "writing u r1" }] },
  { prompt: "Verify u.", records: () => verified(BATCH_1, ["u"]), call: [verifyCall("call_v1", BATCH_1, ["u"])], agents: [{ id: "call_r1", agent: "verifier", step: { run: "repository", unit: BATCH_1, round: 1 }, description: BATCH_1, brief: "Brief R1.", says: "checking u r1" }] },
  { prompt: "Implement u again.", call: [], agents: [{ id: "call_i2", agent: "implementor", step: { run: "repository", unit: "u", round: 2 }, description: `the fix (lane: ${LANE_U})`, brief: "Brief I2.", says: "writing u r2" }] },
  { prompt: "Verify u again.", records: () => verified(BATCH_2, ["u"]), call: [verifyCall("call_v2", BATCH_2, ["u"])], agents: [{ id: "call_r2", agent: "verifier", step: { run: "repository", unit: BATCH_2, round: 1 }, description: BATCH_2, brief: "Brief R2.", says: "checking u r2" }] },
  {
    prompt: "Land u.",
    lands: (at) => [{ path: LANE_U, at }],
    call: [{ id: "call_land", tool: "orchestrate", input: { action: "land", units: ["u"] }, output: "Landed 1 workspace(s) as one push.", metadata: { action: "land", pushed: "abc1234", landed: [{ path: LANE_U, head: "abc1234" }] } }],
    agents: [],
  },
  {
    prompt: "Implement v and w.",
    call: [],
    agents: [
      { id: "call_iv", agent: "implementor", step: { run: "repository", unit: "v", round: 1 }, description: "v (lane: /w/.work/mods/v)", brief: "Brief IV.", says: "writing v" },
      { id: "call_iw", agent: "implementor", step: { run: "repository", unit: "w", round: 1 }, description: "w (lane: /w/.work/mods/w)", brief: "Brief IW.", says: "writing w" },
    ],
  },
  { prompt: "Verify v and w.", records: () => verified(PAIR, ["v", "w"]), call: [verifyCall("call_vp", PAIR, ["v", "w"])], agents: [{ id: "call_rp", agent: "verifier", step: { run: "repository", unit: PAIR, round: 1 }, description: PAIR, brief: "Brief RP.", says: "checking the pair" }] },
]
const AGENTS = PHASES.flatMap((phase) => phase.agents)

const model: Model = ({ text: prompt, step }) => {
  const phase = PHASES.find((each) => each.prompt === prompt)
  if (phase)
    return [
      [
        ...phase.call.map((each) => called(each)),
        ...phase.agents.map((each) => subagent({ id: each.id, input: { agent: each.agent, ...Option.match(Option.fromUndefinedOr(each.step), { onNone: () => ({}), onSome: (step) => ({ step }) }), description: each.description, prompt: each.brief, background: true }, title: each.description, agent: each.agent, model: MODEL_REF })),
      ],
      [text(OK)],
    ][step] ?? []
  const agent = AGENTS.find((each) => prompt.includes(each.brief))
  if (agent && step === 0) return [text(agent.says), stall]
  return []
}

const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
/** The dock row of unit `name`, its text from the name on; none when the dock shows no such row. */
const rowOf = (frame: ReadonlyArray<string>, name: string) => Option.map(Option.fromNullishOr(frame.find((line) => line.trimStart().startsWith(`${name} `))), (line) => line.trim())
const NAMES = ["plan", "implement-1", "verify-1", "implement-2", "verify-2", "landed", "pair"] as const
type Name = (typeof NAMES)[number]
type Frames = (name: Name) => ReadonlyArray<string>

const play = (seed: number) => {
  // The host's ledger the dock reads a land from, as the orchestrate plugin writes it (sim-tui/dock-ledger.ts).
  const ledger = dockLedger()
  return App.seed(BOOT, { key: "prime-dock-verify", seed, model, title: () => "verify", rpc: ledger.rpc }, (tui) =>
    Effect.gen(function* () {
      const shots = new Map<Name, ReadonlyArray<string>>()
      const save = (name: Name) => Effect.sync(() => void shots.set(name, tui.text()))
      /** The root's prompt, then the frame once its agents say what they do. */
      /** The prompt typed and sent, its phase's dock record written first, as the plugin writes it during the call. */
      const send = (prompt: string) =>
        Effect.gen(function* () {
          const phase = PHASES.find((each) => each.prompt === prompt)
          const records = phase?.records
          if (records) tui.server.updateMetadata(tui.sessionID, (metadata, at) => metadataWith(metadata, records(at)))
          const lands = phase?.lands
          if (lands) ledger.landed(lands(tui.server.clock()))
          yield* tui.type(prompt)
          yield* tui.press({ name: "enter" })
        })
      const step = (prompt: string, says: ReadonlyArray<string>, name: Name) =>
        Effect.gen(function* () {
          yield* send(prompt)
          yield* tui.until(prompt, (frame) => says.every((said) => has(said)(frame)))
          yield* save(name)
        })
      /** Every agent of the root ends: its unit has no live agent. */
      const endAll = Effect.gen(function* () {
        for (const child of tui.server.children(tui.sessionID)) tui.server.release(child, " Done.")
        yield* tui.until("the agents ended", (frame) => !has("subagent")(frame))
      })
      yield* step("Plan u.", ["planning u r1"], "plan")
      yield* endAll
      yield* step("Implement u.", ["writing u r1"], "implement-1")
      yield* endAll
      yield* step("Verify u.", ["checking u r1"], "verify-1")
      yield* endAll
      yield* step("Implement u again.", ["writing u r2"], "implement-2")
      yield* endAll
      yield* step("Verify u again.", ["checking u r2"], "verify-2")
      yield* endAll
      yield* send("Land u.")
      yield* tui.until("landed", has(OK))
      yield* step("Implement v and w.", ["writing v", "writing w"], "pair")
      yield* endAll
      yield* step("Verify v and w.", ["checking the pair"], "pair")
      // ctrl+o shows the finished units: u landed.
      yield* tui.press({ name: "down" })
      yield* tui.until("the dock holds the keys", has("Down rows"))
      yield* tui.press({ name: "o", ctrl: true })
      yield* tui.until("the finished units are asked for", (frame) => has("hide finished")(frame) && Option.isSome(rowOf(frame, "u")))
      yield* save("landed")
      yield* tui.press({ name: "escape" })
      return (name: Name) => Option.getOrElse(Option.fromUndefinedOr(shots.get(name)), () => [])
    }),
  )
}

const played = new Map<number, Frames>()
const scenario = (seed: number) =>
  Option.match(Option.fromUndefinedOr(played.get(seed)), {
    onSome: Effect.succeed,
    onNone: () => play(seed).pipe(Effect.tap((run) => Effect.sync(() => played.set(seed, run)))),
  })

seeded("u reads plan → implement → verify → implement → verify → landed on its own row, three marks on its track; no row is named for its batch of one", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    const stages: ReadonlyArray<readonly [Name, RegExp]> = [
      ["plan", /^u +◆──○──○ {2}plan .*planning u r1/],
      ["implement-1", /^u +●──◆──○ {2}implement .*writing u r1/],
      ["verify-1", /^u +●──●──◆ {2}verify .*checking u r1/],
      ["implement-2", /^u +●──◆──○ {2}implement .*writing u r2/],
      ["verify-2", /^u +●──●──◆ {2}verify .*checking u r2/],
      ["landed", /^u +●──●──● {2}landed/],
    ]
    for (const [name, stage] of stages) expect([name, Option.getOrElse(rowOf(shots(name), "u"), () => "")]).toEqual([name, expect.stringMatching(stage)])
    // Every row of every frame has three marks on its track, at most one diamond, done behind it and open ahead.
    for (const name of NAMES)
      for (const line of shots(name).filter((each) => /[●◆○]──[●◆○]/.test(each)))
        expect([name, line, line.replace(/[^●◆○]/g, "")]).toEqual([name, line, expect.stringMatching(/^(●*◆○*|●*○*)$/)])
    for (const name of NAMES) for (const line of shots(name)) expect([name, line]).toEqual([name, expect.not.stringMatching(/[●◆○](──[●◆○]){3}/)])
    for (const name of NAMES) expect([name, shots(name).join("\n")]).toEqual([name, expect.not.stringMatching(/batch-u-/)])
  }),
)

seeded("a batch of two units is one row while its verifier works, as the header counts; ctrl+o lists its units under it", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shots = yield* scenario(seed)
    const pair = shots("pair")
    expect(Option.getOrElse(rowOf(pair, PAIR), () => "")).toMatch(/●──●──◆ {2}verify +2 units .*checking the pair/)
    expect(pair.filter((line) => line.includes("checking the pair"))).toHaveLength(1)
    expect(pair.join("\n")).toMatch(/\b1 subagent\b/)
    for (const unit of ["v", "w"]) expect([unit, rowOf(pair, unit)]).toEqual([unit, Option.none()])
    const under = shots("landed").flatMap((line) => Option.toArray(Option.fromNullishOr(/[├└]─ (\S+) +●──●──◆ {2}verify/.exec(line)?.[1])))
    expect(under).toEqual(["w", "v"])
  }),
)

App.closeTest()
