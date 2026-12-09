// The Antigravity route against a fake agy: a scripted runner answers the
// turn's JSON and lays out the brain folder a real turn leaves (the image at
// the top, a subagent's conversation beside it), over a scratch home. The
// image model, the agy contract and the file system are the real ones; the
// real agy never runs here. Its tests register through sim-tui/effect-test.ts,
// as cmd/image's do.
import { describe, expect, test } from "bun:test"
import { Context, Effect, FileSystem, Layer, Option, Path, Ref, Result, Schema } from "effect"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { layer as files } from "../filesystem/files.ts"
import * as backends from "../memory/backends.ts"
import { Images, layer as model } from "../model.ts"
import { fail } from "../outcome.ts"
import type { Paid, Request } from "../request.ts"
import { args, brainSegments, conversationId, layer, make, type Ran, RunFailed, type Runner } from "./agy.ts"

const ID = "acdd344f-5d9f-4d6e-8765-5b77bae42812"
const SUB = "527f51a3-829f-4345-9608-6b01fff8f145"
const OTHER = "f837f9fc-c2bc-4eda-a693-ac0e8535e06b"

/** A JPEG header stating 1024x1024 (SOF0). */
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x04, 0x00, 0x04, 0x00, 0x03, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9])
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10])

const AnswerJson = Schema.fromJsonString(
  Schema.Struct({
    conversation_id: Schema.String,
    status: Schema.String,
    response: Schema.String,
    num_turns: Schema.Number,
    denied_actions: Schema.Array(Schema.Struct({ action: Schema.String, display_name: Schema.String })),
  }),
)

interface Said {
  readonly id?: string
  readonly status?: string
  readonly response?: string
  readonly denied?: ReadonlyArray<string>
}

/** agy's JSON answer to a print turn. */
const answer = (said: Said) =>
  `${Schema.encodeSync(AnswerJson)({
    conversation_id: Option.getOrElse(Option.fromNullishOr(said.id), () => ID),
    status: Option.getOrElse(Option.fromNullishOr(said.status), () => "SUCCESS"),
    response: Option.getOrElse(Option.fromNullishOr(said.response), () => "DONE"),
    num_turns: 1,
    denied_actions: Option.getOrElse(Option.fromNullishOr(said.denied), () => []).map((name) => ({ action: "command", display_name: name })),
  })}\n`

/** One file's bytes, its folders made. */
const put = (file: string, data: Uint8Array) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    yield* fs.writeFile(file, data)
  }).pipe(Effect.orDie)

const brainOf = (home: string, id: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    return path.join(...brainSegments(home, id))
  })

/** What a real turn leaves under brain: logs, the subagent's conversation, a stray subagent file, a scratch folder and `images` at the top. */
const leave = (home: string, images: ReadonlyArray<readonly [string, Uint8Array]>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const own = yield* brainOf(home, ID)
    const sub = yield* brainOf(home, SUB)
    yield* put(path.join(own, ".system_generated", "steps", "1", "output.txt"), PNG)
    yield* put(path.join(own, ".system_generated", "subagents", `${SUB}.json`), PNG)
    yield* put(path.join(own, ".system_generated", "subagents", "NOT-AN-ID.json"), PNG)
    yield* put(path.join(sub, ".system_generated", "logs", "transcript.jsonl"), PNG)
    yield* put(path.join(own, "scratch", "note.txt"), PNG)
    yield* Effect.forEach(images, ([name, data]) => put(path.join(own, name), data))
  })

interface Turn {
  readonly ran: Effect.Effect<Ran, RunFailed>
  readonly images: ReadonlyArray<readonly [string, Uint8Array]>
}

const ok: Turn = { ran: Effect.succeed({ status: 0, stdout: answer({}), stderr: "" }), images: [["boat_1796842224201.jpg", JPEG]] }

const said = (ran: Ran, images: Turn["images"] = []): Turn => ({ ran: Effect.succeed(ran), images })

