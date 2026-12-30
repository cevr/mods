// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// The merge queue of a constrained host at the root's seam, on the simulated host (orch-tools-world.ts): a landing and a
// verification run are one run (the owner, 2026-12-29). `land` puts the units handed back in the host's open batch; the batch
// closes on `queue.count` units or `queue.windowMs` after its first, whichever first; its one run merges, runs every line, pushes what is
// green and sends each unit a line blames back to its worker. mods/orchestrate/MergeQueue.tla is the same law over every
// interleaving. OWED says which laws wait for which unit (sim/owed-law.ts).
//
// A run's check answers in its output, one line for each red one: `red <line>: <changed path>, <changed path>`, the changed
// paths it reads. A line whose paths are all one unit's is that unit's; any other is nobody's.
import { Array as Arr, Data, Deferred, Effect, Match, Option } from "effect"
import * as MemoryLedgerStore from "@dotfiles/opencode-orchestrate/memory/ledger-store"
import { batchFindingsName, requestName } from "@dotfiles/opencode-orchestrate/run-docs"
import { LedgerStore } from "@dotfiles/opencode-orchestrate/service"
import * as Tools from "@dotfiles/opencode-orchestrate/tools"
import type { Merged } from "@dotfiles/opencode-work/land"
import { lawsOf, must, type Owed } from "../../sim/owed-law.ts"
import * as RunDocsTest from "@dotfiles/opencode-orchestrate/memory/run-docs"
import { batchIn, boot, implement, mergedSince, ORCHESTRATE, putDoc, recorded, recordLaw, recordOf, requestHeadFor, type Run, runHoldingIn, said, suffixOf, WORK } from "./orch-tools-world.ts"

const Merges = Data.taggedEnum<Merged>()

const REFUSED = "a land refuses units handed back"

const OWED = new Map<string, Owed>([
])
const law = lawsOf(OWED)

const SECOND = 1_000
const MINUTE = 60 * SECOND
const WINDOW = 10 * MINUTE

/** The law's command of `unit`, as its request says it. */
const lawOf = (unit: string) => `bun test laws/${unit}.test.ts`

/** A host whose batch closes on `count` units, or WINDOW after its first. */
const host = Effect.fn("MergeQueue.host")(function* (count: number) {
  const run = yield* boot(1, true, { queue: { count, windowMs: WINDOW } })
  const root = yield* run.world.session(WORK)
  return { run, root }
})

/** `units` laned and handed back ready, each request naming its law's command: their lanes. */
const handedBack = Effect.fn("MergeQueue.handedBack")(function* (run: Run, root: string, units: ReadonlyArray<string>, commandOf: (unit: string) => Option.Option<string> = (unit) => Option.some(lawOf(unit))) {
  const lanes = new Map<string, string>()
  for (const unit of units) {
    const laned = yield* run.probe(root, ORCHESTRATE, { action: "lane", unit })
    lanes.set(unit, suffixOf(laned.text))
    yield* implement(run, root, unit, 1, unit, "ready")
    const command = commandOf(unit)
    if (Option.isSome(command)) recordLaw(run, unit, 1, command.value)
  }
  return lanes
})

const firstLine = (text: string) => text.split("\n")[0] ?? ""

/** The one call: every unit handed back (or those named) joins the host's open batch. Its answer's text. */
const queued = Effect.fn("MergeQueue.queued")(function* (run: Run, root: string, units: ReadonlyArray<string> = []) {
  const answer = yield* run.probe(root, ORCHESTRATE, { action: "land", ...Arr.match(units, { onEmpty: () => ({}), onNonEmpty: (named) => ({ units: [...named] }) }) })
  yield* must(!answer.error, `${REFUSED}: ${firstLine(answer.text)}`)
  return answer.text
})

const steps = (run: Run, kind: string) => run.memory.landing.steps.filter((step) => step.startsWith(`${kind} `)).length
const pushes = (run: Run) => steps(run, "push")
/** The checks a run's lines ran in: a gate or a merge check. */
const checks = (run: Run) => steps(run, "gate") + steps(run, "merge-check")
/** Every branch a run merged into its candidate, oldest first. */
const mergedEver = (run: Run) => mergedSince(run, 0)

/** What each unit's log reads: its state and round. */
const stands = (run: Run, unit: string) =>
  Option.match(Option.fromUndefinedOr(run.logs.get(unit)), { onNone: () => "none", onSome: ({ state, round }) => `${state} r${round}` })

