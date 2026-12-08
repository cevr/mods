// agy's models as the models tool lists them, in real OpenCode with the seam (ctx.agent.external): the acp-agent
// plugin contributes the provider "antigravity" from the fake agy's own list (scenarios/fake-agy.ts, FAKE_AGY_MODELS
// here), so a search for a family ("carbon") finds it as provider/model, its efforts as the model's variants, and the
// result names the agent a start needs. A start with a variant runs the agy id agy lists; a family with no variant runs
// the highest effort; a variant agy does not offer is refused with the efforts it does; an antigravity model on an
// agent that is not agy is refused with the way to run it; the old bare id keeps working.
// Run: OPENCODE_DEV=<fork with the seam> SCENARIO_OUT=out bunx opencode-drive run scenarios/agy-models.ts
//
// It writes, under SCENARIO_OUT: models.json (the models tool's answer and its description, from the parent's cell),
// request.json (the parent's model request that carried the cell's answer), fake-agy.log (each agy start and the model
// it was set to), final.txt, and done.timeout.txt when the run does not finish.
import { BunServices } from "@effect/platform-bun"
import { Deferred, Effect, FileSystem, Option, Path, Ref, Schema, Stream } from "effect"
import { Llm, OpenCodeDriver } from "./test-driver.ts"

const env = (name: string) => Option.fromUndefinedOr(import.meta.env[name])
/** The repository: ACP_ROOT when the runner names it, else the folder the run started in (run from the repository). */
const root = Option.getOrElse(Option.orElse(env("ACP_ROOT"), () => env("PWD")), () => ".")
const out = Option.getOrElse(env("SCENARIO_OUT"), () => "out")
const acpDir = `${out}/acp`
const loginsDir = `${out}/logins`
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
/** A run with no sign-in: agy lists nothing, and the models tool says why in one line. */
const SIGNED_OUT = Option.isSome(env("ACP_SIGNED_OUT"))
// The one login, "main", is made before the run starts, by the runner: the plugin reads agy's list when it loads, at
// server start. Signed in, the fake agy's marker (antigravity-cli/fake-agy-signed-in) is in the login's .gemini dir;
// signed out the login exists and agy needs a sign-in. tests/agy-models.test.ts makes it before it spawns the run.

interface Frame {
  readonly lines: ReadonlyArray<{ readonly spans: ReadonlyArray<{ readonly text: string }> }>
}
const text = (frame: Frame) => frame.lines.map((line) => line.spans.map((span) => span.text).join("").trimEnd()).join("\n")

const ASK = "Show me agy's models and start workers on them."
const DONE = "Models and starts done."
/** What the fake agy offers here: two efforts for carbon, one for neon, and a model with no effort at all. */
const OFFERED = "gemini-4-carbon-high,gemini-4-carbon-medium,gemini-4-neon-low,gemini-fake"
/** The cell's answer's marker: what proves the parent's cell ran. */
const ANSWERED = "MODELS-OK "
/** What a subagent's report arrives as: one per start, in a later request's messages. The harness words that name the
 * tag in the system prompt leave no closing tag, so the closing one counts reports alone. */
const REPORT = "</background-result>"

/** The parent's one cell: the models tool's answers and its description, a bad effort, a wrong agent, then the starts. */
const CODE = `
const docs = (await tools.docs("opencode_models")).description
const said = {
  carbon: await tools.opencode_models({ query: "carbon" }),
  agy: await tools.opencode_models({ query: "agy" }),
  provider: await tools.opencode_models({ provider: "antigravity" }),
}
const refused = await tools.subagent({ agent: "agy", model: "antigravity/gemini-4-carbon#ultra", description: "bad effort", prompt: "1" }).then(() => "taken", (error) => "refused: " + error.message)
const wrongAgent = await tools.subagent({ agent: "general", model: "antigravity/gemini-4-carbon#medium", description: "wrong agent", prompt: "1" }).then(() => "taken", (error) => "refused: " + error.message)
const wanted = [["carbon medium", "antigravity/gemini-4-carbon#medium"], ["neon default", "antigravity/gemini-4-neon"], ["old bare", "gemini-4-carbon-high"]]
for (const [description, model] of wanted) await tools.subagent({ agent: "agy", model, description, prompt: "1" })
"MODELS" + "-OK " + JSON.stringify({ docs, said, refused, wrongAgent })
`

/** The signed-out run's one cell: the models tool's answer, and the line its description carries instead of a list. */
const SIGNED_OUT_CODE = `
const docs = (await tools.docs("opencode_models")).description
const said = { carbon: await tools.opencode_models({ query: "carbon" }) }
"MODELS" + "-OK " + JSON.stringify({ docs, said })
`

/** The cell this run gives the parent: the signed-out one writes the tool's answer alone. */
const CHOSEN = Option.getOrElse(Option.liftPredicate(SIGNED_OUT_CODE, () => SIGNED_OUT), () => CODE)

const say = (words: string): Stream.Stream<Llm.Output> => Stream.make(Llm.text(words), Llm.finish())
const cell = (id: string, code: string): Stream.Stream<Llm.Output> => Stream.make(Llm.toolCall({ index: 0, id, name: "kernel", input: { code } }), Llm.finish("tool-calls"))

