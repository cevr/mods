// A changes review across a server outage, on real OpenCode: the session asks
// for a review of a patch file (`leaf_review_changes {"source":{"kind":"patch",
// "path":"fix.patch"}}`), is acknowledged and ends its turn; then the OpenCode
// server stops, and while none runs the owner's terminal opens the review and
// fake Leaf requests changes (the result lands with no server to see it). The
// plugin is given no spool: it finds its own from the user's state folder
// (XDG_STATE_HOME), and so does the launcher, from its terminal's environment.
// Before that, a launcher and a plugin spool for an unrelated HOME find
// nothing of the review. A server starts again and a client opens it at
// ANOTHER directory (not the project): that location's plugin finds the result
// and the verdict reaches the asking session, in the project, once, waking it
// ("Got changes requested"). No client opens the project after the restart.
// Run: OPENCODE_DRIVE_DB=<out>/opencode.db SCENARIO_OUT=<out> bunx opencode-drive start --name leaf-review-restart --dev <opencode checkout> --script scenarios/leaf-review-restart.ts
// (manual launch: the script starts and stops the server itself.) OPENCODE_DRIVE_DB must name a file: Drive's
// default database is in memory, so a restarted server would have no session.
//
// It writes, under SCENARIO_OUT, `leaf-review-restart.json` (the review id, the launcher's exit, the argv Leaf ran
// with, the letters and replies the session holds after the restart), `leaf-review-restart-transcripts.json`, and
// `leaf-review-restart-timeout.txt` when a wait times out.
import * as BunServices from "@effect/platform-bun/BunServices"
import { Config, Effect, FileSystem, Option, Schedule, Schema, Stream } from "effect"
import { defineScript, Llm } from "opencode-drive"

/** The terminal's run of the launcher, as cmd/leaf/drive.ts exports it. */
interface Terminal {
  readonly owner: (id: string, env: Readonly<Record<string, string>>) => Promise<number>
  readonly spoolSees: (id: string, env: Readonly<Record<string, string>>) => Promise<{ readonly staged: boolean; readonly result: string }>
}

/** What the test reads back. */
export const RestartResult = Schema.Struct({
  id: Schema.String,
  code: Schema.Number,
  argv: Schema.Array(Schema.String),
  deliveries: Schema.Number,
  outcome: Schema.Boolean,
  replied: Schema.Boolean,
  /** What a launcher and a plugin spool for an unrelated HOME found of the review. */
  unrelated: Schema.Struct({ code: Schema.Number, staged: Schema.Boolean, result: Schema.String }),
  /** The directory the client opened after the restart, and the asking session's. */
  /** Whether a letter arrived after the restart before any client asked for a location. */
  beforeOpen: Schema.Boolean,
  opened: Schema.String,
  sessionDirectory: Schema.String,
})

const root = process.cwd()
/** Where the run writes (SCENARIO_OUT), and the files under it: fake Leaf, and the argv Leaf ran with. */
const place = Effect.gen(function* () {
  const out = yield* Config.String("SCENARIO_OUT").pipe(Config.withDefault("out"))
  return { out, leaf: `${out}/leaf`, argv: `${out}/leaf-argv` }
})
const Json = Schema.fromJsonString(Schema.Unknown)
const encode = Schema.encodeSync(Json)

const leafScript = (argv: string) => `#!/bin/sh\n[ "$1" = version ] || export FAKE_LEAF=request_changes FAKE_LEAF_ARGV='${argv}'\nexec '${root}/tests/leaf-review/fake-leaf.sh' "$@"\n`

const PATCH = ["diff --git a/notes.md b/notes.md", "--- a/notes.md", "+++ b/notes.md", "@@ -1 +1 @@", "-# Plan", "+# Plan, fixed", ""].join("\n")

const say = (text: string) => Stream.make(Llm.text(text), Llm.finish())

