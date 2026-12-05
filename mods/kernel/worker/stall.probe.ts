// A probe, not a law: how long one tool call holds a cell today, measured on the real worker process with fake
// tools and the wall clock. Run: bun mods/kernel/worker/stall.probe.ts <default|scaled> <case index>. It prints one JSON line a case.
// `default` runs one case on the shipped bounds (WAIT_MS, about 2 min of wall time); `scaled` runs the rest with
// waitMs 2 s, timeoutMs 1 s and the shipped grace, so each number reads as a multiple of those.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Exit, Fiber, Option } from "effect"
import type { Json, Listing } from "../frame.ts"
import { Workers, type Cell, type CellResult } from "../service.ts"
import { KernelSessionId } from "../session.ts"
import { CallFailed } from "../tools.ts"
import * as ProcessWorkers from "./workers.ts"

const session = KernelSessionId.make("ses_probe")
const listing: ReadonlyArray<Listing> = ["slow", "stuck", "late", "fast"].map((id) => ({ id, description: id + ": a fake tool.", input: { type: "object" } }))

interface Seen {
  started: number
  interrupted: number
  ended: number
}

const tools = (seen: Seen): Cell["call"] => (name) => {
  seen.started += 1
  const body: Effect.Effect<Json, CallFailed> =
    name === "slow"
      ? Effect.never
      : name === "stuck"
        ? Effect.uninterruptible(Effect.never)
        : name === "late"
          ? Effect.sleep(3_000).pipe(Effect.as("late value" as Json))
          : name === "fast"
            ? Effect.sleep(500).pipe(Effect.as("ok" as Json))
            : Effect.fail(new CallFailed({ message: "no such fake tool" }))
  return body.pipe(
    Effect.onInterrupt(() => Effect.sync(() => void (seen.interrupted += 1))),
    Effect.tap(() => Effect.sync(() => void (seen.ended += 1))),
  )
}

const now = () => performance.now()

const one = (label: string, config: ProcessWorkers.Config, source: string, after?: string) =>
  Effect.gen(function* () {
    const dir = mkdtempSync(join(tmpdir(), "kernel-stall-probe-"))
    const seen: Seen = { started: 0, interrupted: 0, ended: 0 }
    const workers = yield* Workers
    const t0 = now()
    yield* workers.start(session, dir)
    const startMs = now() - t0
    const t1 = now()
    const exit = yield* Effect.exit(workers.evaluate(session, { source, tools: listing, call: tools(seen) }))
    const heldMs = now() - t1
    const alive = yield* workers.alive(session)
    const result = Exit.isSuccess(exit) ? Option.some<CellResult>(exit.value) : Option.none<CellResult>()
    const cut = Option.flatMap(result, (each) => Option.fromUndefinedOr(each.cut))
    // What the next cell costs after this one: a new worker when this one was retired or killed.
    const t2 = now()
    if (!alive) yield* workers.start(session, dir)
    const next = yield* Effect.exit(workers.evaluate(session, { source: after ?? "1 + 1", tools: listing, call: tools(seen) }))
    const nextMs = now() - t2
    yield* Effect.sleep(1_500)
    const t3 = now()
    yield* workers.stop(session)
    const stopMs = now() - t3
    rmSync(dir, { recursive: true, force: true })
    console.log(
      JSON.stringify({
        label,
        waitMs: config.waitMs ?? "default",
        timeoutMs: config.timeoutMs,
        atBound: config.atBound ?? "default",
        heldMs: Math.round(heldMs),
        end: Exit.isSuccess(exit) ? (Option.isSome(cut) ? "cut:" + cut.value.reason : "evaluated") : "lost",
        lost: Exit.isFailure(exit) ? String(exit.cause).slice(0, 160) : undefined,
        ok: Option.getOrUndefined(Option.map(result, (each) => each.ok)),
        display: Option.getOrUndefined(Option.map(result, (each) => each.display.slice(0, 120))),
        detached: Option.getOrUndefined(Option.map(cut, (each) => each.detached.length)),
        interruptedCalls: Option.getOrUndefined(Option.map(cut, (each) => each.interrupted.length)),
        workerAliveAfter: alive,
        firstStartMs: Math.round(startMs),
        nextCellMs: Math.round(nextMs),
        nextDisplay: Exit.isSuccess(next) ? next.value.display.slice(0, 80) : "lost",
        toolsStarted: seen.started,
        toolsInterrupted: seen.interrupted,
        toolsEnded: seen.ended,
        stopMs: Math.round(stopMs),
      }),
    )
  }).pipe(Effect.scoped, Effect.provide(ProcessWorkers.layer(config)))

const scaled: ProcessWorkers.Config = { timeoutMs: 1_000, waitMs: 2_000 }
const cases: Record<string, ReadonlyArray<Effect.Effect<void, unknown>>> = {
  default: [one("one call that never answers, shipped bounds", { timeoutMs: 30_000 }, "const f = () => 1; await tools.slow({}); 'after'", "typeof f")],
  scaled: [
    one("one call that never answers (detach)", scaled, "const f = () => 1; await tools.slow({}); 'after'", "typeof f"),
    one("one call that never answers (interrupt)", { ...scaled, atBound: "interrupt" }, "await tools.slow({}); 'after'"),
    one("a call that ignores interruption (interrupt)", { ...scaled, atBound: "interrupt" }, "await tools.stuck({}); 'after'"),
    one("a call that ignores interruption (detach)", scaled, "await tools.stuck({}); 'after'"),
    one("a call that answers 1 s after the bound", scaled, "await tools.late({}); 'after'"),
    one("ten 0.5 s calls in a row", scaled, "for (let i = 0; i < 10; i++) await tools.fast({}); 'after'"),
    one("a call started and not awaited, cell otherwise done", scaled, "void tools.slow({}); 'done'"),
    one("a call caught by the cell's own timeout race", scaled, "await Promise.race([tools.slow({}), new Promise((r) => setTimeout(() => r('gave up'), 300))])"),
    one("busy loop, no call", scaled, "while (true) {}"),
    one("busy loop with a call pending", scaled, "void tools.slow({}); await new Promise((r) => setTimeout(r, 50)); while (true) {}"),
    one("a timer and no call", scaled, "await new Promise((r) => setTimeout(r, 60_000)); 'after'"),
    one("a child process of the cell holding its stdout, cell done", scaled, "Bun.spawn(['sleep', '20'], { stdout: 'inherit', stderr: 'inherit' }); 'done'"),
    one("a child process holding stdout, then a call that never answers", scaled, "Bun.spawn(['sleep', '20'], { stdout: 'inherit', stderr: 'inherit' }); await tools.slow({}); 'after'"),
    one("a child awaited by the cell (no tool call)", scaled, "await Bun.spawn(['sleep', '20']).exited; 'after'"),
  ],
}

// One case a process: a case whose scope never closes (a call that ignores interruption) says so and ends at the deadline.
const each = (cases[process.argv[2] ?? "scaled"] ?? [])[Number(process.argv[3] ?? "0")]
if (each === undefined) process.exit(0)
const DEADLINE_MS = process.argv[2] === "default" ? 180_000 : 25_000
setTimeout(() => {
  console.log(JSON.stringify({ case: process.argv[3] ?? "0", hung: `the case did not end within ${DEADLINE_MS / 1000} s: its scope did not close` }))
  process.exit(2)
}, DEADLINE_MS)
const exit = await Effect.runPromise(Fiber.await(Effect.runFork(each)))
if (Exit.isFailure(exit)) console.log(JSON.stringify({ failed: String(exit.cause).slice(0, 300) }))
process.exit(0)