const flare: Paid = { model: "flare", quality: Option.none(), background: Option.none(), n: Option.none(), mask: Option.none() }

/** A scratch root, removed with the test's scope. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.makeTempDirectoryScoped({ prefix: "image-agy-" })
}).pipe(Effect.orDie)

const request = (root: string, overrides: Partial<Request>): Request => ({
  prompt: "a red paper boat",
  images: [],
  path: `${root}/out/boat.jpg`,
  size: "auto",
  format: "jpeg",
  models: ["gpt-6.1-sol"],
  paid: Option.none(),
  antigravity: true,
  ...overrides,
})

interface Run {
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly empty: boolean
}

/** Runs `generate(req)` with a fake agy that answers `turn`; every agy run is kept with its args and whether its folder was empty. */
const run = (root: string, req: Request, turn: Turn) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = `${root}/home`
    const work = `${root}/work`
    yield* put(`${yield* brainOf(home, OTHER)}/boat_1.jpg`, JPEG)
    yield* fs.makeDirectory(work, { recursive: true }).pipe(Effect.orDie)
    const calls = yield* backends.log
    const runs = yield* Ref.make<ReadonlyArray<Run>>([])
    const runner: Runner = (argv, cwd) =>
      Effect.gen(function* () {
        const inside = yield* fs.readDirectory(cwd).pipe(Effect.orDie)
        yield* Ref.update(runs, (all) => [...all, { args: argv, cwd, empty: inside.length === 0 }])
        if (argv[0] === "conversations") return { status: 0, stdout: "Deleted 1 conversation(s)\n", stderr: "" }
        const ran = yield* turn.ran
        yield* leave(home, turn.images)
        return ran
      }).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provide(Path.layer))
    const externals = Layer.mergeAll(
      backends.subscription(calls, () => Effect.fail(fail("INVALID_INPUT", "the subscription was reached"))),
      backends.paid(calls, () => Effect.fail(fail("INVALID_INPUT", "the paid route was reached"))),
      layer({ home, scratch: work, runner }),
      files,
    )
    const images = yield* Layer.build(model.pipe(Layer.provide(externals))).pipe(Effect.map((built) => Context.get(built, Images)))
    const result = yield* Effect.result(images.generate(req))
    const brains = yield* fs.readDirectory(`${home}/.gemini/antigravity-cli/brain`).pipe(Effect.orDie)
    const left = yield* fs.readDirectory(work).pipe(Effect.orDie)
    return { result, calls: yield* Ref.get(calls), runs: yield* Ref.get(runs), brains: brains.toSorted(), left }
  })

const failure = (result: Result.Result<unknown, { readonly code: string; readonly message: string }>) =>
  Result.match(result, { onFailure: (failed) => `${failed.code} ${failed.message}`, onSuccess: () => "succeeded" })

const outcomeOf = <A, E>(result: Result.Result<A, E>) => Result.match(result, { onFailure: (error) => Effect.die(error), onSuccess: Effect.succeed })

const PAID_TOO = "INVALID_INPUT antigravity and paid are two routes: set one. Editing, masks and the paid options need paid without antigravity."

const REFUSED: ReadonlyArray<readonly [string, Partial<Request>, string]> = [
  ["a non-JPEG format", { format: "png" }, "INVALID_INPUT antigravity makes JPEG only: use format jpeg, not png."],
  ["a .png path", { path: "/out/boat.png" }, "INVALID_INPUT antigravity makes JPEG only: name the path .jpg or .jpeg, not /out/boat.png."],
  ["a .webp path", { path: "/out/boat.webp" }, "INVALID_INPUT antigravity makes JPEG only: name the path .jpg or .jpeg, not /out/boat.webp."],
  ["paid", { paid: Option.some(flare) }, PAID_TOO],
  ["an edit", { images: ["/refs/a.png"], paid: Option.some(flare) }, PAID_TOO],
  ["a mask", { images: ["/refs/a.png"], paid: Option.some({ ...flare, mask: Option.some("/refs/m.png") }) }, PAID_TOO],
  ["four references", { images: ["/a.png", "/b.png", "/c.png", "/d.png"] }, "INVALID_INPUT antigravity takes at most 3 reference images, got 4."],
]

