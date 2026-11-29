// The dock counts and lists what is alive now, on the simulated TUI (sim-tui/): a worker whose turn waits on a
// blocking shell call stands on that shell. When the shell's end is lost (it leaves the host's shell registry, as a
// shell that died does, or one a restarted server never had, while its call is never answered and the owner's answer
// still says the worker runs or continues on its shell), the worker leaves the dock's count and its rows; a worker
// whose shell still runs stays, its run thirty hours old. The owner's answer (the server's child-rows RPC) is the
// test's stand-in, so each case says what that answer claims; after a restart the new server's answer is read afresh
// (the sim cannot drop its client's event stream, so the restart is the owner's new answer and the registry's loss).
// The stale row this answers: a worker listed `running bash …` 432 hours after its shell was gone.
import { expect } from "bun:test"
import { Effect, Option, Schema } from "effect"
import { Phase } from "../../mods/kernel/child-lifecycle.ts"
import { RowFact } from "../../mods/kernel/child-row.ts"
import { CHILD_ROWS, type RowsReply } from "../../mods/kernel/opencode/child-row.ts"
import { MarkRead } from "../../mods/wake/latch.ts"
import * as App from "../../sim-tui/app.ts"
import { type Double, longShell, MODEL_REF, type Model, type Rpc, stall, subagent, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-dock-lost-shell.sim.test.tsx"
const { seeded } = App.runner(FILE, 1)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime", "cmd/escape"], width: 140, height: 40 }
App.bootTest(BOOT)

const WORKER = { id: "call_proof", description: "Run the proof", prompt: "Worker brief P.", command: "bash b17-m2b.sh" }
const model: Model = ({ text: prompt, step }) => {
  // The worker's turn runs one blocking shell call, held until the test loses its end.
  if (prompt.includes(WORKER.prompt)) return [longShell({ id: "call_run", command: WORKER.command })]
  if (step === 0)
    return [subagent({ id: WORKER.id, input: { description: WORKER.description, prompt: WORKER.prompt, background: true }, title: WORKER.description, agent: "worker", model: MODEL_REF })]
  return [text("The worker is on it."), stall]
}

/** What the owner's answer claims of the worker: its phase, and whether this server saw it or an earlier one did. */
type Claim = { readonly phase: Phase; readonly basis: "current" | "as-of-last-observation" }
const RUNS: Claim = { phase: Phase.cases.Running.make({}), basis: "current" }
const CONTINUES: Claim = { phase: Phase.cases.Continuing.make({ on: "Shell" }), basis: "current" }
const HOUR = 3_600_000

const read = Schema.decodeUnknownOption(Schema.Struct({ children: Schema.Array(Schema.String) }))
/**
 * The owner's stand-in: every child answered with `claim`, a revision more on each read, never noticing the shell's
 * end; the run dated `age` before the double says it started.
 */
const owner = (first: Claim, age = 0) => {
  let revision = 0
  let claim = first
  let source = Option.none<Double>()
  const startOf = (child: string) =>
    Option.getOrElse(Option.flatMap(Option.flatMap(source, (server) => server.info(child)), ({ time }) => Option.fromUndefinedOr(time.busy)), () => 0)
  const rpc: Rpc = (call) => {
    if (call.rpcID !== CHILD_ROWS.id || call.method !== "read") return Option.none()
    revision += 1
    return Option.map(read(call.input), ({ children }): RowsReply => ({
      rows: children.map((child) => ({
        child, at: startOf(child) - age, mark: MarkRead.cases.Unreadable.make({}), fact: RowFact.cases.NoFact.make({}),
        observation: { version: 1 as const, child, revision, basis: claim.basis, phase: claim.phase },
      })),
    }))
  }
  return {
    rpc,
    attach: (server: Double) => {
      source = Option.some(server)
    },
    // A restarted server's answer in place of the last: read afresh, a new revision.
    restart: (next: Claim) => {
      claim = next
    },
  }
}

const joined = (frame: ReadonlyArray<string>) => frame.join("\n")
/** The worker's row under the dock's count, as its line reads. */
const rowOf = (frame: ReadonlyArray<string>) => frame.find((line) => /^ [◇◈◆] worker gpt  Run the proof  /.test(line)) ?? ""
/** What the dock shows of the worker: counted (`◆ 1 subagent`) and listed. */
const shown = (frame: ReadonlyArray<string>) => ({ counted: joined(frame).includes("◆ 1 subagent "), listed: rowOf(frame) !== "" })

/** Starts the worker, its shell running; then, when `lose`, loses the shell's end. What the dock shows once it read it. */
const play = (key: string, claim: Claim, options: { readonly lose: boolean; readonly age?: number; readonly restart?: Claim }) => {
  const stand = owner(claim, options.age)
  return App.seed(BOOT, { key, seed: 1, model, title: () => "proof", rpc: stand.rpc }, (tui) =>
    Effect.gen(function* () {
      stand.attach(tui.server)
      yield* tui.type("go")
      yield* tui.press({ name: "enter" })
      yield* tui.until("the worker's shell runs", (frame) => shown(frame).listed)
      const child = Option.getOrElse(Option.fromUndefinedOr(tui.server.children(tui.sessionID)[0]), () => "")
      expect(tui.server.running(child)).toBe(true)
      // A second on, the registry's word of it has reached the client, and the owner been read again.
      if (options.lose) tui.server.lose(child)
      Option.map(Option.fromUndefinedOr(options.restart), stand.restart)
      yield* tui.advance(1_000)
      yield* tui.settle
      // The turn still runs on its call: only the shell is gone.
      expect(tui.server.running(child)).toBe(true)
      return { ...shown(tui.text()), row: rowOf(tui.text()) }
    }),
  )
}

const GONE = { counted: false, listed: false, row: "" }

seeded("a worker whose turn waits on a shell that is gone leaves the dock's count and rows, though the owner says it runs", () =>
  play("lost-running", RUNS, { lose: true }).pipe(Effect.tap((seen) => Effect.sync(() => expect(seen).toEqual(GONE)))),
)

seeded("after a restart, a worker the new server still says runs (its session left busy), on a shell it never had, leaves the rows too", () =>
  play("lost-restart", RUNS, { lose: true, restart: RUNS }).pipe(Effect.tap((seen) => Effect.sync(() => expect(seen).toEqual(GONE)))),
)

seeded("a worker the owner says continues on its shell leaves once the registry lists none of its shells", () =>
  play("lost-continuing", CONTINUES, { lose: true }).pipe(Effect.tap((seen) => Effect.sync(() => expect(seen).toEqual(GONE)))),
)

seeded("a worker whose shell still runs stays counted and listed, its run thirty hours old", () =>
  play("long-shell", RUNS, { lose: false, age: 30 * HOUR }).pipe(
    Effect.tap((seen) =>
      Effect.sync(() => expect(seen).toEqual({ counted: true, listed: true, row: expect.stringMatching(/running bash b17-m2b\.sh · 30h/) })),
    ),
  ),
)

App.closeTest()
