// A scripted instabox seam for the law tests: no CLI, no network, no real box. Boxes live in memory and
// survive the server's restart; the home host has its own file map that no box call ever touches.
import { Effect, Option, Stream, type Scope } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { BOX_NAME_RULE, type BoxInfo, type BoxName, type BoxSpec, type ExecResult, type Instabox, InstaboxFailure, type InstaboxFailureKind, metadataOf } from "./instabox.ts"

/** A box command's real streams (dir.fixture.ts): stdin streamed in, stdout and stderr streamed out, exit code awaited. */
export interface BoxStreamed {
  readonly stdout: Stream.Stream<Uint8Array, PlatformError>
  readonly stderr: Stream.Stream<Uint8Array, PlatformError>
  readonly exitCode: Effect.Effect<number, PlatformError>
}

/** A box runner over real processes: a plain exec and, as a property, a streaming one (dirRunner stays callable). */
export interface BoxRun {
  (box: BoxName, argv: ReadonlyArray<string>, stdin: string): Effect.Effect<ExecResult, InstaboxFailure>
  readonly stream?: (
    box: BoxName,
    argv: ReadonlyArray<string>,
    stdin?: Stream.Stream<Uint8Array, PlatformError>,
  ) => Effect.Effect<BoxStreamed, InstaboxFailure, Scope.Scope>
  /** The home command that is a channel to argv in the box: the same box command, made for the caller to run. */
  readonly tunnel?: (box: BoxName, argv: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>, InstaboxFailure>
}

export interface FakeLeft {
  pushed: boolean
  request: boolean
  checked: boolean
}

export interface FakeBox {
  readonly name: BoxName
  readonly spec: BoxSpec
  readonly files: Map<string, string>
  readonly left: FakeLeft
  paused: boolean
  /** Still being made (listed "creating"): a create whose call went with a home restart. */
  creating?: boolean
}

export type FakeOp = "create" | "exec" | "resize" | "remove" | "list"

export interface FakeCall {
  readonly op: FakeOp
  readonly box?: BoxName
  readonly argv?: ReadonlyArray<string>
  readonly spec?: BoxSpec
  readonly diskGb?: number
}

export interface FakeScript {
  readonly createFails?: (spec: BoxSpec, attempt: number) => boolean
  readonly removeFails?: (box: BoxName, attempt: number) => boolean
  readonly execFails?: (box: BoxName, argv: ReadonlyArray<string>) => Option.Option<InstaboxFailureKind>
  readonly afterCreate?: (box: BoxName) => Effect.Effect<void, never>
  readonly afterRemove?: (box: BoxName) => Effect.Effect<void, never>
  /** Runs a box's exec for real (a scratch directory per box, dir.fixture.ts) in place of the tiny shell below. */
  readonly run?: BoxRun
  /** A streaming override of the seam's stream (tests); otherwise run's stream, else the tiny shell. */
  readonly stream?: NonNullable<Instabox["stream"]>
  readonly resizeFails?: (box: BoxName, diskGb: number) => boolean
}

export interface FakeInstabox extends Instabox {
  readonly boxes: Map<BoxName, FakeBox>
  /** The home host's files: a box tool must never write here. */
  readonly home: Map<string, string>
  readonly calls: ReadonlyArray<FakeCall>
  readonly created: ReadonlyArray<BoxSpec>
  /** Every resize call the seam received (box and the asked GiB). */
  readonly resized: ReadonlyArray<{ readonly box: BoxName; readonly diskGb: number }>
  /** Removes called before the pushed branch, the request file and their check left the box. */
  readonly removeViolations: ReadonlyArray<{ readonly box: BoxName; readonly left: FakeLeft }>
  readonly pause: (box: BoxName) => void
  /** A box is lost without a remove call (its provider box crashed or was removed out of band). */
  readonly crash: (box: BoxName) => void
}

const ok = (stdout: string, exitCode: number): ExecResult => ({ exitCode, stdout, stderr: "" })

const GIT_PUSH = /\bgit\s+push\b/
const CHECK = /\b(test\s+-f|ls-remote|check-left)\b/
const REQUEST = /\brequest\b/i
const CAT_WRITE = /(?:^|;\s*)cat\s*>\s*(\S+)\s*$/
const ECHO_WRITE = /^(?:echo|printf)\s+(.+?)\s*>\s*(\S+)/
const CAT_READ = /^cat\s+(\S+)/
const BASE64_READ = /^base64\s*<\s*'?([^'\s]+)'?$/