describe("the antigravity route", () => {
  platformTest(
    "saves agy's image at the asked path, names the route, and forgets only the conversations the turn started",
    Effect.gen(function* () {
      const root = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const ran = yield* run(root, request(root, {}), {
        ...ok,
        images: [
          ["boat_1796842224100.jpg", PNG],
          ["boat_1796842224201.jpg", JPEG],
        ],
      })
      const outcome = yield* outcomeOf(ran.result)
      expect(outcome.route).toBe("antigravity")
      expect(outcome.saved).toEqual([{ path: `${root}/out/boat.jpg`, width: Option.some(1024), height: Option.some(1024) }])
      expect([...(yield* fs.readFile(`${root}/out/boat.jpg`))]).toEqual([...JPEG])
      expect(ran.calls).toEqual([])
      expect(ran.runs.map((each) => [each.args[0], each.args.at(-1)])).toEqual([
        ["--print", "600s"],
        ["conversations", SUB],
        ["conversations", ID],
      ])
      const turn = Option.getOrElse(Option.fromNullishOr(ran.runs[0]), (): Run => ({ args: [], cwd: "", empty: false }))
      expect(turn.args).toContain("--sandbox")
      expect(turn.args).not.toContain("--dangerously-skip-permissions")
      expect(turn.args).not.toContain("--mode")
      expect(turn.args[1]).toContain("image-generator subagent")
      expect(turn.empty).toBe(true)
      expect(ran.brains).toEqual([OTHER])
      expect(ran.left).toEqual([])
    }),
    hangGuard("short-fixture"),
  )

  platformTest(
    "references go to the image tool by absolute path, their folder added, and the size as a hint",
    Effect.gen(function* () {
      const root = yield* scratch
      yield* put(`${root}/refs/a.png`, PNG)
      const ran = yield* run(root, request(root, { images: [`${root}/refs/a.png`], size: "1536x1024" }), ok)
      const outcome = yield* outcomeOf(ran.result)
      expect(Option.getOrNull(outcome.note)).toBe("Note: Antigravity returned 1024x1024 for 1536x1024; it takes the size as a hint only. The paid route gives an exact size.")
      const turn = Option.getOrElse(Option.fromNullishOr(ran.runs[0]?.args), () => [])
      expect(turn[1]).toContain(`(ImagePaths): ${root}/refs/a.png.`)
      expect(turn[1]).toContain("Output size: exactly 1536x1024 pixels (landscape).")
      expect(turn.slice(-2)).toEqual(["--add-dir", `${root}/refs`])
    }),
    hangGuard("short-fixture"),
  )

  platformTest(
    "a turn without an image is NO_IMAGE quoting what Antigravity said, and its conversations are still forgotten",
    Effect.gen(function* () {
      const root = yield* scratch
      const ran = yield* run(root, request(root, {}), said({ status: 0, stdout: answer({ response: "I cannot make that picture." }), stderr: "" }))
      expect(failure(ran.result)).toBe("NO_IMAGE Antigravity made no image. Antigravity said: I cannot make that picture. Try rephrasing the prompt.")
      expect(ran.brains).toEqual([OTHER])
    }),
    hangGuard("short-fixture"),
  )

  platformTest(
    "refused tool calls (denied_actions) do not fail a turn that made its image",
    Effect.gen(function* () {
      const root = yield* scratch
      const ran = yield* run(root, request(root, {}), said({ status: 0, stdout: answer({ denied: ["run_command", "write_to_file"] }), stderr: "" }, ok.images))
      expect((yield* outcomeOf(ran.result)).route).toBe("antigravity")
    }),
    hangGuard("short-fixture"),
  )

  platformTest(
    "agy missing and agy signed out are AUTH_MISSING; another failed turn is GENERATION_FAILED",
    Effect.gen(function* () {
      const root = yield* scratch
      const missing = yield* run(root, request(root, {}), { ran: Effect.fail(new RunFailed({ missing: true, reason: "agy is not on PATH" })), images: [] })
      expect(failure(missing.result)).toStartWith("AUTH_MISSING Antigravity CLI `agy` is not on PATH.")
      const signedOut = yield* run(root, request(root, {}), said({ status: 1, stdout: "", stderr: "Error: not signed in. Run agy to sign in with Google." }))
      expect(failure(signedOut.result)).toStartWith("AUTH_MISSING Antigravity is not signed in")
      const failedTurn = yield* run(root, request(root, {}), said({ status: 1, stdout: "", stderr: "quota exhausted" }))
      expect(failure(failedTurn.result)).toBe("GENERATION_FAILED Antigravity failed (agy exit 1): quota exhausted")
    }),
    hangGuard("short-fixture"),
  )

  for (const [name, overrides, words] of REFUSED) {
    platformTest(
      `${name} is refused before agy runs`,
      Effect.gen(function* () {
        const root = yield* scratch
        const ran = yield* run(root, request(root, overrides), ok)
        expect(failure(ran.result)).toBe(words)
        expect(ran.runs).toEqual([])
        expect(ran.calls).toEqual([])
      }),
      hangGuard("short-fixture"),
    )
  }

  platformTest(
    "an answer whose conversation id is not hex and dashes reads and deletes nothing",
    Effect.gen(function* () {
      const root = yield* scratch
      const ran = yield* run(root, request(root, {}), said({ status: 0, stdout: answer({ id: `../${OTHER}` }), stderr: "" }, ok.images))
      expect(failure(ran.result)).toStartWith("GENERATION_FAILED agy answered a conversation id that is not hex digits and dashes")
      expect(ran.runs.map((each) => each.args[0])).toEqual(["--print"])
      expect(ran.brains).toContain(OTHER)
    }),
    hangGuard("short-fixture"),
  )
})

