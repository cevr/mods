// The world the dock's lost-shell laws play on the simulated TUI (sim-tui/): a worker whose turn waits on a
// blocking shell call, the owner's answer (the server's child-rows RPC) a stand-in that claims what each case says,
// and what the dock shows of the worker once it read it (cmd/prime/prime-dock-lost-shell.sim.test.tsx).
import { expect } from "bun:test"
import { Effect, Option, Schema } from "effect"
import { Phase } from "../../mods/kernel/child-lifecycle.ts"
import { RowFact } from "../../mods/kernel/child-row.ts"
import { CHILD_ROWS, type RowsReply } from "../../mods/kernel/opencode/child-row.ts"
import { MarkRead } from "../../mods/wake/latch.ts"
import * as App from "../../sim-tui/app.ts"
import { type Double, longShell, MODEL_REF, type Model, type Rpc, stall, subagent, text } from "../../sim-tui/server.ts"

const WORKER = { id: "call_proof", description: "Run the proof", prompt: "Worker brief P.", command: "bash b17-m2b.sh" }
const model: Model = ({ text: prompt, step }) => {
  // The worker's turn runs one blocking shell call, held until the test loses its end.
  if (prompt.includes(WORKER.prompt)) return [longShell({ id: "call_run", command: WORKER.command })]
  if (step === 0)
    return [subagent({ id: WORKER.id, input: { description: WORKER.description, prompt: WORKER.prompt, background: true }, title: WORKER.description, agent: "worker", model: MODEL_REF })]
  return [text("The worker is on it."), stall]
}

/** What the owner's answer claims of the worker: its phase, and whether this server saw it or an earlier one did. */
export type Claim = { readonly phase: Phase; readonly basis: "current" | "as-of-last-observation" }
export const RUNS: Claim = { phase: Phase.cases.Running.make({}), basis: "current" }
export const CONTINUES: Claim = { phase: Phase.cases.Continuing.make({ on: "Shell" }), basis: "current" }
export const HOUR = 3_600_000

const read = Schema.decodeUnknownOption(Schema.Struct({ children: Schema.Array(Schema.String) }))
/**
 * The owner's stand-in: every child answered with `claim`, a revision more on each read (or, `steady`, one revision
 * until `restart`: an owner that observed nothing since), never noticing the shell's end; the run dated `age` before
 * the double says it started.
 */
const owner = (first: Claim, age = 0, steady = false) => {
  let revision = 0
  let fresh = true
  let claim = first
  let source = Option.none<Double>()
  const startOf = (child: string) =>
    Option.getOrElse(Option.flatMap(Option.flatMap(source, (server) => server.info(child)), ({ time }) => Option.fromUndefinedOr(time.busy)), () => 0)
  const rpc: Rpc = (call) => {
    if (call.rpcID !== CHILD_ROWS.id || call.method !== "read") return Option.none()
    revision += Number(fresh)
    fresh = !steady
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
      fresh = true
    },
  }
}

const joined = (frame: ReadonlyArray<string>) => frame.join("\n")
/** The worker's row under the dock's count, as its line reads. */
const rowOf = (frame: ReadonlyArray<string>) => frame.find((line) => /^ [◇◈◆] worker gpt  Run the proof  /.test(line)) ?? ""
/** What the dock shows of the worker: counted (`◆ 1 subagent`) and listed. */
const shown = (frame: ReadonlyArray<string>) => ({ counted: joined(frame).includes("◆ 1 subagent "), listed: rowOf(frame) !== "" })

export const GONE = { counted: false, listed: false, row: "" }

export type Play = {
  readonly lose: boolean
  readonly age?: number
  readonly restart?: Claim
}

/** Starts the worker, its shell running; then, when `lose`, loses the shell's end. What the dock shows once it read it. */
export const play = (boot: App.BootOptions, key: string, claim: Claim, options: Play) => {
  const stand = owner(claim, options.age)
  return App.seed(boot, { key, seed: 1, model, title: () => "proof", rpc: stand.rpc }, (tui) =>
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

/**
 * Starts the worker, its shell running, under an owner that answers one revision (`steady`); loses the shell's end;
 * what the dock shows while the owner's answer stands, and once a newer answer (the same claim) replaces it.
 */
export const playRefetch = (boot: App.BootOptions, key: string, claim: Claim) => {
  const stand = owner(claim, 0, true)
  return App.seed(boot, { key, seed: 1, model, title: () => "proof", rpc: stand.rpc }, (tui) =>
    Effect.gen(function* () {
      stand.attach(tui.server)
      const look = Effect.gen(function* () {
        yield* tui.advance(1_000)
        yield* tui.settle
        return { ...shown(tui.text()), row: rowOf(tui.text()) }
      })
      yield* tui.type("go")
      yield* tui.press({ name: "enter" })
      yield* tui.until("the worker's shell runs", (frame) => shown(frame).listed)
      const child = Option.getOrElse(Option.fromUndefinedOr(tui.server.children(tui.sessionID)[0]), () => "")
      tui.server.lose(child)
      const standing = yield* look
      stand.restart(claim)
      // A newer answer is read on the next host event: a prompt the root queues behind its running turn.
      yield* tui.type("and then")
      yield* tui.press({ name: "enter" })
      const answered = yield* look
      expect(tui.server.running(child)).toBe(true)
      return { standing, answered }
    }),
  )
}