export default defineScript({
  launch: "manual",
  config: { autoupdate: false, username: "Demo" },
  // Before OpenCode starts: fake Leaf in place, and the plugin pointed at it; its spool is its own (the state folder's).
  setup: ({ config }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { out, leaf, argv } = yield* place
      yield* fs.makeDirectory(out, { recursive: true })
      yield* fs.writeFileString(leaf, leafScript(argv))
      yield* fs.chmod(leaf, 0o700)
      Object.assign(config, { plugins: [{ package: `${root}/cmd/leaf`, options: { leaf, git: "/usr/bin/git", launcher: `${root}/cmd/leaf/open.ts`, intervalMs: 300 } }] })
    }).pipe(Effect.provide(BunServices.layer)),
  tuiConfig: { animations: false, tabs: { mode: "off" } },
  tui: { viewport: { cols: 150, rows: 50 } },
  project: { git: true, files: { "notes.md": "# Plan\n", "fix.patch": PATCH } },
  run: ({ server, tuis, llm, environment }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { out, argv } = yield* place
      // The server's state folder (Drive gives it one under its artifacts): the user's, where the spool lives.
      const state = yield* Effect.fromOption(Option.fromUndefinedOr(environment["XDG_STATE_HOME"]))
      const spool = `${state}/opencode/leaf-review`
      const search = yield* Config.String("PATH")
      yield* llm.title(() => Effect.succeed("Leaf restart"))
      yield* llm.serve((request) => {
        const s = encode(request)
        if (s.includes("changes requested")) return say("Got changes requested")
        if (s.includes("call_changes")) return say("Waiting for the verdict.")
        return Stream.make(Llm.toolCall({ index: 0, id: "call_changes", name: "leaf_review_changes", input: { source: { kind: "patch", path: "fix.patch" } } }), Llm.finish("tool-calls"))
      })
      const until = <A>(probe: Effect.Effect<A, unknown>, ready: (value: A) => boolean, what: string) =>
        probe.pipe(
          Effect.filterOrFail(ready, () => "pending"),
          Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 300 }),
          Effect.tapError(() => fs.writeFileString(`${out}/leaf-review-restart-timeout.txt`, what).pipe(Effect.ignore)),
        )

      const before = yield* server.launch()
      const tui = yield* tuis.launch("before")
      yield* tui.ui.submit("leaf-changes: review fix.patch")
      const roots = before.session.list().pipe(Effect.map((page) => page.data.filter((session) => Option.isNone(Option.fromUndefinedOr(session.parentID))).map((session) => session.id)))
      const sessionID = yield* Effect.fromOption(Option.fromUndefinedOr((yield* until(roots, (ids) => ids.length > 0, "no session"))[0]))
      const said = (opencode: typeof before, words: string) =>
        opencode.session.context({ sessionID }).pipe(Effect.map((messages) => encode(messages).includes(words)))
      yield* until(said(before, "Waiting for the verdict."), Boolean, "no acknowledgment")
      yield* tui.close()
      yield* server.kill()

      // No server: the owner opens the review and Leaf writes its verdict.
      const [id = ""] = yield* fs.readDirectory(`${spool}/reviews`)
      const { owner, spoolSees } = yield* Effect.promise((): Promise<Terminal> => import(`${root}/cmd/leaf/drive.ts`))
      // Another user's HOME (its own state folder): its launcher finds no review, and a plugin spool there holds none.
      const other = { HOME: `${out}/other-home`, XDG_STATE_HOME: `${out}/other-home/.local/state`, PATH: search }
      const otherCode = yield* Effect.promise(() => owner(id, other))
      const seen = yield* Effect.promise(() => spoolSees(id, other))
      // The owner's terminal: the launcher finds the spool from its own state folder.
      const code = yield* Effect.promise(() => owner(id, { HOME: out, XDG_STATE_HOME: state, PATH: search }))

      const after = yield* server.launch()
      // First no client asks for any location: the session is watched for three seconds (ten of the plugin's passes),
      // and no letter comes, since no plugin runs. (An absence: a window of reads, stopping early at a letter.)
      const beforeOpen = yield* said(after, `Leaf review ${id} ·`).pipe(Effect.repeat({ schedule: Schedule.spaced("100 millis"), times: 30, until: Boolean }))
      // A client opens the new server at another directory, not the project: the server loads that location's plugins
      // (the fork loads a location on its first request), and Leaf's finds the result in the user's spool.
      const elsewhere = `${out}/elsewhere`
      yield* fs.makeDirectory(elsewhere, { recursive: true })
      const opened = yield* after.plugin.list({ location: { directory: elsewhere } }).pipe(Effect.map((answer) => answer.location.directory))
      yield* until(said(after, "Got changes requested"), Boolean, "no verdict after the restart")
      const sessionDirectory = yield* after.session.get({ sessionID }).pipe(Effect.map((session) => session.location.directory))
      const messages = yield* after.session.context({ sessionID })
      const text = encode(messages)
      yield* fs.writeFileString(`${out}/leaf-review-restart-transcripts.json`, text)
      const ran = (yield* fs.readFileString(argv)).split("\n")
      yield* fs.writeFileString(
        `${out}/leaf-review-restart.json`,
        Schema.encodeSync(Schema.fromJsonString(RestartResult))({ id, code, argv: ran, deliveries: text.split(`"reviewId":"${id}"`).length - 1, outcome: text.includes(`Leaf review ${id} · changes requested`), replied: text.includes("Got changes requested"), unrelated: { code: otherCode, ...seen }, beforeOpen, opened, sessionDirectory }),
      )
    }).pipe(Effect.provide(BunServices.layer)),
})
