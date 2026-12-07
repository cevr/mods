// R0 of the fold (mods/wake/SPEC.md): the trace probe. A server plugin that, inside the host it is loaded into,
// walks the automation API a plugin sees on the pin (`ctx.experimental.automation`: create, list, delete; no run)
// and logs each step's outcome as the host laws' probe does (sim/server.ts): `sim-law: kept <step>`,
// `sim-law: broken <step>: <why>`, then `sim-law: done`. cmd/wake/automation-pin.test.ts loads it into real
// OpenCode through tests/host-laws/real.ts. It runs only in its copy for the law folder.
//
// The row is the shape the fold writes: an `at` row of a session whose Code Mode program calls a tool of the
// plugin's own and returns `done`. Nothing here asks the model anything.
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Cause, Data, Deferred, Effect, Exit, Option, Schema } from "effect"
import { BROKEN, DONE, KEPT, LAW_FOLDER } from "../../../../sim/law-names.ts"

/** The steps of the trace, in order: each is one outcome line. */
export const STEPS = [
  "automation: a plugin creates a code row for a session",
  "automation: the list shows the row active and not yet run",
  "automation: the scheduler runs the row at its time, and its program's call of a plugin tool carries the row's id",
  "automation: after the run the list shows the row done, run once",
  "automation: delete takes the row out of the list",
] as const

/** The tool the row's program calls. */
const NOTE = "automation_law_note"
/** How long the row has to run, on the host's clock. */
const RUN_LIMIT = "60 seconds"

class Broken extends Data.TaggedError("AutomationLawBroken")<{ readonly message: string }> {}

const ensure = (held: boolean, message: string) => {
  if (held) return Effect.void
  return Effect.fail(new Broken({ message }))
}

/** Why a step broke: its own words, or the host's failure. */
const why = <E>(cause: Cause.Cause<E>) => {
  const found = Cause.findErrorOption(cause)
  if (Option.isSome(found) && found.value instanceof Broken) return found.value.message
  return Cause.pretty(cause).split("\n").slice(0, 6).join(" | ")
}

/** Runs one step and logs its outcome: its value, or none when it broke. */
const step = <A, E>(name: (typeof STEPS)[number], check: Effect.Effect<A, E>) =>
  Effect.exit(check).pipe(
    Effect.flatMap((exit) => {
      if (Exit.isFailure(exit)) return Effect.as(Effect.logInfo(`${BROKEN}${name}: ${why(exit.cause)}`), Option.none<A>())
      return Effect.as(Effect.logInfo(`${KEPT}${name}`), Option.some(exit.value))
    }),
  )

/** A step that needs an earlier one's value: broken, saying so, when that one broke. */
const after = <A, B, E>(earlier: Option.Option<A>, check: (value: A) => Effect.Effect<B, E>) =>
  Option.match(earlier, { onNone: () => Effect.fail(new Broken({ message: "an earlier step broke" })), onSome: check })

const trace = Effect.fn("AutomationLaw.trace")(function* (ctx: Plugin.Context) {
  const called = yield* Deferred.make<{ readonly sessionID: string; readonly messageID: string; readonly automation: Option.Option<string> }>()
  yield* ctx.tool.transform((editor) => {
    editor.add({
      name: NOTE,
      description: "Notes that an automation's program called it, for the automation trace.",
      input: Schema.Struct({ said: Schema.String }),
      execute: (input, call) =>
        Deferred.succeed(called, { sessionID: call.sessionID, messageID: call.messageID, automation: Option.map(Option.fromUndefinedOr(call.automation), (row) => row.id) }).pipe(
          Effect.as({ content: `noted ${input.said}` }),
          Effect.mapError(() => new Tool.Error({ message: "the note was not taken" })),
        ),
    })
  })
  const { id: sessionID } = yield* ctx.session.create({ title: "automation law" })
  const mine = ctx.experimental.automation.list({ sessionID })

  const created = yield* step(
    STEPS[0],
    ctx.experimental.automation.create({
      sessionID,
      name: "automation law row",
      trigger: { type: "at", at: "in 3 seconds" },
      action: { type: "code", code: `await tools.${NOTE}({ said: "ran" }); return { done: true }`, args: { law: "r0" } },
    }),
  )
  yield* step(
    STEPS[1],
    after(created, (row) =>
      Effect.gen(function* () {
        const rows = (yield* mine).filter((each) => each.id === row.id)
        yield* ensure(rows.length === 1, `the list holds ${rows.length} rows of id ${row.id}`)
        yield* ensure(rows.every((each) => each.status === "active" && each.runCount === 0), `the row is ${rows.map((each) => `${each.status}, run ${each.runCount}`).join()}`)
      }),
    ),
  )
  yield* step(
    STEPS[2],
    after(created, (row) =>
      Effect.gen(function* () {
        const call = yield* Deferred.await(called).pipe(Effect.timeoutOption(RUN_LIMIT))
        yield* ensure(Option.isSome(call), `the row's program did not call ${NOTE} within ${RUN_LIMIT}`)
        const seen = Option.getOrThrow(call)
        yield* ensure(Option.contains(seen.automation, row.id), `the call's context.automation is ${Option.getOrElse(seen.automation, () => "absent")}, not ${row.id}`)
        yield* ensure(seen.sessionID === sessionID, `the call ran in ${seen.sessionID}, not the row's session`)
        yield* ensure(seen.messageID.includes(row.id), `the call's message id ${seen.messageID} does not name the row`)
      }),
    ),
  )
  yield* step(
    STEPS[3],
    after(created, (row) =>
      Effect.gen(function* () {
        const settled = mine.pipe(
          Effect.map((rows) => rows.filter((each) => each.id === row.id && each.status === "done" && each.runCount === 1)),
          Effect.filterOrFail((rows) => rows.length === 1, () => new Broken({ message: "the row is not done after one run" })),
          Effect.eventually,
          Effect.timeoutOption("30 seconds"),
        )
        const rows = yield* settled
        const now = (yield* mine).filter((each) => each.id === row.id)
        yield* ensure(Option.isSome(rows), `the row is ${now.map((each) => `${each.status}, run ${each.runCount}, ${each.lastOutcome ?? "no outcome"}: ${each.lastOutput ?? ""}`).join()}`)
      }),
    ),
  )
  yield* step(
    STEPS[4],
    after(created, (row) =>
      Effect.gen(function* () {
        yield* ctx.experimental.automation.delete({ automationID: row.id })
        const rows = (yield* mine).filter((each) => each.id === row.id)
        yield* ensure(rows.length === 0, "the row is still listed after delete")
      }),
    ),
  )
  yield* Effect.logInfo(DONE)
})

export default Plugin.define({
  id: "dotfiles-opencode.automation-law-probe",
  effect: (ctx) =>
    Effect.gen(function* () {
      if (!ctx.location.directory.endsWith(`/${LAW_FOLDER}`)) return
      yield* Effect.forkScoped(trace(ctx).pipe(Effect.catchCause((cause) => Effect.logInfo(`${BROKEN}automation: the trace died: ${Cause.pretty(cause).split("\n").slice(0, 6).join(" | ")}`).pipe(Effect.andThen(Effect.logInfo(DONE))))))
    }),
})
