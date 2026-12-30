// NoBoxlessRun at the real tools: a boxed subagent's shell, job and file tools run in its own box through Boxes.tool,
// never at home. Each box is a scratch directory where every exec runs for real (dir.fixture.ts); the home workspace
// and unit are other scratch directories that must stay as they were. A box that is not ready makes a call wait or
// fail with the box's named reason; a home path is refused by name.
import * as BunServices from "@effect/platform-bun/BunServices"
import { describe, expect } from "bun:test"
import { it } from "effect-bun-test"
import { Context, Effect, FileSystem, Layer, Option, Path, Queue, Schema } from "effect"
import { dirRunner } from "./dir.fixture.ts"
import { fakeInstabox } from "./fake.ts"
import * as Files from "./files.ts"
import { boxNameOf, type SessionID } from "./instabox.ts"
import { boxPath, homePath, type Place } from "./place.ts"
import { type Answer, inBox, type InBox, jobRules } from "./route.ts"
import { PERMISSIONS } from "../../scripts/agents.ts"
import { makeRuns } from "./runs.ts"
import { Boxes, type BoxesService } from "./service.ts"
import { layer } from "./supervisor.ts"

const SESSION: SessionID = "ses_boxed"

/** A home (workspace and unit, both empty) and a box directory root, in one scratch folder. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "box-route-" }))
  const workspace = path.join(dir, "home", "workspace")
  const unit = path.join(dir, "home", "unit")
  yield* fs.makeDirectory(workspace, { recursive: true })
  yield* fs.makeDirectory(unit, { recursive: true })
  const place: Place = { directory: workspace, unit }
  const boxes = path.join(dir, "boxes")
  return { place, boxes, home: path.join(dir, "home") }
})

/** Every file under a directory, relative. */
const filesUnder = (root: string): Effect.Effect<ReadonlyArray<string>, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const entries = yield* Effect.orDie(fs.readDirectory(root, { recursive: true }))
    const files: Array<string> = []
    for (const entry of entries) {
      const info = yield* Effect.orDie(fs.stat(root + "/" + entry))
      if (info.type === "File") files.push(entry)
    }
    return files
  })

/** The supervisor over a fake whose boxes are scratch directories under `boxRoot`, built in the test's scope. */
const supervised = (boxRoot: string) =>
  Effect.gen(function* () {
    const fake = fakeInstabox({ run: yield* dirRunner(boxRoot) })
    const boxes = Context.get(yield* Layer.build(layer(fake, { cap: 2 })), Boxes)
    return { fake, boxes }
  })

const withBox = <A, E, R>(boxRoot: string, body: (boxes: BoxesService, boxDir: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const { boxes } = yield* supervised(boxRoot)
    yield* boxes.request(SESSION, { secrets: [] })
    yield* boxes.reconcile()
    return yield* body(boxes, boxRoot + "/" + boxNameOf(SESSION))
  })

/** What a test reads of a shell handle. */
const Handle = Schema.Struct({
  id: Schema.String,
  state: Schema.String,
  exitCode: Schema.optionalKey(Schema.Number),
  backgrounded: Schema.optionalKey(Schema.String),
  output: Schema.String,
})
const handleOf = (answer: Answer) => Schema.decodeUnknownSync(Handle)(answer.output)
const Shells = Schema.Struct({ shells: Schema.Array(Schema.Struct({ id: Schema.String })) })
const Media = Schema.Struct({ uri: Schema.String })
const Matches = Schema.Array(Schema.Struct({ entry: Schema.Struct({ path: Schema.String }) }))

/** Runs' notices, as a queue a test takes from. */
const notices = Effect.gen(function* () {
  const told = yield* Queue.unbounded<string>()
  const scope = yield* Effect.scope
  const runs = yield* makeRuns({ notify: (_session, text) => Effect.asVoid(Queue.offer(told, text)), fork: (work) => Effect.asVoid(Effect.forkIn(work, scope)) })
  return { told, runs }
})

const patience = { tries: 1, pause: Effect.void }

const textOf = (answer: Answer) => Option.getOrElse(Schema.decodeUnknownOption(Schema.String)(answer.content), () => "")

