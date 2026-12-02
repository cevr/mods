// agy's turn in its child's transcript, as the TUI draws it: the scripted parent starts an agy subagent whose fake agy
// thinks, runs its cell (an ACP tool call) and replies; once the parent has the reply, the run opens the child from
// the dock and keeps the frame, tool rows drawn (verbosity medium). The kept scenario (scenarios/kept/agy-transcript.ts)
// reads it for the cell's code line, its thinking, the kernel view's row of the cell's write, and the reply. It writes, under SCENARIO_OUT, `child-view.txt` (the child's frame) and `<step>.timeout.txt` when a
// step does not come.
import { BunServices } from "@effect/platform-bun"
import { Effect, FileSystem, Option, Path, Schedule, Schema, Stream } from "effect"
import { Llm, OpenCodeDriver } from "./test-driver.ts"

const env = (name: string) => Option.fromUndefinedOr(import.meta.env[name])
const root = Option.getOrElse(Option.orElse(env("ACP_ROOT"), () => env("PWD")), () => ".")
const out = Option.getOrElse(env("SCENARIO_OUT"), () => "out")
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

interface Frame {
  readonly lines: ReadonlyArray<{ readonly spans: ReadonlyArray<{ readonly text: string }> }>
}
const text = (frame: Frame) => frame.lines.map((line) => line.spans.map((span) => span.text).join("").trimEnd()).join("\n")

const ASK = "Have agy write the transcript file."
/** The child's cell, which the fake agy runs as its one tool call. */
export const TRANSCRIPT_CODE = `await new Promise((done) => setTimeout(done, 8000)); await tools.write({ path: "agy-transcript.txt", content: "seen\\n" })`
const DONE = "The agy subagent answered."
const LETTER = /<background-result kind=\\"subagent\\" sessionID=/

const say = (words: string): Stream.Stream<Llm.Output> => Stream.make(Llm.text(words), Llm.finish())
const cell = (id: string, code: string): Stream.Stream<Llm.Output> => Stream.make(Llm.toolCall({ index: 0, id, name: "kernel", input: { code } }), Llm.finish("tool-calls"))

const answer = (s: string): Stream.Stream<Llm.Output> => {
  if (s.includes("You name conversations")) return say("agy transcript")
  if (!s.includes("call_agy")) return cell("call_agy", `await tools.subagent(${encode({ agent: "agy", description: "transcript child", prompt: TRANSCRIPT_CODE })})`)
  if (!LETTER.test(s)) return say("The agy subagent is running.")
  return say(DONE)
}

export default OpenCodeDriver.use(
  {
    opencode: Option.getOrUndefined(Option.map(env("OPENCODE_DEV"), (dev) => ({ dev }))),
    config: {
      autoupdate: false,
      username: "Demo",
      plugins: [`${root}/cmd/kernel`, `${root}/cmd/orchestrate`, { package: `${root}/cmd/acp-agent`, options: { dir: `${out}/acp`, logins: `${out}/logins`, agy: ["bun", `${root}/scenarios/fake-agy.ts`] } }],
    },
    tuiConfig: { animations: false, session: { verbosity: "medium" }, tabs: { mode: "off" }, plugins: [`${root}/cmd/prime`] },
    tui: { viewport: { cols: 140, rows: 50 } },
    llm: { settlementTimeout: 180_000 },
    project: { git: true, files: { "README.md": "agy transcript scenario\n" } },
  },
  ({ ui, llm }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const signedIn = path.join(`${out}/logins`, "main", ".gemini", "antigravity-cli")
      yield* fs.makeDirectory(signedIn, { recursive: true, mode: 0o700 })
      yield* fs.writeFileString(path.join(signedIn, "fake-agy-signed-in"), "")
      yield* llm.serve((req) => answer(encode(req)))
      // Waits until the frame is `ready`, keeping the last frame as `<name>.timeout.txt` when it never is.
      const until = (name: string, ready: (frame: string) => boolean) =>
        ui.capture().pipe(
          Effect.flatMap((frame) => (ready(text(frame)) ? Effect.succeed(text(frame)) : Effect.fail("pending"))),
          Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 900 }),
          Effect.tapError(() => Effect.flatMap(ui.capture(), (frame) => fs.writeFileString(`${out}/${name}.timeout.txt`, text(frame)))),
        )
      yield* ui.submit(ASK)
      // The child's cell waits 8 s, its unit in the dock meanwhile: Down takes the dock's keys, Enter opens the child.
      yield* until("running", (frame) => frame.split("\n").some((line) => line.includes("transcript child") && line.includes("──")))
      yield* ui.press("down")
      yield* until("rows", (frame) => frame.includes("Down rows"))
      yield* ui.press("down")
      yield* until("row", (frame) => frame.includes("Enter open"))
      yield* ui.enter()
      const child = yield* until("child", (frame) => frame.includes("back to parent") && frame.includes("cell said"))
      yield* Effect.sleep("1 second")
      yield* fs.writeFileString(`${out}/child-view.txt`, Option.getOrElse(Option.liftPredicate(text(yield* ui.capture()), (now) => now.includes("cell said")), () => child))
    }).pipe(Effect.provide(BunServices.layer)),
)