/** Runs on until each unit stands as `expected` says, `limit` at most. */
const until = (run: Run, expected: Readonly<Record<string, string>>, limit: number) =>
  run.world.until(() => Object.entries(expected).every(([unit, state]) => stands(run, unit) === state), limit, SECOND).pipe(
    Effect.catch(() => must(false, `not ${Object.entries(expected).map((each) => each.join(" ")).join(", ")} within ${limit / SECOND} s, but ${Object.keys(expected).map((unit) => `${unit} ${stands(run, unit)}`).join(", ")}`)),
    Effect.andThen(run.world.until(run.settled, MINUTE)),
  )

/** The units the candidate a check runs on holds: those merged since the integration checkout was last put on main. */
const inCandidate = (run: Run): ReadonlyArray<string> => {
  const from = run.memory.landing.steps.findLastIndex((step) => step.startsWith("start "))
  return mergedSince(run, Math.max(0, from)).map((branch) => branch.split("/").at(-1) ?? branch)
}

/** Every check of a candidate that holds `unit` is red on `line`, whose changed paths are `paths`. */
const redWith = (run: Run, unit: string, line: string, paths: ReadonlyArray<string>) => {
  const world = run.memory.landing.checks
  const own = world.get.bind(world)
  Object.assign(world, {
    get: (key: string) =>
      Match.value(/ (?:gate|merge)$/.test(key) && inCandidate(run).includes(unit)).pipe(
        Match.when(true, () => ({ code: 1, output: `red ${[line, ...Arr.filter([paths.join(", ")], (some) => some !== "")].join(": ")}\n` })),
        Match.orElse(() => own(key)),
      ),
  })
}

/** The letters `session` has now. */
const letters = (run: Run, session: string) =>
  run.world
    .messages(session)
    .filter((message) => message.type === "synthetic")
    .map(said)

/** Holds that a letter to `session` after its first `from` names each of `units` with `line`. */
const toldOf = (run: Run, session: string, from: number, units: ReadonlyArray<string>, line: string) => {
  const since = letters(run, session).slice(from)
  return must(units.every((unit) => since.some((letter) => letter.includes(unit) && letter.includes(line))), `the root is not told ${line} for ${units.join(", ")}: ${since.join("\n")}`)
}

/** Each unit's row on the ledger, which the land and the dock read: its status. */
const rows = (run: Run) =>
  LedgerStore.use((store) => store.units("world")).pipe(
    Effect.map((all) => all.map((row) => `${row.id} ${row.status}`).toSorted()),
    Effect.provide(MemoryLedgerStore.layerOn(run.ledger)),
    Effect.orDie,
  )

/** The closed batch that covers `unit`, as the runs' documents hold it. */
const batchOf = (run: Run, unit: string) =>
  Arr.findFirst([...run.docs.batches.values()], (batch) => batch.text.includes(`${unit} r1`))

/** Holds each check until the returned effect lets them go; `held`: one waits there. */
const holding = Effect.fn("MergeQueue.holding")(function* (run: Run) {
  const gate = yield* Deferred.make<void>()
  const seen = { held: false }
  run.memory.landing.checkHold.gate = Effect.andThen(Effect.sync(() => { seen.held = true }), Deferred.await(gate))
  return { seen, release: Deferred.succeed(gate, void 0) }
})

const runStarted = (run: Run, seen: { readonly held: boolean }) => run.world.until(() => seen.held, WINDOW + MINUTE, SECOND)

law("OneCallOneBatch", "one call puts every unit handed back in one batch, which waits its window and lands them in one push", () =>
  Effect.gen(function* () {
    const { run, root } = yield* host(3)
    yield* handedBack(run, root, ["u1", "u2"])
    const answer = yield* queued(run, root)
    const named = new Set(answer.match(/\bbatch-[a-z0-9._-]*[a-z0-9]/g) ?? [])
    yield* must(answer.includes("u1") && answer.includes("u2") && named.size === 1, `the answer does not name one batch of u1 and u2: ${answer}`)
    yield* run.world.advance(WINDOW - MINUTE)
    yield* must(run.memory.landing.steps.length === 0, `the run started before its batch closed: ${run.memory.landing.steps.join(", ")}`)
    yield* until(run, { u1: "merged r1", u2: "merged r1" }, 5 * MINUTE)
    yield* must(pushes(run) === 1, `not one push: ${pushes(run)}`)
  }),
)

