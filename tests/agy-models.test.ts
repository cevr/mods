// The models tool sees every model a subagent start accepts: agy's, as its own provider "antigravity" (family
// models, efforts as variants), read live from the fake agy (scenarios/agy-models.ts). A search by family or provider
// finds it with the exact string and the agent it needs; every start the tool offers runs that agy id; a variant agy
// does not offer is refused with the efforts it does; and with no sign-in the tool says so in one line.
import { describe, expect } from "bun:test"
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import { platformTest } from "../sim-tui/effect-test.ts"
import { hangGuard } from "./hang-guard.ts"
import { readFakeAgyLog } from "../scenarios/fake-agy-log.ts"
import { owned } from "./owned.ts"

const fork = Option.fromUndefinedOr(import.meta.env.OPENCODE_DEV)

/** A models tool answer, as the fork's tool returns it (`ModelsOutput`). */
const Answer = Schema.Struct({
  providers: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      models: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, variants: Schema.Array(Schema.String) })),
    }),
  ),
  total: Schema.Number,
})
const Payload = Schema.Struct({
  docs: Schema.String,
  said: Schema.Struct({ carbon: Answer, agy: Answer, provider: Answer }),
  refused: Schema.String,
  wrongAgent: Schema.String,
})
const SignedOutPayload = Schema.Struct({ docs: Schema.String, said: Schema.Struct({ carbon: Answer }) })
const decodePayload = Schema.decodeUnknownSync(Schema.fromJsonString(Payload))
const decodeSignedOut = Schema.decodeUnknownSync(Schema.fromJsonString(SignedOutPayload))

/** One run of the scenario: its exit code, and a file it wrote under its output folder. */
const run = (out: string, signedOut: boolean) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* path.fromFileUrl(new URL("..", import.meta.url))
    // The one login the plugin reads at server start: the fake agy's sign-in marker, or a login with none.
    const gemini = path.join(out, "logins", "main", ".gemini")
    yield* fs.makeDirectory(path.join(gemini, "antigravity-cli"), { recursive: true, mode: 0o700 })
    if (!signedOut) yield* fs.writeFileString(path.join(gemini, "antigravity-cli", "fake-agy-signed-in"), "")
    const env = { ...import.meta.env, SCENARIO_OUT: out, ACP_ROOT: root }
    if (signedOut) Object.assign(env, { ACP_SIGNED_OUT: "1" })
    const child = owned(["bunx", "opencode-drive", "run", "scenarios/agy-models.ts"], { cwd: root, env, stdout: "pipe", stderr: "pipe" })
    const code = yield* Effect.promise(() => child.exited)
    const read = (name: string) => fs.readFileString(path.join(out, name)).pipe(Effect.orElseSucceed(() => `(no ${name})`))
    return { code, read }
  })

describe.skipIf(Option.isNone(fork))("agy's models in the models tool (OPENCODE_DEV, a fork with the seam)", () => {
  platformTest(
    "a search finds agy's families with the agent and exact model; each listed start runs that agy id; a bad effort is refused",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const out = yield* fs.makeTempDirectoryScoped({ prefix: "agy-models-scenario-" })
      const { code, read } = yield* run(out, false)
      expect([code, yield* read("done.timeout.txt")]).toEqual([0, "(no done.timeout.txt)"])
      const answer = decodePayload(yield* read("models.json"))
      const answers = answer.said
      // A search for the family finds one provider entry, whose name names the agent a start needs, and the model's
      // id is the exact string to pass; its efforts are the variants, highest first.
      expect(answers.carbon.total).toBe(1)
      expect(answers.carbon.providers.map((provider) => [provider.id, provider.name])).toEqual([["antigravity", 'Antigravity — subagent agent "agy"']])
      const [carbon] = answers.carbon.providers[0]?.models ?? []
      expect([carbon?.id, carbon?.variants, carbon?.name]).toEqual(["antigravity/gemini-4-carbon", ["high", "medium"], "Gemini 4 Carbon (agy; no effort = high)"])
      // The provider's name (agy) and agy's own words find every family agy lists.
      expect(answers.provider.providers[0]?.models.map((model) => model.id)).toEqual(["antigravity/gemini-4-carbon", "antigravity/gemini-4-neon", "antigravity/gemini-fake"])
      expect(answers.agy.total).toBe(3)
      // The models tool's own description says how to start one, so a caller that lists nothing still learns the form.
      expect(answer.docs).toContain("Antigravity: agy's models are this provider's entries")
      // A variant agy does not offer is refused with the efforts it does. An antigravity model on another agent: on a
      // host that dispatches by model (its plugin API's ExternalAgent declares `provider`) agy runs it there, and the
      // tool's line says what such a turn is; on an older host it is refused, with the way to run it.
      expect(answer.refused).toBe('refused: agy offers no "gemini-4-carbon#ultra". Its efforts: high, medium.')
      const api = yield* Option.match(fork, { onNone: () => Effect.succeed(""), onSome: (dir) => fs.readFileString(`${dir}/packages/plugin/src/effect/agent.ts`).pipe(Effect.orElseSucceed(() => "")) })
      const byModel = api.includes("readonly provider?: string")
      const starts = readFakeAgyLog(yield* read("fake-agy.log"))
      const taken = starts.flatMap((line) => Option.toArray(Option.fromUndefinedOr(line.setModel)))
      if (byModel) {
        expect(answer.wrongAgent).toBe("taken")
        expect(answer.docs).toContain("agy runs that turn in its own loop: it gets the turn's text and the model, not the agent's prompt")
        // Every listed start ran its agy id (the variant, the family's default effort, the old bare id), and the start
        // on another agent ran the effort it named.
        expect(taken.toSorted()).toEqual(["gemini-4-carbon-high", "gemini-4-carbon-medium", "gemini-4-carbon-medium", "gemini-4-neon-low"])
      } else {
        expect(answer.wrongAgent).toStartWith('refused: "antigravity/gemini-4-carbon#medium" is an agy model: this host runs it only through the subagent tool on agent "agy"')
        // Every listed start ran its agy id: the variant, the family's default effort, and the old bare id.
        expect(taken).toEqual(["gemini-4-carbon-medium", "gemini-4-neon-low", "gemini-4-carbon-high"])
      }
    }),
    hangGuard("acceptance"),
  )

  platformTest(
    "with no sign-in the models tool says so in one line, and lists no agy model",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const out = yield* fs.makeTempDirectoryScoped({ prefix: "agy-models-signed-out-" })
      const { code, read } = yield* run(out, true)
      expect([code, yield* read("done.timeout.txt")]).toEqual([0, "(no done.timeout.txt)"])
      const answer = decodeSignedOut(yield* read("models.json"))
      expect(answer.said.carbon).toMatchObject({ providers: [], total: 0 })
      expect(answer.docs).toContain("Antigravity: agy is not signed in on this host, so it offers no model here.")
    }),
    hangGuard("acceptance"),
  )
})
