// An agy worker started with box (cmd/box): its loop stays here (its sign-in is here), its hands are in its box. Its
// conversation is opened on its box workspace (the folder its cell's worker runs in, so the paths it sees are the
// box's), its own file system and terminal requests to this client are refused by name, never served here, and a
// worker whose box cannot say its workspace never starts agy. Without box nothing changes. Over the fake agy
// (scenarios/fake-agy.ts: SAY-CWD, ASK-CLIENT-HANDS), its real process and the plugin's bridge.
import { describe, expect } from "bun:test"
import { Context, Effect, Exit, FileSystem, Layer, Option, Path, Ref } from "effect"
import { KNOWLTON } from "@dotfiles/decider/sabbath"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { writeHome } from "../filesystem/home.ts"
import * as FilesystemLogins from "../filesystem/logins.ts"
import { around, makeSeen } from "../memory/doubles.ts"
import * as Model from "../model.ts"
import { SessionFailed, Sessions, Spool } from "../service.ts"
import * as ProcessAgents from "./agents.ts"
import * as ProcessSpool from "./spool.ts"

const BOXED = "ses_boxed"
const PLAIN = "ses_plain"
const UNREADY = "ses_unready"
/** The workspace the box says it has: a path of the box, not of this host. */
const BOX_WORKSPACE = "/nonexistent/loop-probe-x/box-home/workspace"
const BOX_REFUSED = "box: create-failed: instabox refused to make its box; it never runs on the home host"

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "acp-agent-boxed-" }))
  const bridge = yield* path.fromFileUrl(new URL("../../../cmd/acp-agent/bridge.ts", import.meta.url))
  const paths = { spool: path.join(dir, "spool"), bridge, logins: path.join(dir, "logins"), usage: path.join(dir, "usage") }
  yield* fs.makeDirectory(path.join(paths.logins, "main", ".gemini", "antigravity-cli"), { recursive: true })
  yield* fs.writeFileString(path.join(paths.logins, "main", ".gemini", "antigravity-cli", "fake-agy-signed-in"), "")
  return { dir, paths }
})

/** The workers over the fake agy, their sessions the doubles' with a placer: BOXED in a box, UNREADY's box refused. */
const instance = (paths: { readonly spool: string; readonly bridge: string; readonly logins: string; readonly usage: string }, env: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const fake = yield* path.fromFileUrl(new URL("../../../scenarios/fake-agy.ts", import.meta.url))
    const seen = yield* makeSeen
    const doubles = around(seen)
    const base = Context.get(yield* Layer.build(doubles), Sessions)
    const placed = (sessionID: string) => {
      if (sessionID === BOXED) return Effect.succeed(Option.some(BOX_WORKSPACE))
      if (sessionID === UNREADY) return Effect.fail(new SessionFailed({ message: BOX_REFUSED }))
      return Effect.succeed(Option.none<string>())
    }
    const sessions = Layer.succeed(Sessions, Sessions.of({ ...base, placed }))
    const agents = ProcessAgents.layer({ argv: ["bun", fake], prepare: (geminiDir) => Effect.orDie(writeHome(paths, geminiDir, "bun", "You are a test worker.")), env })
    const externals = Layer.mergeAll(agents, ProcessSpool.layer(paths.spool)).pipe(Layer.provideMerge(Layer.merge(doubles, sessions)))
    const services = yield* Layer.build(Layer.provideMerge(Model.layer({ place: KNOWLTON }), Layer.merge(externals, FilesystemLogins.layer(paths.logins))))
    const workers = Context.get(services, Model.Workers)
    yield* Context.get(services, Spool).serve(workers.owns, workers.answer)
    return { workers, seen }
  })

const said = (workers: typeof Model.Workers.Service, sessionID: string, prompt: string) =>
  Effect.gen(function* () {
    const written = yield* Ref.make<ReadonlyArray<string>>([])
    const exit = yield* Effect.exit(workers.turn({ model: Option.none(), sessionID, prompt, text: (delta) => Ref.update(written, (all) => [...all, delta]), hold: () => Effect.void }))
    yield* workers.release(sessionID)
    return { exit, text: (yield* Ref.get(written)).join("") }
  })

describe("an agy worker in a box", () => {
  platformTest(
    "its conversation is on its box workspace, and agy's file system and terminal requests are refused by name, never served here",
    Effect.gen(function* () {
      const { dir, paths } = yield* scratch
      const { workers, seen } = yield* instance(paths)
      yield* Ref.set(seen.lane, dir)
      const boxed = yield* said(workers, BOXED, "SAY-CWD ASK-CLIENT-HANDS")
      expect(Exit.isSuccess(boxed.exit)).toBe(true)
      const lines = boxed.text.split("\n")
      expect(lines).toContain("cwd=" + BOX_WORKSPACE)
      for (const method of ["fs/read_text_file", "fs/write_text_file", "terminal/create"]) {
        const line = lines.find((one) => one.startsWith(method + "=")) ?? ""
        expect(line).toBe(method + "=" + ProcessAgents.boxedHandsRefusal(method))
      }
      // Without box nothing changes: its own folder, and the client's old words for a method it does not offer.
      const plain = yield* said(workers, PLAIN, "SAY-CWD ASK-CLIENT-HANDS")
      expect(plain.text.split("\n")).toEqual(["cwd=" + dir, "fs/read_text_file=This client offers no such method.", "fs/write_text_file=This client offers no such method.", "terminal/create=This client offers no such method."])
    }),
    hangGuard("process-fixture"),
  )

  platformTest(
    "a worker whose box cannot say its workspace never starts agy: the turn fails with the box's words",
    Effect.gen(function* () {
      const { dir, paths } = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const log = dir + "/fake-agy.log"
      const { workers, seen } = yield* instance(paths, { FAKE_AGY_LOG: log })
      yield* Ref.set(seen.lane, dir)
      const unready = yield* said(workers, UNREADY, "SAY-CWD")
      expect(Exit.isFailure(unready.exit)).toBe(true)
      expect(Exit.match(unready.exit, { onFailure: String, onSuccess: () => "" })).toContain(BOX_REFUSED)
      expect(unready.text).not.toContain("cwd=")
      // No agy started for it: the fake logs every start.
      expect(yield* fs.exists(log)).toBe(false)
      // The same instance starts a boxed one that can: the log then has its start (the probe above is not vacuous).
      expect(Exit.isSuccess((yield* said(workers, BOXED, "SAY-CWD")).exit)).toBe(true)
      expect(yield* fs.exists(log)).toBe(true)
    }),
    hangGuard("process-fixture"),
  )
})