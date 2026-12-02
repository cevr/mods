// The review lifecycle within one server life over one store (the model: lifecycle.ts): random histories of
// requests, retries, revisions, windows, expiry, prune, forgetting and archive keep a verdict bound to what was
// reviewed. Beside it, the round-3 verifier's late-reviewer probe as a named case and the stale verdict (bytes changed
// under a review). Restarts and a store rebuilt empty are lifecycle-restarts.sim.test.ts; the retry contract's every
// cell in every retry order is retry-orders.sim.test.ts.
import { expect as bunExpect } from "bun:test"
import { Effect, Option } from "effect"
import { LAUNCH_RESULT_MS } from "@dotfiles/opencode-leaf/review"
import { SERIES_RETAIN_MS } from "@dotfiles/opencode-leaf/model"
import { generator } from "../../sim/runtime.ts"
import * as Seed from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { leafWrites, letters, machine, plugin, resultJson, reviewIdOf, script, SYNC_MS, tamper, WORK } from "./drive.ts"
import { encodeJson, history, HISTORIES, ONE_LIFE } from "./lifecycle.ts"
import { PLAN } from "./server.ts"

const { seeded } = Seed.simulationRunner("cmd/leaf/lifecycle.sim.test.ts")

const HOUR = 3_600_000

// The round-3 verifier's probe (late-reviewer.ts), verbatim but for its imports and its exit code, which is this
// test's assertion: a window still open when the review expires answers after the prune and a retry of the same call
// with changed bytes. Red at 1dcfe9ac (observed [["expired",null],["sent","approve"]]), green here.
Seed.simulationTest(
  "verifier r3 late-reviewer: a late ordinary verdict after expiry and prune never answers the retried call",
  Effect.gen(function* () {
    const m = machine()
    m.files.set("notes.md", "# First synthetic submission\n")
    const world = World.make({ seed: 77412, script })
    const leaf = plugin(m)
    yield* world.load(leaf, { directory: WORK, options: { intervalMs: HOUR } })
    const owner = yield* world.session(WORK, { title: "synthetic retention owner" })
    const submit = () => world.toolAgain(owner, { messageID: "msg_later", callID: "call_later" }, PLAN, { path: "notes.md" })
    const what = () => letters(world, owner).map(({ metadata }) => [metadata.outcome, metadata.verdict])
    const old = yield* submit()
    const oldId = yield* Effect.fromOption(reviewIdOf(old.output))
    // The old terminal's output destination was fixed at launch. The terminal is
    // independent of the server and only writes a result when its user answers.
    const oldTerminalFinishes = () => leafWrites(m, oldId, resultJson("approve"))
    yield* world.advance(LAUNCH_RESULT_MS + 2 * HOUR)
    yield* Effect.log("expired-open-terminal", encodeJson(what()))
    yield* world.advance(SERIES_RETAIN_MS + 2 * HOUR)
    const pruned = !m.reviews.has(oldId) && !world.storage.get(leaf.id)?.has(`review:${oldId}`)
    m.files.set("notes.md", "# Different synthetic submission\n")
    const retry = yield* submit()
    const newId = yield* Effect.fromOption(reviewIdOf(retry.output))
    const fresh = m.reviews.get(newId)?.result._tag
    yield* oldTerminalFinishes()
    yield* world.advance(HOUR)
    const observed = what()
    yield* Effect.log("late-old-verdict", encodeJson({ pruned, sameDestination: oldId === newId, fresh, launchedNewTerminal: false, observed }))
    bunExpect({ pruned, observed: observed.length }).toEqual({ pruned: true, observed: 1 })
  }),
)

seeded("bytes changed under an open review: the verdict for them is a stale verdict, never delivered as an approval", ({ seed, expect }) =>
  Effect.gen(function* () {
    const m = machine()
    m.files.set("notes.md", "# Plan\n")
    const world = World.make({ seed, script })
    yield* world.load(plugin(m), { directory: WORK, options: { intervalMs: HOUR } })
    const session = yield* world.session(WORK, { title: "root" })
    const id = yield* Effect.fromOption(reviewIdOf((yield* world.tool(session, PLAN, { path: "notes.md" })).output))
    yield* tamper(m, id, "# Something else, staged in its place\n")
    yield* leafWrites(m, id, resultJson("approve"))
    yield* world.advance(SYNC_MS)
    const said = letters(world, session).map(({ metadata, text }) => [metadata.outcome, Option.fromUndefinedOr(metadata.verdict), text.includes("not for the bytes this review recorded")])
    expect(said).toEqual([["unavailable", Option.none(), true]])
  }),
)

// The lifecycle model in one server life: random histories, several windows open at once, checked after every step.
seeded("any history of requests, retries, revisions, windows, expiry, prune and archive in one server life keeps a verdict bound to what was reviewed", ({ seed, expect }) =>
  Effect.gen(function* () {
    const random = generator(`leaf-lifecycle-${seed}`)
    const tally = { approvals: 0, strays: 0 }
    for (let each = 0; each < HISTORIES; each += 1) yield* history(seed * 100 + each, random, expect, tally, ONE_LIFE)
    yield* Effect.logDebug("lifecycle", encodeJson(tally))
    // The checks ran: approvals were delivered and checked.
    expect(tally.approvals).toBeGreaterThan(0)
  }),
)
