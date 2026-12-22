// accept: deep (19.3 s alone on a quiet host: 1-minute load 32–33 on 12 cores, none quieter to be had; it boots real OpenCode with the kernel, orchestrate and acp-agent plugins and drives scripted turns and two background results)
// agy as a subagent kind in real OpenCode (scenarios/agy-subagent.ts), with the
// fake agy (scenarios/fake-agy.ts): the parent's cell calls
// `tools.subagent({ agent: "agy" })`; the host's child session runs its turn on
// the acp-agent plugin, whose agy calls its cell in that child session; the
// reply is the fake's text; the parent's kernel holds none of the child's
// bindings, and a follow-up on the child reads them back; a stop of a child,
// idle or not, leaves no agy or bridge process. It needs
// OPENCODE_DEV, a fork that offers the external agent seam (ctx.agent.external).
import { describe, expect } from "bun:test"
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import { platformTest } from "../sim-tui/effect-test.ts"
import { hangGuard } from "./hang-guard.ts"
import { readFakeAgyLog } from "../scenarios/fake-agy-log.ts"
import { owned } from "./owned.ts"

const fork = Option.fromUndefinedOr(import.meta.env.OPENCODE_DEV)

/** An assistant message's model and usage, as the server keeps them. */
const Step = Schema.Struct({
  model: Schema.Struct({ providerID: Schema.String, id: Schema.String, variant: Schema.optionalKey(Schema.String) }),
  tokens: Schema.Struct({ input: Schema.Number, output: Schema.Number, reasoning: Schema.Number, cache: Schema.Struct({ read: Schema.Number, write: Schema.Number }) }),
  cost: Schema.Number,
})

/** The child's first assistant message's model and usage. */
const isAssistant = Schema.is(Schema.Struct({ type: Schema.Literal("assistant") }))
const stepOf = (json: string) => Schema.decodeUnknownSync(Step)(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Unknown)))(json).find(isAssistant))

const Part = Schema.Struct({
  type: Schema.String,
  text: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  state: Schema.optionalKey(Schema.Struct({
    status: Schema.String,
    input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    content: Schema.optionalKey(Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }))),
  })),
})
const Transcript = Schema.fromJsonString(Schema.Array(Schema.Struct({ type: Schema.String, content: Schema.optionalKey(Schema.Unknown) })))
const decodeParts = Schema.decodeUnknownSync(Schema.Array(Part))

/** The child's first assistant message's parts. */
const partsOf = (json: string) => {
  const messages = Schema.decodeUnknownSync(Transcript)(json).filter((message) => message.type === "assistant")
  return decodeParts(messages[0]?.content ?? [])
}

/** The code the scenario's child runs: its cell keeps a binding and writes the file (scenarios/agy-subagent.ts CODE). */
const CHILD_CODE = 'await new Promise((done) => setTimeout(done, 1500)); const agyCell = "kept in the child"; await tools.write({ path: "agy-subagent.txt", content: "written by agy\\n" })'