describe("a boxed subagent's tools run in its box", () => {
  it.live("read, write and edit act on the box's files, byte for byte, by the subagent's home paths", () =>
    Effect.gen(function* () {
      const { place, boxes: root, home } = yield* scratch
      const fs = yield* FileSystem.FileSystem
      yield* withBox(root, (boxes, boxDir) =>
        Effect.gen(function* () {
          const run = inBox(boxes, SESSION, patience)
          const text = "héllo ✓\nsecond line\n"
          yield* Files.write(run, place, { path: place.directory + "/src/notes.txt", content: text })
          expect(yield* fs.readFileString(boxDir + "/workspace/src/notes.txt")).toBe(text)
          const read = yield* Files.read(run, place, { path: "src/notes.txt" })
          expect(read.content).toBe("1: héllo ✓\n2: second line")
          yield* Files.edit(run, place, { path: place.directory + "/src/notes.txt", oldString: "second", newString: "2nd" })
          expect(yield* fs.readFileString(boxDir + "/workspace/src/notes.txt")).toBe("héllo ✓\n2nd line\n")
          const twice = yield* Effect.flip(Files.edit(run, place, { path: "src/notes.txt", oldString: "l", newString: "L" }))
          expect(twice.message).toContain("Found")
          // An image comes back as its exact bytes.
          const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x80])
          yield* fs.makeDirectory(boxDir + "/workspace/img", { recursive: true })
          yield* fs.writeFile(boxDir + "/workspace/img/a.png", bytes)
          const image = yield* Files.read(run, place, { path: place.directory + "/img/a.png" })
          const uri = Schema.decodeUnknownSync(Media)(image.output).uri
          expect(Uint8Array.from(Buffer.from(uri.split(",")[1] ?? "", "base64"))).toEqual(bytes)
          // The unit's files are in the box under .box/unit, by the unit's home path.
          yield* Files.write(run, place, { path: place.unit + "/r1-ready.md", content: "ready\n" })
          expect(yield* fs.readFileString(boxDir + "/.box/unit/r1-ready.md")).toBe("ready\n")
          const listing = yield* Files.read(run, place, { path: place.directory })
          expect(listing.content).toBe("img/\nsrc/")
        }),
      )
      expect(yield* filesUnder(home)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("glob and grep search the box's files", () =>
    Effect.gen(function* () {
      const { place, boxes: root, home } = yield* scratch
      yield* withBox(root, (boxes) =>
        Effect.gen(function* () {
          const run = inBox(boxes, SESSION, patience)
          yield* Files.write(run, place, { path: "a/one.ts", content: "export const one = 1\n" })
          yield* Files.write(run, place, { path: "a/b/two.tsx", content: "const two = 2 // one more\n" })
          yield* Files.write(run, place, { path: "README.md", content: "one\n" })
          const globbed = yield* Files.glob(run, place, { pattern: "*.{ts,tsx}" })
          expect(globbed.content).toBe("a/b/two.tsx\na/one.ts")
          const nested = yield* Files.glob(run, place, { pattern: "a/**/*.tsx" })
          expect(nested.content).toBe("a/b/two.tsx")
          const grepped = yield* Files.grep(run, place, { pattern: "one", include: "*.{ts,tsx}" })
          expect(textOf(grepped)).toContain("Found 2 matches")
          expect(Schema.decodeUnknownSync(Matches)(grepped.output).map((match) => match.entry.path).toSorted()).toEqual(["a/b/two.tsx", "a/one.ts"])
        }),
      )
      expect(yield* filesUnder(home)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("the shell runs in the box: its cwd, its session's env, foreground to background, check, wait, kill, and the end notice", () =>
    Effect.gen(function* () {
      const { place, boxes: root, home } = yield* scratch
      const { told, runs } = yield* notices
      yield* withBox(root, (boxes, boxDir) =>
        Effect.gen(function* () {
          const run = inBox(boxes, SESSION, patience)
          yield* Files.write(run, place, { path: "sub/.keep", content: "" })
          const ran = yield* runs.shell(SESSION, run, place, { command: "pwd; echo $OPENCODE_SESSION_ID; exit 3", workdir: place.directory + "/sub" })
          const handle = handleOf(ran)
          expect(handle.state).toBe("exited")
          expect(handle.exitCode).toBe(3)
          expect(handle.output).toBe(boxDir + "/workspace/sub\n" + SESSION + "\n")
          // A foreground command past its timeout moves to the background; wait reads it to its end. The command ends only
          // once the test lets it, so a slow host cannot end it before its limit.
          const moved = handleOf(yield* runs.shell(SESSION, run, place, { command: "until [ -e go ]; do sleep 0.05; done; echo done", timeout: 200 }))
          expect([moved.state, moved.backgrounded]).toEqual(["running", "limit"])
          yield* Files.write(run, place, { path: "go", content: "" })
          const waited = handleOf(yield* runs.shell(SESSION, run, place, { action: "wait", id: moved.id, ms: 5_000 }))
          expect([waited.state, waited.exitCode, waited.output]).toEqual(["exited", 0, "done\n"])
          // A background command, killed: its whole process group stops, in the box.
          const started = handleOf(yield* runs.shell(SESSION, run, place, { command: "sleep 30 & sleep 30; echo never", background: true, description: "sleeper" }))
          expect([started.state, started.backgrounded]).toEqual(["running", "start"])
          expect(runs.running(SESSION)).toBe(true)
          const killed = handleOf(yield* runs.shell(SESSION, run, place, { action: "kill", id: started.id }))
          expect(killed.state).toBe("killed")
          const listed = Schema.decodeUnknownSync(Shells)((yield* runs.shell(SESSION, run, place, { action: "list" })).output)
          expect(listed.shells.length).toBe(3)
          const ends = [yield* Queue.take(told), yield* Queue.take(told)]
          expect(ends.some((text) => text.includes(moved.id) && text.includes("exited 0"))).toBe(true)
          expect(ends.some((text) => text.includes(started.id) && text.includes("killed"))).toBe(true)
          const refused = yield* Effect.flip(runs.shell(SESSION, run, place, { command: "true", workdir: "/etc" }))
          expect(refused.message).toContain("home path")
        }),
      )
      expect(yield* filesUnder(home)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("a job runs in the box with its deadline and JOB_DRIP, and its end letter carries the note", () =>
    Effect.gen(function* () {
      const { place, boxes: root, home } = yield* scratch
      const { told, runs } = yield* notices
      yield* withBox(root, (boxes, boxDir) =>
        Effect.gen(function* () {
          const run = inBox(boxes, SESSION, patience)
          yield* Files.write(run, place, { path: ".keep", content: "" })
          const limits = { timeoutSeconds: 60, maxTimeoutSeconds: 120 }
          const started = yield* runs.job(SESSION, run, place, { command: "echo progress >> \"$JOB_DRIP\"; echo built", note: "check the build" }, limits)
          const id = textOf(started).split(" ")[1] ?? ""
          const waited = yield* runs.job(SESSION, run, place, { action: "wait", id, ms: 5_000 }, limits)
          expect(textOf(waited)).toContain("exited 0")
          expect(textOf(waited)).toContain("built")
          const fs = yield* FileSystem.FileSystem
          expect(yield* fs.readFileString(boxDir + "/.box/runs/" + id + "/drip")).toBe("progress\n")
          const late = yield* runs.job(SESSION, run, place, { command: "sleep 5", timeoutSeconds: 1 }, limits)
          const lateId = textOf(late).split(" ")[1] ?? ""
          const timedOut = yield* runs.job(SESSION, run, place, { action: "wait", id: lateId, ms: 5_000 }, limits)
          expect(textOf(timedOut)).toContain("timed out")
          const ends = [yield* Queue.take(told), yield* Queue.take(told)]
          expect(ends.some((text) => text.includes(id) && text.includes("Note: check the build"))).toBe(true)
        }),
      )
      expect(yield* filesUnder(home)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("a box not ready makes every tool wait or fail with its named reason, and a home path is refused by name", () =>
    Effect.gen(function* () {
      const { place, boxes: root, home } = yield* scratch
      const { runs } = yield* notices
      const { fake, boxes } = yield* supervised(root)
      yield* boxes.request(SESSION, { secrets: [] }, { held: true })
      const run: InBox = inBox(boxes, SESSION, { tries: 3, pause: Effect.void })
      const calls = [
        Files.read(run, place, { path: "a.txt" }),
        Files.write(run, place, { path: "a.txt", content: "x" }),
        Files.edit(run, place, { path: "a.txt", oldString: "x", newString: "y" }),
        Files.glob(run, place, { pattern: "*" }),
        Files.grep(run, place, { pattern: "x" }),
        runs.shell(SESSION, run, place, { command: "touch made-at-home" }),
        runs.job(SESSION, run, place, { command: "touch made-at-home" }, { timeoutSeconds: 1, maxTimeoutSeconds: 1 }),
      ]
      for (const call of calls) expect((yield* Effect.flip(call)).message).toMatch(/^box: box-not-ready: /)
      // Held: no box was made for it, and nothing ran anywhere.
      expect(fake.calls.filter((each) => each.op === "create" || each.op === "exec")).toEqual([])
      yield* boxes.admit(SESSION)
      yield* boxes.reconcile()
      const homePaths = ["/etc/passwd", "~/.ssh/config", "../outside.txt", place.directory + "/../escape.txt"]
      for (const path of homePaths) {
        expect((yield* Effect.flip(Files.read(run, place, { path }))).message).toContain("home path")
        expect((yield* Effect.flip(Files.write(run, place, { path, content: "x" }))).message).toContain("home path")
        expect((yield* Effect.flip(Files.edit(run, place, { path, oldString: "x", newString: "y" }))).message).toContain("home path")
        expect((yield* Effect.flip(Files.glob(run, place, { pattern: "*", path }))).message).toContain("home path")
        expect((yield* Effect.flip(Files.grep(run, place, { pattern: "x", path }))).message).toContain("home path")
        expect((yield* Effect.flip(runs.job(SESSION, run, place, { command: "true", cwd: path }, { timeoutSeconds: 1, maxTimeoutSeconds: 1 }))).message).toContain("home path")
      }
      yield* boxes.handBack(SESSION)
      expect((yield* Effect.flip(Files.read(run, place, { path: "a.txt" }))).message).toMatch(/^box: box-removing: /)
      expect(yield* filesUnder(home)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  )

  it.live("paths: the workspace and the unit map into the box and back; anything else is a home path", () =>
    Effect.sync(() => {
      const place: Place = { directory: "/home/w/ws", unit: "/home/w/unit" }
      expect(boxPath(place, "/home/w/ws/a/b.ts")).toEqual(Option.some("workspace/a/b.ts"))
      expect(boxPath(place, "a/./b/../c.ts")).toEqual(Option.some("workspace/a/c.ts"))
      expect(boxPath(place, "/home/w/unit/state.md")).toEqual(Option.some(".box/unit/state.md"))
      for (const path of ["/home/w/wsx/a", "/home/w/ws/../unit/x", "../x", "~/x", "/etc/hosts"]) expect(boxPath(place, path)).toEqual(Option.none())
      expect(homePath(place, "workspace/a/c.ts")).toBe("/home/w/ws/a/c.ts")
      expect(homePath(place, ".box/unit/state.md")).toBe("/home/w/unit/state.md")
    }),
  )
})

describe("job in a boxed child's cell", () => {
  it.effect("a boxed child whose agent has the shell gets job, routed into its box; one without the shell gets none", () =>
    Effect.sync(() => {
      // The roles' rules (scripts/agents.ts): everything denied, then the shell allowed; job is never named.
      expect(jobRules(PERMISSIONS)).toEqual([{ action: "job", resource: "*", effect: "allow" }])
      expect(jobRules([...PERMISSIONS, { action: "shell", resource: "*", effect: "deny" }])).toEqual([])
      expect(jobRules([{ action: "*", resource: "*", effect: "allow" }])).toEqual([{ action: "job", resource: "*", effect: "allow" }])
      // A rule for one command is not the shell: it does not count.
      expect(jobRules([{ action: "*", resource: "*", effect: "deny" }, { action: "shell", resource: "git *", effect: "allow" }])).toEqual([])
      expect(jobRules([])).toEqual([])
    }),
  )
})
