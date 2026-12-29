// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// One real run of the merge queue on the simulated host as a trace of mods/orchestrate/MergeQueue.tla: each write of the
// queue's document and each step of the landing, in the order they came. A run that conforms is a behaviour of the spec, so what
// the model proves of every interleaving holds of these steps. The teeth: the same run with a step moved, left out or
// doubled is no behaviour of it.
// @reads mods/orchestrate/MergeQueue.tla mods/orchestrate/MergeQueue.cfg
import * as BunServices from "@effect/platform-bun/BunServices"
import type { Observation } from "everystate"
import { Array as Arr, Effect, Match, Option, Schema } from "effect"
import * as MergeQueue from "@dotfiles/opencode-orchestrate/merge-queue"
import * as RunDocsTest from "@dotfiles/opencode-orchestrate/memory/run-docs"
import { REPOSITORY_RUN } from "@dotfiles/opencode-orchestrate/record"
import { simulationRunner } from "../../sim/seed.ts"
import { conformTo } from "../../tests/spec-trace.ts"
import { boot, handBack, landed, lawFor, ORCHESTRATE, redHolding, type Run, suffixOf, WORK } from "./orch-tools-world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/merge-queue-trace.sim.test.ts")
const QUEUE = RunDocsTest.keyOf({ run: REPOSITORY_RUN, unit: Option.none(), name: MergeQueue.QUEUE_DOC })
const decodeQueue = Schema.decodeUnknownSync(Schema.fromJsonString(MergeQueue.Queue))

/** The ledger's word for a unit, as the spec's. */
const STANDS = new Map([["implement", "working"], ["verify", "queued"], ["merged", "landed"]])

/** What a run did, in order: a step of the landing, or the queue's document as it was written then, with where the ledger had each unit. */
type Event = { readonly step: string } | { readonly queue: MergeQueue.Queue; readonly unit: Readonly<Record<string, string>> }

/** Records `run`'s events from now on. */
const recording = (run: Run): ReadonlyArray<Event> => {
  const events: Array<Event> = []
  const { steps } = run.memory.landing
  const push = steps.push.bind(steps)
  Object.assign(steps, { push: (...made: ReadonlyArray<string>) => (events.push(...made.map((step) => ({ step }))), push(...made)) })
  const { docs } = run.docs
  const set = docs.set.bind(docs)
  Object.assign(docs, {
    set: (key: string, revisions: ReadonlyArray<{ readonly body: string; readonly at: number }>) => {
      if (key === QUEUE) events.push(...Option.toArray(Option.map(Arr.last(revisions), (newest) => ({ queue: decodeQueue(newest.body), unit: Object.fromEntries(["u1", "u2"].map((unit) => [unit, STANDS.get(run.logs.get(unit)?.state ?? "") ?? "unknown"])) }))))
      return set(key, [...revisions])
    },
  })
  return events
}

/** The spec's line of a run's: a unit's own law, or the repository's check. */
const LAWS = ["u1", "u2"].map(lawFor)
const lineOf = (name: string) => Match.value(LAWS.includes(name)).pipe(Match.when(true, () => "law"), Match.orElse(() => "check"))
const EMPTY: MergeQueue.Queue = { next: 1, running: [] }

/** The open batch's units. */
const waitingIn = (queue: MergeQueue.Queue) => (queue.waiting?.units ?? []).map((unit) => unit.unit)

/** What a step of the landing is in the spec: a candidate made, or main moved. */
const stepOf = (step: string): ReadonlyArray<Observation> =>
  Match.value(step.split(" ")[0]).pipe(
    Match.when("gate", (): ReadonlyArray<Observation> => [{ action: "Merge", params: ["r1"] }]),
    Match.when("push", (): ReadonlyArray<Observation> => [{ action: "Push", params: ["r1"] }]),
    Match.orElse(() => []),
  )

/** The running batch's own changes since `before`: closed, a unit sent back, or recorded. */
const runOf = (before: Option.Option<MergeQueue.Batch>, now: Option.Option<MergeQueue.Batch>, unit: Readonly<Record<string, string>>, count: number): ReadonlyArray<Observation> => {
  const known = Option.match(before, { onNone: () => 0, onSome: (batch) => batch.outcomes.length })
  const fell = Option.toArray(now).flatMap((batch) => batch.outcomes.slice(known)).filter((outcome) => outcome.as === "fallen")
  return [
    ...Arr.filter(Option.toArray(now), () => Option.isNone(before)).flatMap((batch) => [...Arr.filter([{ action: "Tick" }], () => batch.units.length < count), { action: "Close", params: ["r1"] }]),
    ...fell.map((outcome) => ({ action: "RedOf", params: ["r1", lineOf(outcome.lines[0] ?? ""), outcome.unit] })),
    ...Arr.filter([{ action: "Record", params: ["r1"], state: { unit } }], () => Option.isSome(before) && Option.isNone(now)),
  ]
}

