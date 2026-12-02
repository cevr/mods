// Leaf reviews on real OpenCode: the leaf plugin loaded as a server plugin with
// the host's files and processes, a scripted model, and
// tests/leaf-review/fake-leaf.sh as Leaf (no PTY, no Rex).
//
// The session asks for a plan review (`leaf_review_plan {"path":"notes.md"}`),
// gets the acknowledgment and ends its turn ("Waiting for the verdict.") before
// anyone reviews: the tool never blocks. Then the owner's terminal runs the
// launcher for the review id (cmd/leaf/drive.ts `terminal`: `bun cmd/leaf/open.ts`
// as its own process), fake Leaf writes approve-with-notes,
// and the verdict arrives in the session as one message that wakes it ("Got the
// verdict"). Running the same command again does not open Leaf again.
// Run: OPENCODE_DEV=<opencode checkout> SCENARIO_OUT=out bunx opencode-drive run scenarios/leaf-review.ts
//
// It writes, under SCENARIO_OUT, `leaf-review-ack.txt` (the frame after the
// acknowledgment), `leaf-review-verdict.txt` (after the verdict),
// `leaf-review-result.json` (the review id, the launcher's two exits, the argv
// Leaf ran with, whether the second run opened Leaf), `leaf-review-requests.json`,
// `leaf-review-transcripts.json` and `leaf-review-timeout.txt` when a wait times out.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Config, Effect, FileSystem, Path, Schedule, Schema, Stream } from "effect"
import { Llm, OpenCodeDriver } from "./test-driver.ts"

/** The terminal's run of the launcher, as cmd/leaf/drive.ts exports it. */
interface Terminal {
  readonly terminal: (rootDir: string, id: string, env: Readonly<Record<string, string>>) => Promise<number>
}

const Json = Schema.fromJsonString(Schema.Unknown)
const encode = Schema.encodeSync(Json)

/** What the test reads back. */
export const Result = Schema.Struct({ id: Schema.String, first: Schema.Number, again: Schema.Number, argv: Schema.Array(Schema.String), openedAgain: Schema.Boolean })

type ToolInput = Parameters<typeof Llm.toolCall>[0]["input"]
const step = (id: string, name: string, input: ToolInput) => Stream.make(Llm.toolCall({ index: 0, id, name, input }), Llm.finish("tool-calls"))
const say = (text: string) => Stream.make(Llm.text(text), Llm.finish())

type Frame = { lines: ReadonlyArray<{ spans: ReadonlyArray<{ text: string }> }> }
const text = (frame: Frame) => frame.lines.map((line) => line.spans.map((span) => span.text).join("").trimEnd()).join("\n")

/** The model, on a request's JSON: one plan review per prompt, then it waits; the verdict's letter gets an answer. */
const answer = (s: string) => {
  if (s.includes("You name conversations")) return say("Leaf review run")
  if (s.includes("approved with notes")) return say("Got the verdict")
  if (s.includes("call_plan")) return say("Waiting for the verdict.")
  return step("call_plan", "leaf_review_plan", { path: "notes.md" })
}

export default Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = process.cwd()
  const out = path.resolve(yield* Config.String("SCENARIO_OUT").pipe(Config.withDefault("out")))
  const dev = yield* Config.String("OPENCODE_DEV")
  const search = yield* Config.String("PATH")
  yield* fs.makeDirectory(out, { recursive: true })
  // The spool in the state folder the launcher finds from its terminal's environment (XDG_STATE_HOME).
  const state = path.join(out, "state")
  const spool = path.join(state, "opencode", "leaf-review")
  const leaf = path.join(out, "leaf")
  const mode = path.join(out, "leaf-mode")
  const argv = path.join(out, "leaf-argv")
  // Leaf as the reviewer's keys would drive it: `version` answers 0.18; a review does what `leaf-mode` says.
  yield* fs.writeFileString(mode, "approve_with_notes")
  yield* fs.writeFileString(leaf, `#!/bin/sh\n[ "$1" = version ] || export FAKE_LEAF="$(cat '${mode}')" FAKE_LEAF_ARGV='${argv}'\nexec '${root}/tests/leaf-review/fake-leaf.sh' "$@"\n`)
  yield* fs.chmod(leaf, 0o700)
  const theme = yield* fs.readFileString(path.join(root, "themes/prime.json"))

  return yield* OpenCodeDriver.use(
    {
      opencode: { dev },
      config: {
        autoupdate: false,
        username: "Demo",
        plugins: [{ package: path.join(root, "cmd/leaf"), options: { leaf, spool, git: "/usr/bin/git", launcher: path.join(root, "cmd/leaf/open.ts"), intervalMs: 300 } }],
      },
      tuiConfig: { animations: false, tabs: { mode: "off" }, theme: { name: "prime", mode: "dark" }, plugins: [path.join(root, "cmd/prime")] },
      tui: { viewport: { cols: 150, rows: 50 } },
      project: { git: true, files: { ".opencode/themes/prime.json": theme, "notes.md": "# Plan\n\n1. Ship the small thing.\n" } },
    },
    ({ ui, llm, opencode }) =>
      Effect.gen(function* () {
        const requests: Array<string> = []
        yield* llm.serve((request) => {
          const s = encode(request)
          requests.push(s)
          return answer(s)
        })
        const until = (ready: (frame: string) => boolean) =>
          ui.capture().pipe(
            Effect.flatMap((frame) => Effect.filterOrFail(Effect.succeed(text(frame)), ready, () => "pending")),
            Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 300 }),
            Effect.tapError(() => ui.capture().pipe(Effect.flatMap((frame) => fs.writeFileString(path.join(out, "leaf-review-timeout.txt"), text(frame))))),
          )
        const dump = Effect.gen(function* () {
          yield* fs.writeFileString(path.join(out, "leaf-review-requests.json"), encode(requests))
          const page = yield* opencode.session.list()
          const transcripts = yield* Effect.forEach(page.data, (session) =>
            opencode.session.context({ sessionID: session.id }).pipe(Effect.map((messages) => ({ id: session.id, title: session.title, messages }))),
          )
          yield* fs.writeFileString(path.join(out, "leaf-review-transcripts.json"), encode(transcripts))
        })

        yield* ui.submit("leaf-start: review my plan")
        yield* until((frame) => frame.includes("Waiting for the verdict.")).pipe(Effect.tapError(() => dump))
        yield* fs.writeFileString(path.join(out, "leaf-review-ack.txt"), text(yield* ui.capture()))

        // The owner's terminal: the one review the spool holds, opened by its id.
        const [id = ""] = yield* fs.readDirectory(path.join(spool, "reviews"))
        const { terminal } = yield* Effect.promise((): Promise<Terminal> => import(path.join(root, "cmd/leaf/drive.ts")))
        const env = { HOME: out, XDG_STATE_HOME: state, PATH: search }
        const first = yield* Effect.promise(() => terminal(spool, id, env))
        yield* until((frame) => frame.includes("Got the verdict")).pipe(Effect.tapError(() => dump))
        yield* fs.writeFileString(path.join(out, "leaf-review-verdict.txt"), text(yield* ui.capture()))
        const ran = (yield* fs.readFileString(argv)).split("\n")
        yield* fs.remove(argv)
        const again = yield* Effect.promise(() => terminal(spool, id, env))
        const openedAgain = yield* fs.exists(argv)
        yield* fs.writeFileString(path.join(out, "leaf-review-result.json"), Schema.encodeSync(Schema.fromJsonString(Result))({ id, first, again, argv: ran, openedAgain }))
        yield* dump
      }),
  )
}).pipe(Effect.provide(BunServices.layer))
