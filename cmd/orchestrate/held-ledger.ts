// A ledger in memory that behaves as the host's ledger child does across a process (process/ledger-store.ts): a write
// is queued and lands later, and every read first waits for the writes queued before it to land. Its writes land only
// while it is open; each read is counted, with what it read, so a test can say how many reads a call's answer made and
// whether the answer waited on writes landing. The orchestrate plugin on the world with this ledger (`orchestrateOn`):
// the composition of sim/plugins.ts `orchestrate`, its ledger the held one.
import { Effect, Latch, Layer, Option } from "effect"
import type { CallLine } from "@dotfiles/opencode-orchestrate/call-line"
import type { LedgerWrite } from "@dotfiles/opencode-orchestrate/ledger-store"
import * as CodexAdmissionTest from "@dotfiles/opencode-orchestrate/memory/codex-admission"
import * as FleetTest from "@dotfiles/opencode-orchestrate/memory/fleet"
import * as HostKeepTest from "@dotfiles/opencode-orchestrate/memory/host-keep"
import * as MemoryLedgerStore from "@dotfiles/opencode-orchestrate/memory/ledger-store"
import * as MainLineTest from "@dotfiles/opencode-orchestrate/memory/main-line"
import * as RunDocsTest from "@dotfiles/opencode-orchestrate/memory/run-docs"
import * as SkillTest from "@dotfiles/opencode-orchestrate/memory/skill"
import * as WorkGitTest from "@dotfiles/opencode-orchestrate/memory/work-git"
import * as LedgerStepLog from "@dotfiles/opencode-orchestrate/ledger/step-log"
import { LedgerPlace, LedgerStore } from "@dotfiles/opencode-orchestrate/service"
import { teedCallLog, type OrchestrateDoubles } from "../../sim/plugins.ts"
import { hosted, type LedgerLayer, make as makeOrchestrate, type RecordLayer } from "./server.ts"

/** A read of the held ledger: its kind, and whether it answered (a read still waiting on held writes has not). */
export interface Read {
  readonly kind: string
  done: boolean
}

/** The held ledger's switch and its count of reads. */
export interface Held {
  /** Every read made, in order: its kind, and whether it has answered. */
  readonly reads: Array<Read>
  /** Writes queued and not landed. */
  readonly queued: () => number
  /** Lands every queued write, in order, and every later write at once. */
  readonly open: Effect.Effect<void>
  /** Queues every later write until the next `open`. */
  readonly close: Effect.Effect<void>
}

/** The held ledger over `memory`: open at first. */
export const held = (memory: MemoryLedgerStore.Memory) => {
  const inner = Effect.runSync(LedgerStore.use((store) => Effect.succeed(store)).pipe(Effect.provide(MemoryLedgerStore.layerOn(memory))))
  const queue: Array<ReadonlyArray<LedgerWrite>> = []
  const landed = Latch.makeUnsafe(true)
  const reads: Array<Read> = []
  let opened = true
  const drain: Effect.Effect<void> = Effect.suspend(() => {
    return Option.match(Option.fromUndefinedOr(queue.shift()), {
      onNone: () => landed.open.pipe(Effect.asVoid),
      onSome: (next) => Effect.andThen(inner.write(next), drain),
    })
  })
  /** A read: counted, then made once every write queued before it has landed; marked done when it answers. */
  const read = <A, E>(kind: string, made: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.suspend(() => {
      const each = { kind, done: false }
      reads.push(each)
      return Effect.andThen(landed.await, made).pipe(Effect.tap(() => Effect.sync(() => { each.done = true })))
    })
  // Across a process: no `unitsNow`, whatever the memory under it offers.
  const store: LedgerStore["Service"] = {
    down: inner.down,
    costs: inner.costs,
    lead: inner.lead,
    write: (writes) =>
      Effect.suspend(() => {
        if (opened && queue.length === 0) return inner.write(writes)
        queue.push(writes)
        return landed.close.pipe(Effect.asVoid)
      }),
    settled: read("settled", inner.settled),
    sessions: (filter) => read("sessions", inner.sessions(filter)),
    units: (repo) => read("units", inner.units(repo)),
    plans: (key) => read("plans", inner.plans(key)),
    hostSessions: (filter) => read("hostSessions", inner.hostSessions(filter)),
    stepRoots: read("stepRoots", inner.stepRoots),
  }
  return {
    held: {
      reads,
      queued: () => queue.length,
      open: Effect.suspend(() => {
        opened = true
        return drain
      }),
      close: Effect.sync(() => {
        opened = false
      }),
    } satisfies Held,
    layer: Layer.succeed(LedgerStore, store),
  }
}

/** The orchestrate plugin on the world as sim/plugins.ts `orchestrate` composes it, its ledger `ledger`. */
export const orchestrateOn = (doubles: OrchestrateDoubles & { readonly lines?: Array<CallLine> }, ledger: Layer.Layer<LedgerStore>, record?: RecordLayer) => {
  const docs = doubles.docs ?? RunDocsTest.empty()
  const layer: LedgerLayer = () => Layer.mergeAll(ledger, Layer.succeed(LedgerPlace, LedgerPlace.of({ repo: "world", host: "sim" })), RunDocsTest.layer(docs))
  return makeOrchestrate(
    (ctx, _options, start) =>
      Layer.mergeAll(
        hosted(ctx, start),
        teedCallLog(doubles.lines ?? []),
        CodexAdmissionTest.layer((model, role) => Option.getOrUndefined((doubles.codex ?? (() => Option.none()))(model, role))),
        LedgerStepLog.layer,
        SkillTest.skill({ history: [] }),
        FleetTest.layer(doubles.fleet ?? []),
        HostKeepTest.layer(doubles.hostKeep),
        MainLineTest.layer(doubles.mainLine ?? (() => Option.none()), doubles.refs, doubles.mergeCandidate, doubles.advance),
        WorkGitTest.layer(doubles.workGit ?? WorkGitTest.world()),
      ),
    void 0,
    record,
    layer,
  )
}