law("CountClosesABatch", "a batch of count units starts at once, its window not waited for", () =>
  Effect.gen(function* () {
    const { run, root } = yield* host(2)
    yield* handedBack(run, root, ["u1", "u2"])
    yield* queued(run, root, ["u1", "u2"])
    yield* until(run, { u1: "merged r1", u2: "merged r1" }, MINUTE)
  }),
)

law("RootsShareTheBatch", "two roots' units on one host are one batch and one run", () =>
  Effect.gen(function* () {
    const { run, root } = yield* host(2)
    const other = yield* run.world.session(WORK)
    yield* handedBack(run, root, ["u1"])
    yield* handedBack(run, other, ["u2"])
    yield* queued(run, root, ["u1"])
    yield* queued(run, other, ["u2"])
    yield* until(run, { u1: "merged r1", u2: "merged r1" }, MINUTE)
    yield* must(pushes(run) === 1 && checks(run) === 1, `not one run: ${checks(run)} checks, ${pushes(run)} pushes`)
  }),
)

law("TheRunIsTheVerification", "one run checks once and pushes once; no verifier starts and nothing is left to verify or land", () =>
  Effect.gen(function* () {
    const { run, root } = yield* host(2)
    yield* handedBack(run, root, ["u1", "u2"])
    const before = run.children(root).length
    yield* queued(run, root)
    yield* until(run, { u1: "merged r1", u2: "merged r1" }, MINUTE)
    yield* must(checks(run) === 1 && pushes(run) === 1, `not one run: ${checks(run)} checks, ${pushes(run)} pushes`)
    yield* must(run.children(root).length === before, "the run started an agent")
    const status = yield* run.probe(root, ORCHESTRATE, { action: "status" })
    yield* must(!/action: "(?:verify|land)"/.test(status.text), `status still asks for a step: ${status.text}`)
  }),
)

law("ThePassIsRecorded", "a green batch is accepted on the ledger with each line once, and names each unit's head; each unit reads landed", () =>
  Effect.gen(function* () {
    const { run, root } = yield* host(3)
    const shared = lawOf("shared")
    yield* handedBack(run, root, ["u1", "u2", "u3"], (unit) => Option.some(Match.value(unit).pipe(Match.when("u3", () => lawOf("u3")), Match.orElse(() => shared))))
    yield* queued(run, root)
    yield* until(run, { u1: "merged r1", u2: "merged r1", u3: "merged r1" }, MINUTE)
    const kept = yield* rows(run)
    yield* must(kept.join() === "u1 landed,u2 landed,u3 landed", `the ledger's rows: ${kept.join(", ")}`)
    const batch = batchOf(run, "u1")
    yield* must(Option.exists(batch, (each) => Option.contains(each.verdict, "accepted")), "the batch has no accepted verdict on the ledger")
    yield* must(Option.exists(batch, (each) => ["u1", "u2", "u3"].every((unit) => each.text.includes(requestHeadFor(unit, 1)))), "the batch does not name each unit's head")
    const lines = Option.getOrElse(Option.flatMap(batch, (each) => each.findings), () => "")
    for (const command of [shared, lawOf("u3")]) yield* must(lines.split(command).length === 2, `${command} is not one line of the run (${batchFindingsName("<batch>")}): ${lines}`)
  }),
)

law("ARedUnitFallsOut", "a unit a red line blames goes back to its worker with the line; the rest is checked again without it and lands", () =>
  Effect.gen(function* () {
    const { run, root } = yield* host(2)
    const lanes = yield* handedBack(run, root, ["u1", "u2"])
    redWith(run, "u1", "types mods/a", [`${lanes.get("u1")}/changed.ts`])
    const from = letters(run, root).length
    yield* queued(run, root)
    yield* until(run, { u1: "implement r2", u2: "merged r1" }, MINUTE)
    yield* must(pushes(run) === 1 && inCandidate(run).join() === "u2", `main took ${inCandidate(run).join(", ")} in ${pushes(run)} pushes`)
    yield* must(checks(run) === 2, `the head without u1 was not checked by itself: ${checks(run)} checks`)
    yield* toldOf(run, root, from, ["u1"], "types mods/a")
  }),
)

