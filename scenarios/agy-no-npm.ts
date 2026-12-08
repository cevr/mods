// Picking an antigravity model never makes the host install anything: every way a session can land on one (a session
// opened on it, a model switch mid-session, a generate call, a subagent start on an agent other than agy, `opencode run
// -m`, and the title the host names a session with) ends on the one line that says the model runs only through the agy
// agent, with the exact call, and nothing leaves the machine. On a host that dispatches by model (the fork's
// feat/provider-dispatch) the turns those paths start are agy's instead: the fake agy answers each ("cell said: …"). The runner (tests/agy-no-npm.test.ts) points every
// outbound request at a proxy that refuses and records it: the law is that it records none.
// Run: OPENCODE_DEV=<fork> (or AGY_NO_NPM_BIN=<built opencode>) SCENARIO_OUT=out bunx opencode-drive run scenarios/agy-no-npm.ts
//
// It writes, under SCENARIO_OUT: said.json (each path's lines that name an agy model, and `opencode run`'s exit), and
// providers.json (the package each provider the plugins touch resolves to).
import { BunServices } from "@effect/platform-bun"
import { Effect, FileSystem, Option, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { Llm, OpenCodeDriver } from "./test-driver.ts"

const env = (name: string) => Option.fromUndefinedOr(import.meta.env[name])
const root = Option.getOrElse(Option.orElse(env("ACP_ROOT"), () => env("PWD")), () => ".")
const out = Option.getOrElse(env("SCENARIO_OUT"), () => "out")
const dev = env("OPENCODE_DEV")
const bin = env("AGY_NO_NPM_BIN")
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const decodeString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String))
const ProviderID = Schema.String.pipe(Schema.brand("Provider.ID"))
const ModelID = Schema.String.pipe(Schema.brand("Model.ID"))
const VariantID = Schema.String.pipe(Schema.brand("Model.VariantID"))
const OFFERED = "gemini-4-carbon-high,gemini-4-carbon-medium,gemini-4-neon-low"
/** The providers whose package the run reports: ours, and the ones the pool enables. */
const REPORTED = ["antigravity", "anthropic", "openai", "opencode-go"]
/** The one turn that starts a subagent on an agent other than agy with an agy model. */
const WRONG_AGENT = "Start a worker on general with agy's carbon."

const say = (words: string): Stream.Stream<Llm.Output> => Stream.make(Llm.text(words), Llm.finish())
const wrongAgent = Stream.make(
  Llm.toolCall({ index: 0, id: "call_wrong", name: "subagent", input: { agent: "general", model: "antigravity/gemini-4-carbon#medium", description: "wrong agent", prompt: "1" } }),
  Llm.finish("tool-calls"),
)
const answer = (s: string): Stream.Stream<Llm.Output> => {
  if (s.includes("You name conversations")) return say("agy no npm")
  if (s.includes(WRONG_AGENT) && !s.includes("call_wrong")) return wrongAgent
  return say("ok")
}

/** Every string in a JSON text that names an agy model the way the refusal does, or an install. */
const linesOf = (json: string): ReadonlyArray<string> =>
  [...json.matchAll(/"(?:[^"\\]|\\.)*"/g)]
    .flatMap((match) => Option.toArray(decodeString(match[0])))
    .filter((line) => line.includes("is an agy model") || line.includes("install") || line.startsWith("cell said:"))

const ref = (provider: string, model: string, variant: Option.Option<string>) => ({
  providerID: ProviderID.make(provider),
  id: ModelID.make(model),
  ...Option.match(variant, { onNone: () => ({}), onSome: (one) => ({ variant: VariantID.make(one) }) }),
})

/** The `opencode` command this run drives, for `opencode run`: the built binary, or the fork's CLI from source. */
const command = Option.getOrElse(
  Option.orElse(Option.map(bin, (one) => [one]), () =>
    Option.map(dev, (fork) => ["bun", "--conditions=browser", `--preload=${fork}/packages/tui/node_modules/@opentui/solid/scripts/preload.js`, `${fork}/packages/cli/src/index.ts`]),
  ),
  () => ["opencode2"],
)

