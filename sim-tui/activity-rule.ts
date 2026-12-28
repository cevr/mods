// Which rule the linked fork's activity row counts calls by, asked of the fork's own label function (activitySummary),
// the module the TUI under test draws with: one running shell call is "1 command" to a fork that counts calls as they
// start, and nothing to one that counts them only once they finish (upstream's rule). A test then holds the frame to
// that rule's exact words, so neither fork may draw the other's. A fork that answers anything else fails the probe.
//
// Once the installed fork counts finished calls only, this file goes, with the "started" words of the tests that
// import it and golden/escape-subagent/*.started.txt.
import { Data, Effect, Match } from "effect"

/** The calls the row counts: every one from its start, or only the finished ones. */
export type Counts = "started" | "finished"

class UnknownRule extends Data.TaggedError("UnknownRule")<{ readonly message: string }> {}

interface SummaryModule {
  readonly activitySummary: (items: ReadonlyArray<unknown>, instructions: number, closed: boolean) => { readonly label: string }
}

const RUNNING = {
  message: { id: "msg_probe", type: "assistant", time: { created: 0 }, content: [] },
  part: { id: "call_probe", type: "tool", name: "shell", state: { status: "running", input: { command: "true" }, metadata: {} }, time: { created: 0, ran: 0 } },
}

/** The linked fork's rule. */
export const counts: Effect.Effect<Counts> = Effect.gen(function* () {
  const fixture = import.meta.resolve("@opencode-tui/test/fixture/app.ts")
  const { activitySummary } = yield* Effect.promise((): Promise<SummaryModule> => import(new URL("../../src/routes/session/activity-summary.ts", fixture).href))
  return yield* Match.value(activitySummary([RUNNING], 0, false).label).pipe(
    Match.when("1 command", () => Effect.succeed<Counts>("started")),
    Match.when("", () => Effect.succeed<Counts>("finished")),
    Match.orElse((label) => Effect.fail(new UnknownRule({ message: `the fork labels one running shell call "${label}": neither rule this suite knows` }))),
  )
}).pipe(Effect.orDie)