/** The lines a landed batch's record names as green on the head it pushed: they came before its push. */
const greenIn = (now: Option.Option<MergeQueue.Batch>): ReadonlyArray<Observation> =>
  Arr.dedupe(Option.toArray(now).filter((batch) => batch.outcomes.some((outcome) => outcome.as === "landed")).flatMap((batch) => batch.lines.filter((line) => line.said.startsWith("exit 0,")).map((line) => lineOf(line.name)))).map((line) => ({ action: "Green", params: ["r1", line] }))

/** The events as the spec's actions, each with what the run's own record says then. */
const traceOf = (events: ReadonlyArray<Event>, count: number): ReadonlyArray<Observation> => {
  const trace: Array<Observation> = [{ state: { age: 0, stops: 0, foreign: false } }]
  let before = EMPTY
  let pushing = Option.none<number>()
  for (const event of events) {
    if ("step" in event) {
      if (event.step.startsWith("push ")) pushing = Option.some(trace.length)
      trace.push(...stepOf(event.step))
      continue
    }
    const { queue, unit } = event
    const was = waitingIn(before)
    trace.push(...waitingIn(queue).filter((each) => !was.includes(each)).map((each) => ({ action: "HandBack", params: [each] })))
    const now = Arr.head(queue.running)
    const green = greenIn(now)
    if (Option.isSome(pushing) && green.length > 0) {
      trace.splice(pushing.value, 0, ...green)
      pushing = Option.none()
    }
    trace.push(...runOf(Arr.head(before.running), now, unit, count))
    before = queue
  }
  return trace
}

const conforms = (trace: ReadonlyArray<Observation>) => conformTo("mods/orchestrate/MergeQueue.tla", "mods/orchestrate/MergeQueue.cfg", trace).pipe(Effect.provide(BunServices.layer), Effect.orDie)

seeded("a run that sends one unit back, lands the rest, and lands that unit's next round after its window conforms to MergeQueue.tla", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* boot(seed, true, { queue: { count: 2, windowMs: 600_000 } })
    const root = yield* run.world.session(WORK)
    const lanes: Array<string> = []
    for (const unit of ["u1", "u2"]) {
      lanes.push(suffixOf((yield* run.probe(root, ORCHESTRATE, { action: "lane", unit })).text))
      yield* handBack(run, root, unit)
    }
    const events = recording(run)
    const green = redHolding(run, "u2", lanes[1] ?? "", "types")
    yield* landed(run, root)
    green()
    expect([run.logs.get("u1"), run.logs.get("u2")]).toEqual([{ state: "merged", round: 1 }, { state: "implement", round: 2 }])
    yield* handBack(run, root, "u2", 2)
    yield* landed(run, root)
    expect(run.logs.get("u2")).toEqual({ state: "merged", round: 2 })

    const trace = traceOf(events, 2)
    const actions = trace.filter((each) => "action" in each).map((each) => each.action)
    expect(actions).toEqual(["HandBack", "HandBack", "Close", "Merge", "RedOf", "Merge", "Green", "Green", "Push", "Record", "HandBack", "Tick", "Close", "Merge", "Green", "Green", "Push", "Record"])
    const found = yield* conforms(trace)
    expect([found.status, found.matched, found.message]).toEqual(["conforms", found.observations, ""])

    const at = (action: string) => trace.findIndex((each) => "action" in each && each.action === action)
    const without = (index: number) => trace.filter((_, each) => each !== index)
    const doubled = (index: number) => [...trace.slice(0, index + 1), ...trace.slice(index)]
    const teeth = {
      "the rest pushed on the lines of the head that held the fallen unit": without(at("RedOf") + 1),
      "a push with a line not green": without(at("Green")),
      "a batch closed before its count and its window": without(at("Tick")),
      "a second run beside the first": doubled(at("Close")),
      "a batch pushed twice": doubled(at("Push")),
      "a record with no push": without(at("Push")),
    }
    for (const [name, wrong] of Object.entries(teeth)) expect([name, (yield* conforms(wrong)).status]).toEqual([name, "mismatch"])
  }),
)