export default OpenCodeDriver.use(
  {
    opencode: Option.getOrUndefined(Option.orElse(Option.map(bin, (one) => ({ command: [one] })), () => Option.map(dev, (fork) => ({ dev: fork })))),
    config: {
      autoupdate: false,
      username: "Demo",
      plugins: [
        {
          package: `${root}/cmd/acp-agent`,
          options: { dir: `${out}/acp`, logins: `${out}/logins`, agy: ["env", `FAKE_AGY_LOG=${out}/fake-agy.log`, `FAKE_AGY_MODELS=${OFFERED}`, "bun", `${root}/scenarios/fake-agy.ts`] },
        },
      ],
    },
    tui: { viewport: { cols: 120, rows: 40 } },
    llm: { settlementTimeout: 120_000 },
    project: { git: true, files: { "README.md": "agy no npm scenario\n" } },
  },
  ({ llm, opencode, environment }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      yield* llm.serve((req) => answer(encode(req)))
      // Each turn is proved by the session going idle; the ceiling only bounds a run that has already gone wrong.
      const said = (sessionID: Parameters<typeof opencode.session.export>[0]["sessionID"]) =>
        opencode.session.wait({ sessionID }).pipe(
          Effect.timeout("60 seconds"),
          Effect.andThen(opencode.session.export({ sessionID })),
          Effect.map((exported) => linesOf(encode(exported.messages))),
        )
      const run = Effect.fn("agyNoNpm.path")(function* (model: Option.Option<ReturnType<typeof ref>>, text: string) {
        const session = yield* opencode.session.create(Option.match(model, { onNone: () => ({}), onSome: (one) => ({ model: one }) }))
        yield* opencode.session.prompt({ sessionID: session.id, text })
        return yield* said(session.id)
      })
      const carbon = ref("antigravity", "gemini-4-carbon", Option.none())
      // A session opened on the family, and one on a variant.
      const opened = yield* run(Option.some(carbon), "hello")
      const variant = yield* run(Option.some(ref("antigravity", "gemini-4-carbon", Option.some("medium"))), "hello")
      const high = yield* run(Option.some(ref("antigravity", "gemini-4-carbon", Option.some("high"))), "hello")
      // A session on the default model that switches to an agy model mid-session.
      const switching = yield* opencode.session.create({})
      yield* opencode.session.prompt({ sessionID: switching.id, text: "first" })
      yield* opencode.session.wait({ sessionID: switching.id }).pipe(Effect.timeout("60 seconds"))
      yield* opencode.session.switchModel({ sessionID: switching.id, model: ref("antigravity", "gemini-4-neon", Option.some("low")) })
      yield* opencode.session.prompt({ sessionID: switching.id, text: "second" })
      const switched = yield* said(switching.id)
      // A one-off generation on an agy model, where the host serves one (the candidate fork does not: 404).
      const generated = yield* opencode.generate.text({ prompt: "hello", model: carbon }).pipe(
        Effect.timeout("60 seconds"),
        Effect.match({
          onSuccess: (value) => [`generated: ${value.text}`],
          onFailure: (error) => Option.match(Option.liftPredicate(encode(error), (text) => text.includes('"status":404')), { onSome: () => ["not served (404)"], onNone: () => linesOf(encode(error)) }),
        }),
      )
      // A subagent start on an agent other than agy, with an agy model.
      const wrong = yield* run(Option.none(), WRONG_AGENT)
      // `opencode run -m` at this instance: its exit and the lines it printed.
      const [cliHead = "opencode2", ...cliRest] = command
      const cli = yield* Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawner.spawn(ChildProcess.make(cliHead, [...cliRest, "run", "-m", "antigravity/gemini-4-carbon", "hello"], { env: { ...environment }, extendEnv: true, stdin: "ignore", forceKillAfter: "5 seconds" }))
          const [stdout, stderr, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: 3 })
          return { code: Number(code), lines: `${stdout}\n${stderr}`.split("\n").filter((line) => line.includes("agy model") || line.includes("install") || line.includes("antigravity") || line.includes("cell said:")) }
        }),
      ).pipe(Effect.timeout("60 seconds"))
      // What each session is named: the host names a session from its first prompt, with a model of its provider.
      const titles = yield* opencode.session.list().pipe(Effect.map((page) => page.data.map((session) => Option.getOrElse(Option.fromNullishOr(session.title), () => "(untitled)"))), Effect.orElseSucceed(() => []))
      yield* fs.writeFileString(`${out}/said.json`, encode({ opened, variant, high, switched, generated, wrongAgent: wrong, cli, titles }))
      const packages = Object.fromEntries(
        yield* Effect.forEach(REPORTED, (id) =>
          opencode.provider.get({ providerID: ProviderID.make(id) }).pipe(
            Effect.match({ onSuccess: (provider) => [id, Option.getOrElse(Option.fromUndefinedOr(provider.data.package), () => "(none)")], onFailure: (error) => [id, `(refused: ${encode(error).slice(0, 300)})`] }),
          ),
        ),
      )
      yield* fs.writeFileString(`${out}/providers.json`, encode(packages))
    }).pipe(Effect.provide(BunServices.layer)),
)
