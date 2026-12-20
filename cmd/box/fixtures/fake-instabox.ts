// A fake `instabox` CLI over scratch directories, for the real-host law (cmd/box/real-host.test.ts) and the prove
// commands' dry runs: `bun cmd/box/fixtures/fake-instabox.ts <root> <instabox args...>`, run by the shim fakeCli
// (fake-cli.ts) writes as `<root>/bin/instabox`. A box is <root>/boxes/<name>: its meta.json (state, metadata) and its
// home/ (what the fake ssh runs in). It answers what mods/box/cli/instabox.ts calls: ls --json, create (a name taken is
// refused, as instabox's 409), rm (the box's directory moves to <root>/gone), ssh-config, wake and resize. A create
// waits <root>/create-delay-ms (a number, absent: 0) in state "creating" first; a box removed meanwhile stays gone (the
// create fails). Every call is one JSON line in
// <root>/calls.log: its time, argv and exit code.
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Clock, Effect, Exit, FileSystem, Match, Option, Order, Path, Schema, Stdio, Stream } from "effect"

const Meta = Schema.Struct({ state: Schema.String, metadata: Schema.Record(Schema.String, Schema.String) })
type Meta = typeof Meta.Type
const decodeMeta = Schema.decodeUnknownEffect(Schema.fromJsonString(Meta))
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** One call's answer: its exit code and what it prints. */
interface Answer {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}
const answer = (code: number, stdout = "", stderr = ""): Answer => ({ code, stdout, stderr })

/** The value after `flag` in args, every time it appears. */
const valuesOf = (args: ReadonlyArray<string>, flag: string) =>
  args.flatMap((arg, index) => Option.toArray(Option.filter(Option.fromUndefinedOr(args[index + 1]), () => arg === flag)))

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const stdio = yield* Stdio.Stdio
  const [root = "", ...args] = yield* stdio.args
  const boxes = path.join(root, "boxes")
  const boxDir = (name: string) => path.join(boxes, name)
  const metaOf = (name: string) => fs.readFileString(path.join(boxDir(name), "meta.json")).pipe(Effect.flatMap(decodeMeta), Effect.option)
  const writeMeta = (name: string, meta: Meta) => fs.writeFileString(path.join(boxDir(name), "meta.json"), json(meta))
  const exists = (name: string) => fs.exists(boxDir(name))
  const missing = (name: string) => answer(1, "", `box ${name} not found\n`)

  const list = Effect.gen(function* () {
    const names = Arr.sort(yield* fs.readDirectory(boxes).pipe(Effect.orElseSucceed(() => [])), Order.String)
    const listed = yield* Effect.forEach(names, (name) =>
      Effect.map(metaOf(name), (meta) => Option.getOrElse(Option.map(meta, (read) => ({ name, state: read.state, metadata: read.metadata })), () => ({ name, state: "creating", metadata: {} }))),
    )
    return answer(0, json(listed) + "\n")
  })

  const create = Effect.gen(function* () {
    const name = Option.getOrElse(Arr.head(valuesOf(args, "--name")), () => "")
    if (name === "") return answer(2, "", "create: --name is required\n")
    const metadata = Object.fromEntries(valuesOf(args, "--meta").map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]))
    yield* fs.makeDirectory(boxes, { recursive: true })
    // One mkdir, not recursive: a name already taken fails here, as instabox answers a second create of a name.
    const made = yield* Effect.result(fs.makeDirectory(boxDir(name)))
    if (made._tag === "Failure") return answer(1, "", `409 Conflict: a box named ${name} already exists\n`)
    yield* writeMeta(name, { state: "creating", metadata })
    const delay = yield* fs.readFileString(path.join(root, "create-delay-ms")).pipe(Effect.map((text) => Number(text.trim())), Effect.orElseSucceed(() => 0))
    yield* Effect.sleep(`${Option.getOrElse(Option.liftPredicate(delay, Number.isFinite), () => 0)} millis`)
    // A box removed while it was being made stays gone: its create fails, as instabox's does.
    if (!(yield* exists(name))) return answer(1, "", `box ${name} was deleted while it was being created\n`)
    yield* fs.makeDirectory(path.join(boxDir(name), "home"), { recursive: true })
    yield* writeMeta(name, { state: "running", metadata })
    return answer(0, json({ name, state: "running" }) + "\n")
  })

  const remove = (name: string) =>
    Effect.gen(function* () {
      if (!(yield* exists(name))) return missing(name)
      yield* fs.makeDirectory(path.join(root, "gone"), { recursive: true })
      yield* fs.rename(boxDir(name), path.join(root, "gone", `${name}-${yield* Clock.currentTimeMillis}`))
      return answer(0)
    })

  const named = (name: string, then: () => Answer) =>
    Effect.map(exists(name), (there) => Match.value(there).pipe(Match.when(true, then), Match.orElse(() => missing(name))))
  const [command = "", first = ""] = args
  const answered: Answer = yield* Match.value(command).pipe(
    Match.when("ls", () => list),
    Match.when("create", () => create),
    Match.when("rm", () => remove(first)),
    Match.when("ssh-config", () => named(first, () => answer(0, `Host instabox-${first}\n  HostName fake-instabox\n`))),
    Match.whenOr("wake", "resize", () => named(first, () => answer(0))),
    Match.orElse(() => Effect.succeed(answer(2, "", `fake instabox: no command ${command}\n`))),
  )
  yield* fs.makeDirectory(root, { recursive: true })
  yield* fs.writeFileString(path.join(root, "calls.log"), json({ at: yield* Clock.currentTimeMillis, argv: args, exit: answered.code }) + "\n", { flag: "a" })
  yield* Stream.run(Stream.make(answered.stdout), stdio.stdout({ endOnDone: false }))
  yield* Stream.run(Stream.make(answered.stderr), stdio.stderr({ endOnDone: false }))
  return answered.code
})

BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)), {
  disableErrorReporting: true,
  teardown: (exit, onExit) => onExit(Exit.match(exit, { onSuccess: (code) => Number(code), onFailure: () => 1 })),
})
