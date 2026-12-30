// The orchestrate tool's answer waits on no ledger work it did not wait on before LV-2b (lane-latency): on a ledger whose
// writes land only later (held-ledger.ts, as the host's ledger child takes queued writes), a lane, a land of one unit
// and of two, and a status each answer while the ledger has writes queued, and the reads the call made while it
// answered are no more than the installed pair (mods a60a3276) made. Once the writes land, the rows the ledger wrote reach
// the root's records all the same (LV-2b T3): the fold of the records equals the ledger's own unit rows, every field.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Plugin } from "@opencode/plugin/effect"
import { describe } from "bun:test"
import { Array as Arr, Context, Effect, Layer, Option } from "effect"
import { expect, it } from "effect-bun-test"
import * as MemoryLedgerStore from "@dotfiles/opencode-orchestrate/memory/ledger-store"
import { platform as ownPlatform } from "@dotfiles/opencode-orchestrate/node/platform"
import { requestName } from "@dotfiles/opencode-orchestrate/run-docs"
import { LedgerStore } from "@dotfiles/opencode-orchestrate/service"
import { laneNote } from "@dotfiles/opencode-orchestrate/tools"
import { makeLogCollector } from "../../mods/log-view/lv2-laws.ts"
import { entryOf, jsonOf, liveRecordsIn, storesObserved } from "../../mods/log-view/lv2b-laws.ts"
import * as Plugins from "../../sim/plugins.ts"
import { held, type Held } from "./held-ledger.ts"
import { answerAfter, type Input, boot, encodeProbe, HAND_BACK, lawFor, ORCHESTRATE, PROBE, putDoc, recordLaw, requestHeadFor, stampOf, suffixOf, WORK } from "./orch-tools-world.ts"

const REPO = "world"

/**
 * The reads each call's answer made at the installed pair (mods a60a3276), on this world, with the ledger's writes held:
 * a lane, a status, and the land and the verifies a land now stands for. No call may make more.
 */
const INSTALLED_READS: ReadonlyMap<string, number> = new Map([
  ["lane", 4],
  ["land1", 1],
  ["land2", 2],
  ["status", 2],
])

