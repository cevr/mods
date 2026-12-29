// @reads cmd/* cmd/kernel/fixtures/held-queue
// A subagent whose turn ends while its cell runs on is waiting, not done: its parent is handed the report of the turn
// the cell's end starts, once, and never the words the child said meanwhile. The fork runs from source on a scripted
// model (cell-world.ts), its children held at 4 s of waiting, so each cell runs on after its turn's last word.
import { describe } from "bun:test"
import { Deferred, Effect, Match, Option } from "effect"
import { expect, it } from "effect-bun-test"
import { HttpServerResponse } from "effect/http"
import { kernel, readable, say, toJson, until, world } from "./cell-world.ts"
import { hangGuard } from "./hang-guard.ts"
import { matchingInput } from "./read-path.ts"
import { listen, Platform } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"

const WAIT_MS = 4_000
const INTERIM = "Waiting on my cell."
const HELLO = "Hello, still waiting."
const REPORT = "KID FINAL REPORT 7"
/** Each case's child cell: a shell past the bound that prints, and one whose only call past its turn is routine, with nothing to say: it waits for a page (`GATE`) the test lets go. */
const CELLS = {
  report: `await tools.shell({ command: "perl -e 'select(undef, undef, undef, 12)'", description: "Slow shell" })\nconsole.log("the cell", "went on")`,
  talk: `await tools.shell({ command: "perl -e 'select(undef, undef, undef, 14)'", description: "Slow shell" })\nconsole.log("the cell", "went on")`,
  lost: `await tools.shell({ command: "perl -e 'select(undef, undef, undef, 16)'", description: "Slow shell" })\nconsole.log("the cell", "went on")`,
  quiet: `await tools.queue({ page: "GATE" })\nundefined`,
} as const
type Case = keyof typeof CELLS
/** `lost` has a world of its own: its server is restarted while the child waits. */
const CASES = ["report", "talk", "quiet", "lost"] as const

/** The scripted model: each parent starts its child and says a word a turn; each child runs its cell, waits, then reports. */
const answer = (gate: string) => (body: string) => {
  for (const which of CASES) {
    if (body.includes(`PARENT-${which}`)) {
      if (!body.includes("call_kid")) return kernel("call_kid", `await tools.subagent({ agent: "general", description: "Kid task", prompt: ${toJson(`KID-${which}: run the cell`)}, background: true })`)
      return say("Noted.")
    }
    if (body.includes(`KID-${which}`)) {
      if (!body.includes("call_cell")) return kernel("call_cell", CELLS[which].replace("GATE", gate))
      if (body.includes("the cell went on") || readable(body).includes("its server went")) return say(REPORT)
      if (body.includes("HELLO KID")) return say(HELLO)
      return say(INTERIM)
    }
  }
  return say("Title")
}

/** The results of a child handed to its parent as finished, in the last request that parent made. */
const reports = (body: string) => [...body.matchAll(/<background-result kind="subagent"[^>]*state="completed"[^>]*>([^<]*)</g)].map((found) => (found[1] ?? "").trim())

describe.skipIf(!forkRuns)("a subagent whose cell runs on past its turn", () => {
  const kept = keptScratch(forkRuns, "child-cell-")
  const law = (engine: "bun" | "psychoscript", name: string, cases: ReadonlyArray<Case>) =>
    it.scopedLive.layer(Platform)(
      `law (${engine}): ${name}`,
      () =>
        Effect.gen(function* () {
          const gate = yield* Deferred.make<void>()
          const page = yield* Effect.acquireRelease(listen(0, Effect.as(Deferred.await(gate), HttpServerResponse.text("page"))), (listener) => Effect.andThen(Deferred.succeed(gate, void 0), listener.stop))
          const { work, client, opencode, taken, waitingChild, over } = yield* world(kept.dir(`${engine}-${cases.join("-")}`), { answer: answer(`http://127.0.0.1:${page.port}/`), kernel: { engine, waitMs: WAIT_MS }, plugins: [matchingInput("cmd/kernel/fixtures/held-queue")] })
          const bodies = (which: Case, who: "PARENT" | "KID") =>
            Effect.sync(() => taken.map((each) => ({ at: each.at, text: readable(each.body) })).filter((each) => each.text.includes(`${who}-${which}`) && !each.text.includes("You name conversations") && (who === "PARENT" || !each.text.includes("PARENT-"))))
          const last = (which: Case, who: "PARENT" | "KID") => Effect.map(bodies(which, who), (all) => Option.getOrElse(Option.fromUndefinedOr(all.at(-1)), () => ({ at: 0, text: "" })))
          const prompt = (sessionID: string, text: string) => Effect.promise(() => client.session.prompt({ sessionID, text }))
          const run = (which: Case) =>
            Effect.gen(function* () {
              const parent = yield* Effect.promise(() => client.session.create({ location: { directory: work }, title: "Child cell" }))
              yield* prompt(parent.id, `PARENT-${which}`)
              yield* until(bodies(which, "KID"), (all) => all.length >= 2, `${which}: the child's cell never ran on`, 60_000)
              // Its interim word is said and its turn over: the parent has the notice that it waits, and no report.
              const child = yield* waitingChild(parent.id)
              yield* prompt(parent.id, "Any news?")
              yield* until(last(which, "PARENT"), (each) => each.text.includes("Any news?"), `${which}: the parent took no prompt`, 10_000)
              const waiting = (yield* last(which, "PARENT")).text
              expect(waiting).toContain("is still waiting on its own background work")
              expect(reports(waiting)).toEqual([])
              if (which === "talk") {
                yield* prompt(child, "HELLO KID")
                // The request that carries the message comes before the one that tells the cell's end: it reached a child still waiting.
                const told = yield* until(bodies(which, "KID"), (all) => all.some((each) => each.text.includes("HELLO KID")), "the waiting child took no message", 10_000)
                expect(told.find((each) => each.text.includes("HELLO KID"))?.text).not.toContain("the cell went on")
              }
              if (which === "quiet") yield* Deferred.succeed(gate, void 0)
              if (which === "lost") expect(yield* opencode("service", "restart")).toMatchObject({ code: 0 })
              yield* until(last(which, "PARENT"), (each) => reports(each.text).length > 0, `${which}: the child's report never came`, 60_000)
              // Nothing more is owed the child, and no turn of either runs: no second report comes.
              yield* over(child)
              yield* over(parent.id)
              const { text } = yield* last(which, "PARENT")
              // One report: what the child said while it waited, which the host withheld, then the last word; a quiet end adds none. A restart
              // resumes the child, which says its interim word again.
              const words = Match.value(which).pipe(Match.when("report", () => [INTERIM, REPORT]), Match.when("lost", () => [INTERIM, INTERIM, REPORT]), Match.when("talk", () => [INTERIM, HELLO, REPORT]), Match.when("quiet", () => [INTERIM]), Match.exhaustive)
              expect(reports(text)).toEqual([words.join("\n\n")])
            })
          yield* Effect.forEach(cases, run, { concurrency: cases.length, discard: true })
        }),
      hangGuard("fork-session"),
    )
  for (const engine of ["bun", "psychoscript"] as const) {
    law(engine, "its parent hears that it waits, then has its one report, from the turn its cell's end starts; a message still reaches it meanwhile; a cell that ends with nothing to say hands back what it last said", ["report", "talk", "quiet"])
    law(engine, "a server restart while it waits hands its parent no interim word: the one report comes from the turn that tells the cell is lost", ["lost"])
  }
})