/** The parent's next answer to a request whose JSON is `s`: the cell once; the run then ends when it has written. */
const answer = (s: string): Stream.Stream<Llm.Output> => {
  if (s.includes("You name conversations")) return say("agy models")
  if (!s.includes("call_models")) return cell("call_models", CHOSEN)
  return say(DONE)
}

/** A request as the host kept it: its messages, and the tool result the parent's cell answered. */
const Request = Schema.Struct({
  body: Schema.Struct({
    messages: Schema.Array(
      Schema.Struct({
        role: Schema.String,
        content: Schema.optionalKey(Schema.NullOr(Schema.String)),
        tool_call_id: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
})
const decodeRequest = Schema.decodeUnknownOption(Schema.fromJsonString(Request))

/** How many of `what` a text holds. */
const countOf = (said: string, what: string) => said.split(what).length - 1

export default OpenCodeDriver.use(
  {
    opencode: Option.getOrUndefined(Option.map(env("OPENCODE_DEV"), (dev) => ({ dev }))),
    config: {
      autoupdate: false,
      username: "Demo",
      plugins: [
        `${root}/cmd/kernel`,
        `${root}/cmd/orchestrate`,
        {
          package: `${root}/cmd/acp-agent`,
          options: { dir: acpDir, logins: loginsDir, agy: ["env", `FAKE_AGY_LOG=${out}/fake-agy.log`, `FAKE_AGY_MODELS=${OFFERED}`, "bun", `${root}/scenarios/fake-agy.ts`] },
        },
      ],
    },
    tuiConfig: { animations: false, tabs: { mode: "off" }, plugins: [`${root}/cmd/prime`] },
    tui: { viewport: { cols: 120, rows: 40 } },
    llm: { settlementTimeout: 180_000 },
    project: { git: true, files: { "README.md": "agy models scenario\n" } },
  },
  ({ ui, llm, directory }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const last = yield* Ref.make("")
      // The events the run waits on, each completed by the request that carries it: the cell's answer, then one report
      // per started agy. Nothing here reads again on a timer.
      const answered = yield* Deferred.make<string>()
      const reported = yield* Deferred.make<string>()
      yield* llm.serve((req) => {
        const s = encode(req)
        const seen = Effect.gen(function* () {
          if (s.includes("You name conversations")) return
          yield* Ref.set(last, s)
          yield* Effect.when(Deferred.succeed(answered, s).pipe(Effect.asVoid), Effect.succeed(s.includes(ANSWERED)))
          yield* Effect.when(Deferred.succeed(reported, s).pipe(Effect.asVoid), Effect.succeed(countOf(s, REPORT) >= 3))
        })
        return Stream.unwrap(Effect.as(seen, answer(s)))
      })
      const log = path.join(directory, "..", "logs", "opencode", "log", "opencode-local.log")
      // A step that never comes is a failure with the frame and the last request kept, not a wait to read again: the
      // ceiling only bounds a run that has already gone wrong.
      const captured = (name: string) =>
        ui.capture().pipe(
          Effect.flatMap((frame) => fs.writeFileString(`${out}/${name}.timeout.txt`, text(frame))),
          Effect.andThen(Effect.flatMap(Ref.get(last), (said) => fs.writeFileString(`${out}/request.json`, said))),
          Effect.andThen(fs.copyFile(log, `${out}/server.log`).pipe(Effect.ignore)),
        )
      const bounded = <A>(event: Effect.Effect<A>) =>
        event.pipe(
          Effect.timeoutOption("240 seconds"),
          Effect.flatMap((held) => Option.match(held, { onNone: () => Effect.fail("pending"), onSome: Effect.succeed })),
        )
      yield* ui.submit(ASK)
      const request = yield* bounded(Deferred.await(answered)).pipe(Effect.tapError(() => captured("done")))
      yield* fs.writeFileString(`${out}/request.json`, request)
      // The cell's answer, as the host kept it: its data after MODELS-OK, else its error text.
      const kept = Option.flatMap(decodeRequest(request), (said) =>
        Option.flatMap(
          Option.fromUndefinedOr(said.body.messages.find((message) => message.role === "tool" && message.tool_call_id === "call_models")),
          (message) => Option.fromNullishOr(message.content),
        ),
      )
      const body = Option.match(kept, {
        onNone: () => "(no answer)",
        onSome: (content) => Option.getOrElse(Option.map(Option.liftPredicate(content, (said) => said.startsWith(ANSWERED)), (said) => said.slice(ANSWERED.length)), () => content),
      })
      yield* fs.writeFileString(`${out}/models.json`, body)
      // Each started agy's report: the three together prove every start ran, and by then the fake has logged the model
      // each was set to. The signed-out run starts none.
      if (!SIGNED_OUT) yield* bounded(Deferred.await(reported)).pipe(Effect.tapError(() => captured("reports")), Effect.asVoid)
      yield* fs.writeFileString(`${out}/final.txt`, text(yield* ui.capture()))
      yield* fs.copyFile(log, `${out}/server.log`).pipe(Effect.ignore)
    }).pipe(Effect.provide(BunServices.layer)),
)