describe("forgetting a conversation", () => {
  test("only hex digits and dashes make an id", () => {
    expect(conversationId(ID)).toBe(true)
    expect(conversationId("../etc")).toBe(false)
    expect(conversationId("ABCDEF01-2345")).toBe(false)
    expect(conversationId("")).toBe(false)
    expect(conversationId("abc")).toBe(false)
  })

  platformTest(
    "removes the turn's conversation and its subagents', skips a subagent file that names no id, and refuses an id that is not one",
    Effect.gen(function* () {
      const root = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const home = `${root}/home`
      yield* leave(home, [["boat_1.jpg", JPEG]])
      yield* put(`${yield* brainOf(home, OTHER)}/boat_1.jpg`, JPEG)
      const cleaned = yield* Ref.make<ReadonlyArray<string>>([])
      const runner: Runner = (argv) => Ref.update(cleaned, (all) => [...all, argv.join(" ")]).pipe(Effect.as({ status: 0, stdout: "", stderr: "" }))
      const agy = yield* make({ home, scratch: root, runner })
      expect(yield* agy.started(ID)).toEqual([SUB, ID])
      expect(yield* agy.forget(root, "../home")).toEqual([])
      expect(yield* agy.forget(root, ID)).toEqual([SUB, ID])
      expect(yield* Ref.get(cleaned)).toEqual([`conversations clean --yes ${SUB}`, `conversations clean --yes ${ID}`])
      expect(yield* fs.readDirectory(`${home}/.gemini/antigravity-cli/brain`)).toEqual([OTHER])
    }),
    hangGuard("short-fixture"),
  )

  test("the turn's args never ask for a mode or skip permissions", () => {
    const argv = args({ prompt: "x", size: "auto", references: [] }, (file) => file)
    expect(argv.slice(2)).toEqual(["--output-format", "json", "--sandbox", "--disable-slash-commands", "--print-timeout", "600s"])
  })
})