const shellText = (argv: ReadonlyArray<string>): string => {
  const isShell = argv.length >= 3 && (argv[0] === "sh" || argv[0] === "bash" || argv[0] === "/bin/sh") && argv[1] === "-c"
  if (isShell) {
    const script = argv[2]
    if (script) return script
  }
  return argv.join(" ")
}

const runCheck = (box: FakeBox, trimmed: string): ExecResult => {
  const parts = trimmed.match(/(?:test\s+-f|ls-remote)\s+(\S+)/g) ?? []
  const exists = parts.every((part) => {
    const bits = part.split(/\s+/)
    const last = bits[bits.length - 1]
    if (!last) return true
    if (last === "origin") return true
    return box.files.has(last)
  })
  box.left.checked = box.left.pushed && box.left.request && exists
  if (exists) return ok("", 0)
  return ok("", 1)
}

const runRequest = (box: FakeBox, trimmed: string, stdin: string): ExecResult => {
  box.left.request = true
  const write = /(?:>|>>|tee\s+)\s*(\S+)/.exec(trimmed)
  if (write) {
    const path = write[1]
    if (path) box.files.set(path, stdin)
  }
  return ok("", 0)
}

const runWrite = (box: FakeBox, trimmed: string, stdin: string): Option.Option<ExecResult> => {
  const catWrite = CAT_WRITE.exec(trimmed)
  if (catWrite) {
    const path = catWrite[1]
    if (path) {
      box.files.set(path, stdin)
      return Option.some(ok("", 0))
    }
  }
  const echoWrite = ECHO_WRITE.exec(trimmed)
  if (echoWrite) {
    const text = echoWrite[1]
    const path = echoWrite[2]
    if (text && path) {
      box.files.set(path, text.replace(/^["']|["']$/g, ""))
      return Option.some(ok("", 0))
    }
  }
  return Option.none()
}

const runRead = (box: FakeBox, trimmed: string): Option.Option<ExecResult> => {
  const base64Read = BASE64_READ.exec(trimmed)
  if (base64Read) {
    const found = Option.fromUndefinedOr(box.files.get(base64Read[1] ?? ""))
    return Option.some(Option.match(found, { onNone: () => ok("", 1), onSome: (text) => ok(Buffer.from(text, "utf8").toString("base64"), 0) }))
  }
  const catRead = CAT_READ.exec(trimmed)
  if (!catRead) return Option.none()
  const path = catRead[1]
  if (!path) return Option.some(ok("", 1))
  const found = Option.fromUndefinedOr(box.files.get(path))
  return Option.some(Option.match(found, { onNone: () => ok("", 1), onSome: (text) => ok(text, 0) }))
}

/** The box's tiny shell: enough for a tool's write/read, a git push, a request file and a test -f check. */
const runInBox = (box: FakeBox, argv: ReadonlyArray<string>, stdin: string): ExecResult => {
  const trimmed = shellText(argv).trim()
  if (GIT_PUSH.test(trimmed)) {
    box.left.pushed = true
    return ok("", 0)
  }
  if (CHECK.test(trimmed)) return runCheck(box, trimmed)
  if (REQUEST.test(trimmed)) return runRequest(box, trimmed, stdin)
  const wrote = runWrite(box, trimmed, stdin)
  if (Option.isSome(wrote)) return wrote.value
  const read = runRead(box, trimmed)
  if (Option.isSome(read)) return read.value
  if (trimmed === "ls" || trimmed.startsWith("ls ")) return ok([...box.files.keys()].join("\n"), 0)
  return ok("", 0)
}

const stateOf = (box: FakeBox): BoxInfo["state"] => {
  if (box.paused) return "paused"
  if (box.creating === true) return "creating"
  return "ready"
}

export const fakeInstabox = (script: FakeScript = {}): FakeInstabox => {
  const boxes = new Map<BoxName, FakeBox>()
  const home = new Map<string, string>()
  const calls: Array<FakeCall> = []
  const created: Array<BoxSpec> = []
  const resized: Array<{ readonly box: BoxName; readonly diskGb: number }> = []
  const removeViolations: Array<{ readonly box: BoxName; readonly left: FakeLeft }> = []
  let createAttempts = 0
  let removeAttempts = 0
  const pause = (box: BoxName) => {
    const found = Option.fromUndefinedOr(boxes.get(box))
    if (Option.isSome(found)) found.value.paused = true
  }
  const instabox: Instabox = {
    create: (spec) =>
      Effect.suspend(() => {
        createAttempts += 1
        calls.push({ op: "create", spec })
        created.push(spec)
        const fails = Option.match(Option.fromUndefinedOr(script.createFails), { onNone: () => false, onSome: (fn) => fn(spec, createAttempts) })
        if (fails) return Effect.fail(new InstaboxFailure({ kind: "create-failed" }))
        // As instabox does: a name outside its rule is refused, in its words.
        if (spec.name.length > 63) return Effect.fail(new InstaboxFailure({ kind: "create-failed", message: `Names can be up to 63 characters (this one is ${spec.name.length}).` }))
        if (!BOX_NAME_RULE.test(spec.name)) return Effect.fail(new InstaboxFailure({ kind: "create-failed", message: "Names can't have that. Use lowercase letters, digits and dashes." }))
        if (!boxes.has(spec.name)) boxes.set(spec.name, { name: spec.name, spec, files: new Map(), left: { pushed: false, request: false, checked: false }, paused: false })
        const hook = Option.match(Option.fromUndefinedOr(script.afterCreate), { onNone: () => Effect.void, onSome: (run) => run(spec.name) })
        return Effect.as(hook, spec.name)
      }),
    exec: (box, argv, stdin) =>
      Effect.suspend(() => {
        calls.push({ op: "exec", box, argv })
        const found = Option.fromUndefinedOr(boxes.get(box))
        if (Option.isNone(found)) return Effect.fail(new InstaboxFailure({ kind: "box-missing" }))
        // A box still being made takes no ssh yet, as instabox's does not.
        if (found.value.creating === true) return Effect.fail(new InstaboxFailure({ kind: "exec-failed", message: `${box}: connection closed` }))
        const failKind = Option.match(Option.fromUndefinedOr(script.execFails), { onNone: () => Option.none<InstaboxFailureKind>(), onSome: (fn) => fn(box, argv) })
        if (Option.isSome(failKind)) return Effect.fail(new InstaboxFailure({ kind: failKind.value }))
        found.value.paused = false
        const input = Option.getOrElse(Option.fromUndefinedOr(stdin), () => "")
        return Option.match(Option.fromUndefinedOr(script.run), {
          onNone: () => Effect.succeed(runInBox(found.value, argv, input)),
          onSome: (run) => run(box, argv, input),
        })
      }),
    tunnel: (box, argv) =>
      Effect.suspend(() => {
        calls.push({ op: "exec", box, argv })
        if (!boxes.has(box)) return Effect.fail(new InstaboxFailure({ kind: "box-missing" }))
        return Option.match(Option.fromUndefinedOr(script.run).pipe(Option.flatMap((run) => Option.fromUndefinedOr(run.tunnel))), {
          onNone: () => Effect.fail(new InstaboxFailure({ kind: "exec-failed", message: "this fake box makes no channel" })),
          onSome: (tunnel) => tunnel(box, argv),
        })
      }),
    stream: (box, argv, io) =>
      Effect.suspend(() => {
        calls.push({ op: "exec", box, argv })
        const found = Option.fromUndefinedOr(boxes.get(box))
        if (Option.isNone(found)) return Effect.fail(new InstaboxFailure({ kind: "box-missing" }))
        const failKind = Option.match(Option.fromUndefinedOr(script.execFails), { onNone: () => Option.none<InstaboxFailureKind>(), onSome: (fn) => fn(box, argv) })
        if (Option.isSome(failKind)) return Effect.fail(new InstaboxFailure({ kind: failKind.value }))
        found.value.paused = false
        if (script.stream) return script.stream(box, argv, io)
        const streamed = Option.fromUndefinedOr(script.run).pipe(Option.flatMap((run) => Option.fromUndefinedOr(run.stream)))
        if (Option.isSome(streamed)) {
          const open = streamed.value
          return Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* open(box, argv, io.stdin)
              const [value, stderr, code] = yield* Effect.all(
                [
                  io.stdout(handle.stdout),
                  Stream.mkString(Stream.decodeText(handle.stderr.pipe(Stream.mapError((error) => new InstaboxFailure({ kind: "exec-failed", message: error.message }))))),
                  handle.exitCode.pipe(Effect.mapError((error) => new InstaboxFailure({ kind: "exec-failed", message: error.message }))),
                ],
                { concurrency: 3 },
              )
              return { exitCode: code, stderr, value }
            }),
          )
        }
        // The tiny shell holds no bytes to stream: gather stdin and run it as one text exec.
        return Effect.gen(function* () {
          const input = yield* Option.match(Option.fromUndefinedOr(io.stdin), {
            onNone: () => Effect.succeed(""),
            onSome: (stdin) => Stream.mkString(Stream.decodeText(stdin.pipe(Stream.mapError((error) => new InstaboxFailure({ kind: "exec-failed", message: error.message }))))),
          })
          const ran = Option.match(Option.fromUndefinedOr(script.run), {
            onNone: () => Effect.succeed(runInBox(found.value, argv, input)),
            onSome: (run) => run(box, argv, input),
          })
          const result = yield* ran
          const value = yield* io.stdout(Stream.make(new TextEncoder().encode(result.stdout)))
          return { exitCode: result.exitCode, stderr: result.stderr, value }
        })
      }),
    resize: (box, diskGb) =>
      Effect.suspend(() => {
        calls.push({ op: "resize", box, diskGb })
        resized.push({ box, diskGb })
        const found = Option.fromUndefinedOr(boxes.get(box))
        if (Option.isNone(found)) return Effect.fail(new InstaboxFailure({ kind: "box-missing" }))
        const fails = Option.match(Option.fromUndefinedOr(script.resizeFails), { onNone: () => false, onSome: (fn) => fn(box, diskGb) })
        if (fails) return Effect.fail(new InstaboxFailure({ kind: "exec-failed", message: `instabox resize: exit 1 cannot resize to ${diskGb} GiB` }))
        return Effect.void
      }),
    remove: (box) =>
      Effect.suspend(() => {
        removeAttempts += 1
        calls.push({ op: "remove", box })
        const found = Option.fromUndefinedOr(boxes.get(box))
        if (Option.isNone(found)) return Effect.fail(new InstaboxFailure({ kind: "box-missing" }))
        if (!(found.value.left.pushed && found.value.left.request && found.value.left.checked)) removeViolations.push({ box, left: { ...found.value.left } })
        const fails = Option.match(Option.fromUndefinedOr(script.removeFails), { onNone: () => false, onSome: (fn) => fn(box, removeAttempts) })
        if (fails) return Effect.fail(new InstaboxFailure({ kind: "remove-failed" }))
        boxes.delete(box)
        return Option.match(Option.fromUndefinedOr(script.afterRemove), { onNone: () => Effect.void, onSome: (run) => run(box) })
      }),
    list: () =>
      Effect.suspend(() => {
        calls.push({ op: "list" })
        return Effect.succeed(
          [...boxes.values()].map((box): BoxInfo =>
            Option.match(Option.fromUndefinedOr(box.spec.lineage), {
              onNone: () => ({ name: box.name, state: stateOf(box) }),
              onSome: (lineage) => ({ name: box.name, state: stateOf(box), metadata: metadataOf(lineage) }),
            }),
          ),
        )
      }),
  }
  const crash = (box: BoxName) => {
    boxes.delete(box)
  }
  return { ...instabox, boxes, home, calls, created, resized, removeViolations, pause, crash }
}