law("AConflictFallsOut", "a unit that does not merge goes back with the conflict's files; the rest lands", () =>
  Effect.gen(function* () {
    const { run, root } = yield* host(2)
    yield* handedBack(run, root, ["u1", "u2"])
    run.memory.landing.merges.set("feat/u1", Merges.Conflict({ files: ["mods/a/clash.ts"] }))
    const from = letters(run, root).length
    yield* queued(run, root)
    yield* until(run, { u1: "implement r2", u2: "merged r1" }, MINUTE)
    yield* toldOf(run, root, from, ["u1"], "mods/a/clash.ts")
  }),
)

law("ABlamelessRedReturnsTheBatch", "a red line no one unit is blamed for lands nothing and sends every unit back with it", () =>
  Effect.gen(function* () {
    // The line names no path, then paths of both units.
    for (const both of [false, true]) {
      const { run, root } = yield* host(2)
      const lanes = yield* handedBack(run, root, ["u1", "u2"])
      redWith(run, "u2", "tests", Arr.filter(["u1", "u2"], () => both).map((unit) => `${lanes.get(unit)}/changed.ts`))
      const from = letters(run, root).length
      yield* queued(run, root)
      yield* until(run, { u1: "implement r2", u2: "implement r2" }, MINUTE)
      yield* must(pushes(run) === 0, "a red batch was pushed")
      yield* toldOf(run, root, from, ["u1", "u2"], "tests")
    }
  }),
)

law("AHandBackWaitsForTheNextBatch", "a unit queued while a run runs is in no part of it, and lands by the next", () =>
  Effect.gen(function* () {
    const { run, root } = yield* host(2)
    yield* handedBack(run, root, ["u1", "u2"])
    const { seen, release } = yield* holding(run)
    yield* queued(run, root)
    yield* runStarted(run, seen)
    yield* handedBack(run, root, ["u3"])
    yield* queued(run, root, ["u3"])
    yield* release
    yield* until(run, { u1: "merged r1", u2: "merged r1" }, MINUTE)
    yield* must(stands(run, "u3") === "verify r1" && !mergedEver(run).includes("feat/u3"), `u3 joined the run: ${stands(run, "u3")}, merged ${mergedEver(run).join(", ")}`)
    yield* until(run, { u3: "merged r1" }, WINDOW + MINUTE)
    yield* must(pushes(run) === 2, `not two pushes: ${pushes(run)}`)
  }),
)

law("ARestartKeepsTheBatch", "a restart mid-run lands nothing by itself and drops nothing: the batch is run again and lands once", () =>
  Effect.gen(function* () {
    const { run, root } = yield* host(2)
    yield* handedBack(run, root, ["u1", "u2"])
    const { seen, release } = yield* holding(run)
    yield* queued(run, root)
    yield* runStarted(run, seen)
    yield* run.world.restart
    yield* must(pushes(run) === 0 && stands(run, "u1") === "verify r1", `the restart decided the batch: u1 ${stands(run, "u1")}, ${pushes(run)} pushes`)
    yield* release
    yield* until(run, { u1: "merged r1", u2: "merged r1" }, 5 * MINUTE)
    yield* must(pushes(run) === 1, `not one push: ${pushes(run)}`)
  }),
)

law("NoLawNoBatch", "a hand-back names its unit's law in the call's `law` field: one without it is refused by that name, whatever its request document says, and one with it lands on that line", () =>
  Effect.gen(function* () {
    const { run, root } = yield* host(1)
    yield* handedBack(run, root, ["u1"], () => Option.none())
    const child = run.children(root).at(-1)?.id ?? ""
    const command = "bun test ./typed.test.ts"
    putDoc(run, "u1", requestName(1), `Head: ${requestHeadFor("u1", 1)}\nLaw: bun test ./prose.test.ts\n`)
    const refused = yield* run.probe(root, ORCHESTRATE, { action: "land", units: ["u1"] })
    yield* must(refused.error && refused.text.includes("u1") && refused.text.includes("`law`"), `the refusal does not ask for the hand-back's law: ${firstLine(refused.text)}`)
    yield* must(run.memory.landing.steps.length === 0, "a unit with no law was run")
    const call = { unit: "u1", round: 1, head: requestHeadFor("u1", 1) }
    for (const fields of [call, { ...call, law: " " }, { ...call, law: "true\nfalse" }]) {
      const bare = yield* run.probe(child, "hand_back", fields)
      yield* must(bare.error && bare.text.includes("law"), `a hand-back with no command in its law is not refused by the field's name: ${firstLine(bare.text)}`)
    }
    const told = yield* run.probe(child, "hand_back", { ...call, law: command })
    yield* must(!told.error, `the hand-back was refused: ${firstLine(told.text)}`)
    const batch = batchIn(yield* queued(run, root, ["u1"]))
    yield* until(run, { u1: "merged r1" }, 5 * MINUTE)
    yield* recorded(run, batch)
    const said = recordOf(run, batch)
    yield* must(said.includes(command) && !said.includes("prose.test.ts"), `the run's lines are not the hand-back's law: ${said}`)
  }),
)

