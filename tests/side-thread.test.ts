// Public UI seam: real OpenCode with the Prime look and its own /btw and /side
// (scenarios/side-thread.ts). While the session waits on a shell call, /btw
// opens a side thread that answers in a pane beside it, then a follow-up; the
// session finishes its own turn untouched; Esc closes the pane, and /side
// alone lists the thread and opens it again with what it said. The model
// requests show the thread starting from the session's own messages.
import { BunServices } from "@effect/platform-bun"
import { describe } from "bun:test"
import { Effect, FileSystem, Option, Path, Schema } from "effect"
import { expect, it } from "effect-bun-test"
import { ASK, CHECK_DONE, FOLLOW, FOLLOW_ANSWER, OFFER, SIDE, SIDE_ANSWER } from "../scenarios/side-thread.ts"
import { hangGuard } from "./hang-guard.ts"
import { owned } from "./owned.ts"
import { forkRuns, keptScratch, parentEnv } from "./scratch.ts"

const Message = Schema.Struct({ role: Schema.String, content: Schema.optionalKey(Schema.Unknown) })
const Recorded = Schema.fromJsonString(
  Schema.Struct({
    route: Schema.String,
    request: Schema.Struct({ body: Schema.Struct({ messages: Schema.mutable(Schema.Array(Message)), prompt_cache_key: Schema.optionalKey(Schema.String) }) }),
  }),
)
const Parts = Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) }))

/** What a message says: its text, or its text parts joined. */
const textOf = (message: typeof Message.Type) =>
  Schema.decodeUnknownOption(Schema.String)(message.content).pipe(
    Option.orElse(() =>
      Option.map(Schema.decodeUnknownOption(Parts)(message.content), (parts) => parts.flatMap((part) => Option.toArray(Option.fromUndefinedOr(part.text))).join(""))),
    Option.getOrElse(() => ""),
  )

/** One run of the scenario in the repository's root, by its output folder; a run that did not end well fails with its output. */
const drive = Effect.fn("SideThreadTest.drive")(function* (out: string) {
  const path = yield* Path.Path
  const child = owned(["bunx", "opencode-drive", "run", "scenarios/side-thread.ts"], {
    cwd: yield* path.fromFileUrl(new URL("..", import.meta.url)),
    env: { ...parentEnv, SCENARIO_OUT: out, OPENCODE_DRIVE_MEDIA_DIR: path.join(out, "media") },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, stdout, stderr] = yield* Effect.all(
    [Effect.promise(() => child.exited), Effect.promise(() => new Response(child.stdout).text()), Effect.promise(() => new Response(child.stderr).text())],
    { concurrency: "unbounded" },
  )
  expect({ code }, `${stdout}${stderr}`.slice(-5000)).toEqual({ code: 0 })
})

describe.skipIf(!forkRuns)("OpenCode's side threads (OPENCODE_DEV)", () => {
  const kept = keptScratch(forkRuns, "side-thread-")
  it.live(
    "/btw answers in a pane while the session works, follows up, and /side alone lists the thread and reopens it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const out = kept.dir("side-thread-pane-")
        yield* drive(out)
        const frame = (name: string) => fs.readFileString(`${out}/${name}.txt`)

        // One /btw in the slash list, and it is OpenCode's own.
        const offered = (yield* frame("side-commands")).split("\n").filter((line) => /\/btw\s+\S/.test(line))
        expect(offered).toHaveLength(1)
        expect(offered.join()).toContain(OFFER)

        // The thread answers beside the session, which is still running its shell call.
        const pane = yield* frame("side-pane")
        for (const text of [`/btw · ${SIDE}`, "context from main", SIDE_ANSWER, ASK, "Running sleep 600 && echo checked"]) expect(pane).toContain(text)
        const followup = yield* frame("side-followup")
        for (const text of [SIDE_ANSWER, FOLLOW, FOLLOW_ANSWER]) expect(followup).toContain(text)

        // Closed: the session's transcript holds its own turn and nothing of the thread's.
        const closed = yield* frame("side-closed")
        expect(closed).toContain(CHECK_DONE)
        for (const text of [ASK, SIDE, SIDE_ANSWER, FOLLOW, FOLLOW_ANSWER]) expect(closed).not.toContain(text)

        // /side alone lists the thread; picked, it opens with both answers in it.
        const list = yield* frame("side-list")
        for (const text of ["New question…", "Side questions", SIDE]) expect(list).toContain(text)
        const reopened = yield* frame("side-reopened")
        for (const text of [`/btw · ${SIDE}`, SIDE_ANSWER, FOLLOW, FOLLOW_ANSWER, ASK]) expect(reopened).toContain(text)

        const requests = (yield* fs.readFileString(`${out}/requests.jsonl`)).trim().split("\n").map((line) => Schema.decodeUnknownSync(Recorded)(line))
        expect(requests.map((each) => each.route).filter((route) => route !== "title")).toEqual(["first", "check", "side", "follow", "check-done"])
        const body = (route: string) => Effect.map(Effect.fromOption(Option.fromUndefinedOr(requests.find((each) => each.route === route))), (found) => found.request.body)
        const check = yield* body("check")
        const side = yield* body("side")
        const follow = yield* body("follow")

        // The thread's request is the session's messages with OpenCode's note and the question after them, on its cache key.
        expect(side.messages.slice(0, check.messages.length)).toEqual(check.messages)
        expect(side.prompt_cache_key).toBeDefined()
        expect(side.prompt_cache_key).toBe(check.prompt_cache_key)
        const added = side.messages.slice(check.messages.length).map(textOf)
        expect(added).toEqual([expect.stringMatching(/^<side-thread>/), SIDE])
        // The follow-up extends the thread's request.
        expect(follow.messages.slice(0, side.messages.length)).toEqual(side.messages)
        expect(follow.messages.slice(side.messages.length).map(textOf)).toEqual([SIDE_ANSWER, FOLLOW])

        // Nothing of the thread reaches the session: its own next request holds neither the note nor the questions.
        const own = (yield* body("check-done")).messages.map(textOf).join("\n")
        for (const text of ["<side-thread>", SIDE, FOLLOW]) expect(own).not.toContain(text)
      }).pipe(Effect.provide(BunServices.layer)),
    hangGuard("fork-turn"),
  )
})