describe.skipIf(Option.isNone(fork))("agy as a subagent (OPENCODE_DEV, a fork with the seam)", () => {
  platformTest(
    "subagent agent agy runs in a child session: its reply is agy's text, and its cell ran in the child",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* path.fromFileUrl(new URL("..", import.meta.url))
      const out = yield* fs.makeTempDirectoryScoped({ prefix: "agy-subagent-scenario-" })
      // What the fork's external agent turn takes: agy's tool calls (ExternalAgentTurn.tool, its transcript seam), and a
      // step's model and full usage (ExternalAgentTurn.usage, its round 2).
      const agent = yield* Option.match(fork, { onNone: () => Effect.succeed(""), onSome: (dir) => fs.readFileString(path.join(dir, "packages/plugin/src/effect/agent.ts")).pipe(Effect.orElseSucceed(() => "")) })
      const transcriptSeam = agent.includes("readonly tool?:")
      const stepSeam = agent.includes("readonly usage?:")
      const child = owned(["bunx", "opencode-drive", "run", "scenarios/agy-subagent.ts"], {
        cwd: root,
        env: { ...import.meta.env, SCENARIO_OUT: out, ACP_ROOT: root },
        stdout: "pipe",
        stderr: "pipe",
      })
      const code = yield* Effect.promise(() => child.exited)
      const read = (name: string) => fs.readFileString(path.join(out, name)).pipe(Effect.orElseSucceed(() => `(no ${name})`))
      expect([code, yield* read("done.timeout.txt")]).toEqual([0, "(no done.timeout.txt)"])
      expect(yield* read("file.txt")).toBe("written by agy\n")
      // The dock's row of the child: its model cell is the one agy reported (gemini-4-neon-high, as "neon high"), never
      // the host's stand-in; before agy reports one the cell is blank.
      const dock = (yield* read("dock.txt")).split("\n").filter(Boolean)
      expect(dock.some((row) => /[●◆○─]{7} {2}\S+ +neon high +\d+s {2}/.test(row)), dock.join("\n")).toBe(true)
      expect(dock.filter((row) => row.includes("sim-model")), dock.join("\n")).toEqual([])
      const request = yield* read("request.json")
      // The child's reply is the fake agy's text, handed back to the parent.
      expect(request).toContain('state=\\"completed\\" description=\\"write the file\\">\\ncell said: Created file successfully: agy-subagent.txt')
      // The cell's binding is the child's, not the parent's; the child's follow-up turn reads it back.
      expect(request).toContain('"content":"parent sees undefined"')
      expect(request).toContain('description=\\"read it back\\">\\ncell said: kept in the child')
      // Stopped after its reply (idle, its agy kept), and three times start → reply → stop: no agy or bridge is left.
      expect(request).toContain("stops: done,done,done,done,done,done,done")
      expect(yield* read("left.txt")).toBe("")
      // A model agy lacks is refused with agy's list; the one named reached agy (session/set_model), and every agy
      // started kept its sign-in in a file.
      expect(request).toContain('refused: agy offers no model \\"gemini-4-carbon-high\\". It offers: gemini-fake, gemini-4-neon-high, gemini-helium-high.')
      const starts = readFakeAgyLog(yield* read("fake-agy.log"))
      expect(starts.flatMap((line) => Option.toArray(Option.fromUndefinedOr(line.setModel)))).toEqual(["gemini-4-neon-high"])
      expect([...new Set(starts.flatMap((line) => Option.toArray(Option.fromUndefinedOr(line.tokens))))]).toEqual(["file"])
      // The child's transcript: on a fork with the transcript seam, what agy did in order (its thought, its cell call
      // with the code in and the cell's answer out, then its reply); on an older fork, its reply alone.
      const parts = partsOf(yield* read("child.json"))
      const reply = "cell said: Created file successfully: agy-subagent.txt"
      if (!transcriptSeam) expect(parts.map((part) => [part.type, part.text])).toEqual([["text", reply]])
      else {
        expect(parts.map((part) => part.type)).toEqual(["reasoning", "tool", "text"])
        expect(parts[0]?.text).toBe("The cell will do it; run it.")
        const call = parts[1]
        expect([call?.name, call?.state?.status, call?.state?.input?.code]).toEqual(["kernel", "completed", CHILD_CODE])
        expect(call?.state?.content?.map((said) => said.text).join("")).toContain("Created file successfully: agy-subagent.txt")
        expect(parts[2]?.text).toBe(reply)
      }
      // The child's step runs on agy's own model (gemini-4-neon-high is gemini-4-neon, variant high) with the usage the
      // fake reported: 2000 input of which 1500 read from the cache, 100 output, 40 thought; priced as google's Neon.
      if (stepSeam) {
        const step = stepOf(yield* read("child.json"))
        expect([step.model, step.tokens]).toEqual([{ providerID: "antigravity", id: "gemini-4-neon", variant: "high" }, { input: 500, output: 100, reasoning: 40, cache: { read: 1500, write: 0 } }])
        expect(step.cost).toBeGreaterThan(0)
        // agy's usage_update (1800 tokens in context) reached the step while it ran, not only at its end.
        const live = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ tokens: Schema.Struct({ input: Schema.Number }), time: Schema.Struct({ completed: Schema.optionalKey(Schema.Unknown) }) })))(yield* read("midturn.json"))
        expect([live.tokens.input, Option.isNone(Option.fromUndefinedOr(live.time.completed))]).toEqual([1800, true])
      }
    }),
    hangGuard("acceptance"),
  )
})
