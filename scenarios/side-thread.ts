// OpenCode's own /btw (the `side_threads` flag) in real OpenCode with the
// Prime look and no plugin entry that turns a built-in off, as an install
// writes its list. The session answers one question, then starts a shell call
// the scenario holds open, so it is still working when /btw asks a side
// question. The thread opens in a pane beside it and answers, then a
// follow-up; the shell call ends and the session finishes its turn; Esc closes
// the pane; /side alone lists the session's threads, and picking the thread
// opens it again with what it said.
// Run: OPENCODE_DEV=<opencode checkout> bunx opencode-drive run scenarios/side-thread.ts
//
// It writes, under SCENARIO_OUT: each model request as one JSON line of
// `requests.jsonl` ({ route, request }); the frames `side-commands.txt`,
// `side-pane.txt`, `side-followup.txt`, `side-closed.txt`, `side-list.txt` and
// `side-reopened.txt` with a screenshot of each.
import { BunServices } from "@effect/platform-bun"
import { Config, Console, Effect, FileSystem, Match, Option, Path, Schema, Stream } from "effect"
import { Llm, OpenCodeDriver } from "./test-driver.ts"

export const FIRST = "Explain the fixture."
export const FIRST_ANSWER = "It is a scratch project for the side thread scenario."
export const CHECK = "Run the slow check."
export const CHECK_DONE = "The check passed."
export const SIDE = "Why is the check slow?"
export const SIDE_ANSWER = "It sleeps on purpose, to hold the session busy."
export const FOLLOW = "Which command?"
export const FOLLOW_ANSWER = "The sleep in the shell call."
/** What OpenCode's command says of itself in the slash list. */
export const OFFER = "Ask about the session in a side thread"
/** The placeholder of a side thread's composer. */
export const ASK = "Ask a follow-up"

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** The newest of the scenario's prompts and calls a request carries names it. */
const MARKERS = [
  { marker: FIRST, route: "first" },
  { marker: CHECK, route: "check" },
  { marker: SIDE, route: "side" },
  { marker: FOLLOW, route: "follow" },
  { marker: "call_check", route: "check-done" },
] as const
const routeOf = (body: string) => {
  if (body.includes("You name conversations")) return "title"
  const newest = MARKERS.toSorted((left, right) => body.lastIndexOf(right.marker) - body.lastIndexOf(left.marker))[0]
  return Option.match(Option.fromUndefinedOr(newest), { onNone: () => "unknown", onSome: (found) => found.route })
}

const replyTo = (route: string) =>
  Match.value(route).pipe(
    Match.when("check", () =>
      Stream.make(Llm.toolCall({ index: 0, id: "call_check", name: "shell", input: { command: "sleep 600 && echo checked" } }), Llm.finish("tool-calls"))),
    Match.when("title", () => Stream.make(Llm.text("side fixture"), Llm.finish())),
    Match.when("first", () => Stream.make(Llm.text(FIRST_ANSWER), Llm.finish())),
    Match.when("check-done", () => Stream.make(Llm.text(CHECK_DONE), Llm.finish())),
    Match.when("side", () => Stream.make(Llm.text(SIDE_ANSWER), Llm.finish())),
    Match.when("follow", () => Stream.make(Llm.text(FOLLOW_ANSWER), Llm.finish())),
    Match.orElse(() => Stream.make(Llm.text(`unrouted: ${route}`), Llm.finish())),
  )

type Frame = { readonly lines: ReadonlyArray<{ readonly spans: ReadonlyArray<{ readonly text: string }> }> }
const text = (frame: Frame) => frame.lines.map((line) => line.spans.map((span) => span.text).join("").trimEnd()).join("\n")

export default Effect.gen(function* () {
  const out = yield* Config.String("SCENARIO_OUT").pipe(Config.withDefault("out"))
  const dev = yield* Config.String("OPENCODE_DEV").pipe(Config.withDefault(""))
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  // opencode-drive runs a copy of this file; the plugin and the theme are the checkout's it runs in.
  const prime = path.resolve("cmd/prime")
  const theme = yield* fs.readFileString(path.resolve("themes/prime.json"))
  return yield* OpenCodeDriver.use(
    {
      opencode: { dev },
      tools: ["shell"],
      config: { autoupdate: false, username: "Demo" },
      tuiConfig: {
        animations: false,
        tabs: { mode: "off" },
        theme: { name: "prime", mode: "dark" },
        plugins: [prime],
        // Each call its own row, as these frames read them; the default (low) folds a turn's calls into one.
        session: { verbosity: "medium" },
      },
      tui: { viewport: { cols: 144, rows: 44 } },
      project: { git: true, files: { ".opencode/themes/prime.json": theme } },
    },
    ({ ui, llm, tools }) =>
      Effect.gen(function* () {
        yield* llm.serve((request) => {
          const route = routeOf(encode(request))
          return Stream.concat(
            Stream.drain(Stream.fromEffect(Effect.orDie(fs.writeFileString(`${out}/requests.jsonl`, `${encode({ route, request })}\n`, { flag: "a" })))),
            replyTo(route),
          )
        })
        const shells = yield* tools.control("shell")

        /** Waits for a frame `ready` holds of; a wait that runs out fails with the frame it ended on. */
        const until = (ready: (frame: string) => boolean) => ui.waitFor(() => Effect.map(ui.capture(), (frame) => ready(text(frame))))
        /** The same, then keeps the frame and a screenshot under `name`. */
        const keep = Effect.fn("SideThread.keep")(function* (name: string, ready: (frame: string) => boolean) {
          yield* until(ready)
          yield* fs.writeFileString(`${out}/${name}.txt`, text(yield* ui.capture()))
          yield* Console.log("screenshot:", yield* ui.screenshot(name))
        })

        yield* ui.submit(FIRST)
        yield* until((frame) => frame.includes(FIRST_ANSWER))

        // The session starts its shell call and waits on it.
        yield* ui.submit(CHECK)
        const check = yield* shells.take("call_check")

        // The slash list offers /btw; then a side question while the session works.
        yield* ui.type("/btw")
        yield* keep("side-commands", (frame) => frame.includes(OFFER))
        yield* ui.type(` ${SIDE}`)
        yield* ui.press("return")
        yield* keep("side-pane", (frame) => frame.includes(SIDE_ANSWER) && frame.includes(ASK))

        // A follow-up from the thread's own composer.
        yield* ui.type(FOLLOW)
        yield* ui.press("return")
        yield* keep("side-followup", (frame) => frame.includes(FOLLOW_ANSWER) && frame.includes(ASK))

        // The session finishes its own turn beside the thread.
        yield* check.succeed({ output: "checked\n", exit: 0 })
        yield* until((frame) => frame.includes(CHECK_DONE))

        yield* ui.press("escape")
        yield* keep("side-closed", (frame) => !frame.includes(ASK) && !frame.includes(SIDE_ANSWER))

        // /side alone lists the session's threads. Enter on the bare name picks it from the slash list, which leaves
        // `/side ` for its arguments; the second Enter runs it with none.
        yield* ui.type("/side")
        yield* until((frame) => frame.includes(OFFER))
        yield* ui.press("return")
        yield* until((frame) => !frame.includes(OFFER))
        yield* ui.press("return")
        yield* keep("side-list", (frame) => frame.includes("New question…") && frame.includes(SIDE))
        yield* ui.press("down")
        yield* ui.press("return")
        yield* keep("side-reopened", (frame) => frame.includes(FOLLOW_ANSWER) && frame.includes(ASK))
      }),
  )
}).pipe(Effect.provide(BunServices.layer))