law("OlderHandBack", "a unit handed back before the call carried a law lands with no law line of its own, and the run's record says so", () =>
  Effect.gen(function* () {
    const { run, root } = yield* host(2)
    yield* handedBack(run, root, ["u1", "u2"])
    run.docs.docs.delete(RunDocsTest.keyOf({ run: runHoldingIn(run, "u1"), unit: Option.some("u1"), name: "hand-back-1" }))
    putDoc(run, "u1", requestName(1), `Head: ${requestHeadFor("u1", 1)}\nLaw: bun test ./prose.test.ts\n`)
    const batch = batchIn(yield* queued(run, root))
    yield* until(run, { u1: "merged r1", u2: "merged r1" }, 5 * MINUTE)
    yield* recorded(run, batch)
    const said = recordOf(run, batch)
    yield* must(said.includes("u1: no law line of its own") && !said.includes("u2: no law line") && !said.includes("prose.test.ts"), `the record does not say which unit ran without a law: ${said}`)
  }),
)

law("HandBackMoves", "the call moves its unit to verify at its round, and only for a unit's implementor or a root", () =>
  Effect.gen(function* () {
    const { run, root } = yield* host(1)
    yield* run.probe(root, ORCHESTRATE, { action: "lane", unit: "u1" })
    yield* implement(run, root, "u1", 1, "u1", "none")
    const child = run.children(root).at(-1)?.id ?? ""
    const input = { unit: "u1", round: 1, head: requestHeadFor("u1", 1), law: "true" }
    const unknown = yield* run.probe(child, "hand_back", { ...input, unit: "nobody" })
    yield* must(unknown.error && unknown.text.includes("nobody"), `a unit no run holds was handed back: ${firstLine(unknown.text)}`)
    yield* run.probe(root, "subagent", { agent: "worker", description: "looks on", prompt: "Look.", background: true })
    yield* run.world.until(run.settled, MINUTE)
    const onlooker = Option.getOrElse(Option.map(Arr.findFirst(run.children(root), (each) => each.id !== child), (each) => each.id), () => "")
    const foreign = yield* run.probe(onlooker, "hand_back", input)
    yield* must(foreign.error && foreign.text.includes("only a unit's implementor"), `another agent handed the unit back: ${firstLine(foreign.text)}`)
    yield* must(!(yield* run.probe(child, "hand_back", input)).error, "its implementor's hand-back was refused")
    yield* run.world.until(() => stands(run, "u1") === "verify r1", MINUTE)
    yield* must(stands(run, "u1") === "verify r1", `the hand-back did not move its unit: ${stands(run, "u1")}`)
  }),
)

law("OneActionLands", "the input has one action that lands and verifies, and asks the caller for no weight of a run", () =>
  Effect.gen(function* () {
    const actions: ReadonlyArray<string> = Tools.ACTIONS
    yield* must(!actions.includes("verify"), `the input still takes verify beside land: ${actions.join(", ")}`)
    yield* must(actions.toSorted().join() === "land,lane,status", `the actions: ${actions.join(", ")}`)
    const fields: ReadonlyArray<string> = Object.values(Tools.FIELDS).flat()
    yield* must(!fields.some((field) => /heavy|light|weight|class/i.test(field)), `the input asks for a class: ${fields.join(", ")}`)
    yield* must(!/\b(?:heavy|light)\b/i.test(Tools.ORCHESTRATE_DESCRIPTION), "the description speaks of heavy or light")
  }),
)

law("VerifyNamesTheLand", "the old verify call is refused with the land call named, and builds nothing", () =>
  Effect.gen(function* () {
    const { run, root } = yield* host(1)
    yield* handedBack(run, root, ["u1"])
    const answer = yield* run.probe(root, ORCHESTRATE, { action: "verify", units: ["u1"] })
    yield* must(answer.error, `a verify still builds a batch of its own: ${firstLine(answer.text)}`)
    yield* must(answer.text.includes('orchestrate({ action: "land"') && run.candidateMerges.length === 0, `the refusal does not name the land: ${answer.text}`)
  }),
)