describe("lane-latency: the orchestrate tool answers without waiting on the ledger's writes", () => {
  it.scopedLive("each call answers with the ledger's writes queued, its reads no more than the installed pair's; the rows still reach the records", () =>
    Effect.gen(function* () {
      const switched: Array<Held> = []
      const collector = makeLogCollector()
      const run = yield* boot(1, true, {
        unitsAnswer: true,
        ledger: (memory) => {
          const made = held(memory)
          switched.push(made.held)
          return made.layer
        },
      })
      const found = Arr.head(switched)
      if (Option.isNone(found)) return yield* Effect.die("no held ledger")
      const ledger = found.value
      /** The kinds of the reads that answered so far. */
      const doneKinds = () => ledger.reads.flatMap((each) => Option.toArray(Option.map(Option.liftPredicate(each, (read) => read.done), (read) => read.kind)))
      yield* run.world.load(Plugins.queue(), { directory: WORK })
      yield* run.world.load(Plugins.questions, { directory: WORK })
      yield* run.world.load(collector.plugin, { directory: WORK })
      // The reads each orchestrate answer could have waited on: those that answered before it did, taken as it answers
      // (one still waiting on held writes, or made after, is off its path).
      const answered: Array<ReadonlyArray<string>> = []
      yield* run.world.load(
        Plugin.define({
          id: "lane-latency.answered",
          effect: (ctx) =>
            ctx.tool.hook("execute.after", (event) =>
              Effect.sync(() => {
                if (event.tool === ORCHESTRATE) answered.push(doneKinds())
              }),
            ),
        }),
        { directory: WORK },
      )
      const root = yield* run.world.session(WORK, { title: "lane-latency" })
      const reads = new Map<string, ReadonlyArray<string>>()
      // A silent note (the rows the ledger wrote, `resume: false`) waits in its session's inbox for the next turn: a turn
      // has ended when no session runs, whatever notes wait.
      const quiet = () => [...run.world.sessions.values()].every((session) => !session.running)
      const ask = (input: Input, name: string = ORCHESTRATE) =>
        Effect.gen(function* () {
          const from = run.world.messages(root).length
          yield* run.world.prompt(root, `${PROBE}${encodeProbe({ name, input })}`)
          yield* run.world.until(quiet, 60_000)
          return answerAfter(run.world.messages(root), from)
        })
      /** One call with the ledger's writes held from before it: its answer, and the reads it made. */
      const heldCall = (name: string, input: Input) =>
        Effect.gen(function* () {
          yield* ledger.close
          const from = doneKinds().length
          const before = answered.length
          const answer = yield* ask(input).pipe(Effect.catchCause(() => Effect.die(`the ${name} did not answer while the ledger held its writes`)))
          expect(answered.length).toBe(before + 1)
          reads.set(name, Option.getOrElse(Arr.get(answered, before), () => []).slice(from))
          yield* ledger.open
          yield* run.world.until(quiet, 60_000)
          return answer
        })
      const implement = (unit: string, path: string) =>
        Effect.gen(function* () {
          putDoc(run, unit, requestName(1), `Head: ${requestHeadFor(unit, 1)}\n`, stampOf(run))
          recordLaw(run, unit, 1, lawFor(unit), stampOf(run))
          const started = yield* ask({ agent: "implementor", step: { run: "repository", unit: unit, round: 1 }, description: laneNote(path), prompt: `${HAND_BACK} implementor ${unit} r1: ready ${requestName(1)}`, background: true }, "subagent")
          expect(started.error).toBe(false)
          yield* run.world.until(quiet, 60_000)
        })
      const laned = yield* heldCall("lane", { action: "lane", unit: "u1" })
      expect(laned.error).toBe(false)
      yield* implement("u1", suffixOf(laned.text))
      expect((yield* heldCall("land1", { action: "land", units: ["u1"] })).error).toBe(false)
      const turns = () => run.world.messages(root).filter((message) => message.type === "assistant").length
      const before = turns()
      yield* run.world.until(() => run.logs.get("u1")?.state === "merged", 15 * 60_000, 1_000)
      yield* run.world.until(quiet, 60_000)
      // The land's record starts no turn of the root's.
      expect(turns()).toBe(before)
      for (const unit of ["v1", "w1"]) {
        const each = yield* ask({ action: "lane", unit })
        yield* implement(unit, suffixOf(each.text))
      }
      expect((yield* heldCall("land2", { action: "land", units: ["v1", "w1"] })).error).toBe(false)
      expect((yield* heldCall("status", { action: "status" })).error).toBe(false)

      yield* run.world.until(() => ["v1", "w1"].every((unit) => run.logs.get(unit)?.state === "merged"), 15 * 60_000, 1_000)

      // No call read more than the installed pair's did while it answered.
      expect([...reads.keys()].toSorted()).toEqual([...INSTALLED_READS.keys()].toSorted())
      const over = [...reads].flatMap(([name, each]) =>
        Option.toArray(Option.liftPredicate({ name, most: Option.getOrElse(Option.fromUndefinedOr(INSTALLED_READS.get(name)), () => 0), reads: each }, (call) => call.reads.length > call.most)),
      )
      expect(over).toEqual([])
      // The rows the ledger wrote reach the records once the writes landed.
      const stored = Context.get(yield* Layer.build(MemoryLedgerStore.layerOn(run.ledger)), LedgerStore)
      // One more turn takes the notes waiting in the root's inbox into its log.
      yield* ask({ action: "status" })
      yield* run.world.until(run.settled, 60_000)
      // Each landed batch is one line of the root's log.
      const told = run.world.messages(root).flatMap((message) => Arr.filter([message], (each) => "text" in each && each.type === "synthetic")).flatMap((message) => Option.toArray(Option.fromNullishOr(/^batch-\d+ landed [^:]+/.exec("text" in message && message.text || "")?.[0])))
      expect(told).toEqual(["batch-1 landed u1", "batch-2 landed v1, w1"])
      const folded = entryOf(storesObserved(liveRecordsIn(collector, run.world), REPO).units, REPO, [])
      expect(folded).toEqual(jsonOf(yield* stored.units(REPO)))
    }).pipe(Effect.provide(Layer.merge(BunServices.layer, ownPlatform))),
  )
})
