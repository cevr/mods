/**
 * The box mod as an OpenCode server plugin: a subagent started with "box" keeps its loop at home and runs its tools in
 * its own instabox box (mods/box/README.md, "Routing a boxed subagent's tools"). The composition root.
 *
 * - The subagent tool takes "box" (as cmd/cache/lever.ts adds "cacheLifetime"): the home checkout the box gets at its
 *   branch head, the unit directory whose files go in and come home, a snapshot or template, a size and Secret NAMES.
 *   Without it nothing changes. The child's place is kept in its session metadata ("box"); its session denies the
 *   kernel and the home-only tools (mods/box/route.ts DENIED), so the host offers it its usual tools.
 * - The start asks for its box as held, and the box is admitted once the tool's answer says the child runs: a start
 *   the host answers held has no box (HeldStartsHoldNoBox, mods/box/supervisor.ts) until the child runs (the pool
 *   admitted it), which its first call shows: that call admits it.
 * - shell, read, write, edit, glob, grep and job run through Boxes.tool in the child's own box (mods/box/files.ts,
 *   runs.ts); a call while the box is not ready waits (each pause runs the supervisor's reconcile) or fails with the
 *   box's named reason. Every other tool a boxed child calls is refused unless it only talks to the home server
 *   (mods/box/route.ts HOME_SERVER), and so is a routed tool whose execute is not this plugin's: no home fallback.
 * - The child's turn ends with nothing running (it handed back): its box's branch and unit files come home and the box
 *   is removed (mods/box/carry.ts); a deleted child's box is removed, an archived one's cancelled.
 */
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Cause, Config, Context, Effect, FileSystem, Layer, Option, Path, Predicate, Schema, Scope, Stream } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { carry, setupTimeoutOf } from "@dotfiles/opencode-box/carry"
import { cliInstabox } from "@dotfiles/opencode-box/cli/instabox"
import { fileOf, make as fileRecord } from "@dotfiles/opencode-box/filestore/record"
import * as Files from "@dotfiles/opencode-box/files"
import { secretName, type SessionID } from "@dotfiles/opencode-box/instabox"
import { type Place, rootOf } from "@dotfiles/opencode-box/place"
import { runner, type Run } from "@dotfiles/opencode-box/process/run"
import { sha256Hex } from "@dotfiles/opencode-box/sha256"
import { type Answer, BoxToolRefused, boxedRefusal, channelIn, DENIED, type InBox, inBox, jobRules, OFFERED, type Patience, ROUTED, ROUTED_MARK, type RoutedTool, type Rule } from "@dotfiles/opencode-box/route"
import { makeRuns, type Runs } from "@dotfiles/opencode-box/runs"
import { type BoxConfig, BoxFailed, Boxes, type BoxesService } from "@dotfiles/opencode-box/service"
import { BOX_KEPT, BOX_KERNEL, buildBundle, INSTALL, NO_BUN, PROBE, type Probed, probedOf, PROGRAMS as WORKER_PROGRAMS, type WorkerBundle } from "@dotfiles/opencode-box/worker"
import { type PlaceAnswer, PlaceAsk, tunnelled, WORKER_PLACE, type WorkspaceAnswer, WorkspaceAsk } from "../../mods/kernel/worker/place.ts"
import { layer as supervisor } from "@dotfiles/opencode-box/supervisor"
import { DEFAULT_JOB_TIMEOUT_SECONDS, MAX_JOB_TIMEOUT_SECONDS } from "@dotfiles/opencode-wake/job"

/** The host's subagent tool, and the session metadata key a boxed child's place is kept under. */
const SUBAGENT = "subagent"
export const BOX_KEY = "box"

/** What the plugin runs on: the supervisor, git at home, whether the record has work, and how long a call waits. */
export interface Externals {
  readonly boxes: BoxesService
  readonly home: Run
  readonly busy: Effect.Effect<boolean>
  readonly patience: (boxes: BoxesService) => Patience
  /** The kernel worker bundle this home carries into a box (mods/box/worker.ts), built once; none: it carries none. */
  readonly bundle?: Effect.Effect<WorkerBundle, BoxFailed>
}

export const BoxAsk = Schema.Struct({
  workspace: Schema.String.annotate({ description: "The absolute home checkout the box gets, at its current branch head; its commits come home onto that branch at hand-back." }),
  unit: Schema.optionalKey(Schema.String).annotate({ description: "An absolute home directory (the unit's) whose files go into the box and come home at hand-back." }),
  snapshot: Schema.optionalKey(Schema.String),
  template: Schema.optionalKey(Schema.String),
  vcpus: Schema.optionalKey(Schema.Number),
  memMib: Schema.optionalKey(Schema.Number),
  repo: Schema.optionalKey(Schema.String).annotate({
    description:
      "Path in the box (relative to its home) of an existing clone of the repository from the snapshot or template; the carry in then sends only the commits the box lacks and checks out the branch head in the workspace.",
  }),
  setup: Schema.optionalKey(Schema.String).annotate({
    description:
      "A shell command run once in the box workspace after the carry in and before the child's first tool call; its output is kept in .box/setup.log, and a non-zero exit fails the start with the last lines as the reason.",
  }),
  setupTimeoutSeconds: Schema.optionalKey(Schema.Number).annotate({
    description:
      "The setup command's time limit in seconds: 300 by default, an integer from 1 to 3600 (the maximum); a value outside 1..3600 refuses the start with a named reason before any box is made, and a timeout names the limit that applied.",
  }),
  diskGb: Schema.optionalKey(Schema.Number).annotate({ description: "The box's root disk in GiB, applied with instabox resize --disk before the carry in." }),
  secrets: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ description: "instabox Secret NAMES (GH_TOKEN), never values." }),
})
type BoxAsk = typeof BoxAsk.Type

export const BoxField = Schema.optionalKey(BoxAsk).annotate({
  description:
    "Run the subagent's tools in its own instabox box: its loop stays here, its shell, file and job tools run in the box on a clone of the workspace's branch. Options: workspace, unit, snapshot, template, vcpus, memMib, secrets (Secret names only), repo (path in the box of an existing snapshot clone of the repository; only the missing commits are carried in), setup (a shell command run once in the workspace after the carry in, output in .box/setup.log), setupTimeoutSeconds (setup time limit in seconds, default 300, 1..3600), diskGb (root disk GiB, resized before the carry). Leave it out to run them here.",
})

const decodeAsked = Schema.decodeUnknownOption(Schema.Struct({ box: BoxAsk }))
const decodeChild = Schema.decodeUnknownOption(Schema.Struct({ sessionID: Schema.String }))
const decodeHeld = Schema.decodeUnknownOption(Schema.Struct({ status: Schema.Literal("held") }))
const PlaceSchema = Schema.Struct({ directory: Schema.String, unit: Schema.optionalKey(Schema.String) })
const decodePlace = Schema.decodeUnknownOption(Schema.Struct({ [BOX_KEY]: PlaceSchema }))
const HostSessionID = Schema.String.check(Schema.isStartingWith("ses")).pipe(Schema.brand("SessionID"))
const decodeSessionID = Schema.decodeUnknownEffect(HostSessionID)

/** A tool's input that is a struct schema (the host's subagent input is one), which fields can be added to. */
const isStruct = (input: Tool.Info["input"]): input is Schema.Struct<{ readonly [field: string]: Schema.Codec<unknown, unknown> }> =>
  Schema.isSchema(input) && "mapFields" in input && "fields" in input

const withBox = (input: Tool.Info["input"]): Tool.Info["input"] => {
  if (isStruct(input)) return input.mapFields((fields) => ({ ...fields, box: BoxField }))
  return input
}


const Action = Schema.optionalKey(Schema.Literals(["run", "check", "wait", "kill", "list"]))
const ShellInput = Schema.Struct({
  action: Action,
  command: Schema.optionalKey(Schema.String),
  workdir: Schema.optionalKey(Schema.String),
  timeout: Schema.optionalKey(Schema.Number),
  description: Schema.optionalKey(Schema.String),
  background: Schema.optionalKey(Schema.Boolean),
  detached: Schema.optionalKey(Schema.Boolean),
  id: Schema.optionalKey(Schema.String),
  ms: Schema.optionalKey(Schema.Number),
  offset: Schema.optionalKey(Schema.Number),
  lines: Schema.optionalKey(Schema.Number),
})
const JobInput = Schema.Struct({
  action: Action,
  command: Schema.optionalKey(Schema.String),
  cwd: Schema.optionalKey(Schema.String),
  note: Schema.optionalKey(Schema.String),
  timeoutSeconds: Schema.optionalKey(Schema.Number),
  id: Schema.optionalKey(Schema.String),
  ms: Schema.optionalKey(Schema.Number),
})
const ReadInput = Schema.Struct({ path: Schema.String, offset: Schema.optionalKey(Schema.Number), limit: Schema.optionalKey(Schema.Number) })
const WriteInput = Schema.Struct({ path: Schema.String, content: Schema.String })
const EditInput = Schema.Struct({ path: Schema.String, oldString: Schema.String, newString: Schema.String, replaceAll: Schema.optionalKey(Schema.Boolean) })
const GlobInput = Schema.Struct({ pattern: Schema.String, path: Schema.optionalKey(Schema.String), hidden: Schema.optionalKey(Schema.Boolean), limit: Schema.optionalKey(Schema.Number) })
const GrepInput = Schema.Struct({
  pattern: Schema.String,
  path: Schema.optionalKey(Schema.String),
  include: Schema.optionalKey(Schema.String),
  literal: Schema.optionalKey(Schema.Boolean),
  caseSensitive: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(Schema.Number),
})

/** A tool's input as the host hands it to execute (decoded against that tool's own schema already). */
type ToolInput = Parameters<Tool.Info["execute"]>[0]

const decoded = <A>(schema: Schema.Decoder<A>, input: ToolInput, tool: string) =>
  Effect.mapError(Schema.decodeUnknownEffect(schema)(input), (error) => new BoxToolRefused({ message: `${tool}: ${error.message}` }))

/** One routed call of a boxed session, in its box. */
export const routeCall = (runs: Runs, run: InBox, session: SessionID, place: Place, tool: RoutedTool, input: ToolInput): Effect.Effect<Answer, BoxToolRefused> => {
  if (tool === "shell") return Effect.flatMap(decoded(ShellInput, input, tool), (given) => runs.shell(session, run, place, given))
  if (tool === "job")
    return Effect.flatMap(decoded(JobInput, input, tool), (given) => runs.job(session, run, place, given, { timeoutSeconds: DEFAULT_JOB_TIMEOUT_SECONDS, maxTimeoutSeconds: MAX_JOB_TIMEOUT_SECONDS }))
  if (tool === "read") return Effect.flatMap(decoded(ReadInput, input, tool), (given) => Files.read(run, place, given))
  if (tool === "write") return Effect.flatMap(decoded(WriteInput, input, tool), (given) => Files.write(run, place, given))
  if (tool === "edit") return Effect.flatMap(decoded(EditInput, input, tool), (given) => Files.edit(run, place, given))
  if (tool === "glob") return Effect.flatMap(decoded(GlobInput, input, tool), (given) => Files.glob(run, place, given))
  return Effect.flatMap(decoded(GrepInput, input, tool), (given) => Files.grep(run, place, given))
}

/**
 * The rules a boxed child's session adds after its agent's: every DENIED tool denied (the kernel and Code Mode's execute
 * first, so the host offers the direct tools, which are routed), and OFFERED (glob, grep) allowed, to run in its box.
 */
export const BOX_RULES = [
  ...DENIED.map((action) => ({ action, resource: "*", effect: "deny" as const })),
  ...OFFERED.map((action) => ({ action, resource: "*", effect: "allow" as const })),
]

const textOf = (bytes: Uint8Array) => new TextDecoder().decode(bytes).trim()

/** The workspace the start names, read at home: its branch and head. */
const workspaceOf = (home: Run, asked: BoxAsk) =>
  Effect.gen(function* () {
    const branch = yield* home(asked.workspace, ["git", "symbolic-ref", "--short", "HEAD"])
    const head = yield* home(asked.workspace, ["git", "rev-parse", "HEAD"])
    if (branch.exitCode !== 0 || head.exitCode !== 0) return yield* new Tool.Error({ message: `box: ${asked.workspace} is not a git checkout on a branch` })
    return { directory: asked.workspace, branch: textOf(branch.stdout), head: textOf(head.stdout), ...Option.match(Option.fromUndefinedOr(asked.unit), { onNone: () => ({}), onSome: (unit) => ({ unit }) }) }
  }).pipe(Effect.catchTag("BoxFailed", (error) => Effect.fail(new Tool.Error({ message: `box: ${error.reason}` }))))

const SECRET_WORDS = "box: secrets are instabox Secret NAMES ([A-Z][A-Z0-9_]*), never values"

/** The box a start asks for, as the supervisor takes it; a Secret value in place of a name is refused. */
export const configOf = (home: Run, asked: BoxAsk) =>
  Effect.gen(function* () {
    const secrets = yield* Effect.try({ try: () => Option.getOrElse(Option.fromUndefinedOr(asked.secrets), () => []).map(secretName), catch: () => new Tool.Error({ message: SECRET_WORDS }) })
    yield* Effect.mapError(setupTimeoutOf(asked.setupTimeoutSeconds), (error) => new Tool.Error({ message: `box: ${error.reason}` }))
    const workspace = yield* workspaceOf(home, asked)
    const config: BoxConfig = {
      snapshot: asked.snapshot,
      template: asked.template,
      vcpus: asked.vcpus,
      memMib: asked.memMib,
      repo: asked.repo,
      setup: asked.setup,
      setupTimeoutSeconds: asked.setupTimeoutSeconds,
      diskGb: asked.diskGb,
      secrets,
      workspace,
    }
    return config
  })


/** What the plugin needs of the host's sessions: a session's place, boxing a child, telling a session something. */
export interface Sessions {
  /**
   * The registry's tool of that name, as the host runs it (its execute), or none. The guard reads this, never the
   * call's own info: the host gives execute.before a tool's info only for a tool the request offers directly.
   */
  readonly registered: (tool: string) => Effect.Effect<Option.Option<{ readonly execute: Tool.Info["execute"] }>>
  /** The place kept in a session's metadata: Some for a boxed child, None for any other session. */
  readonly placeOf: (session: string) => Effect.Effect<Option.Option<Place>>
  /** Keep the child's place in its metadata and make its session deny DENIED (the kernel first). */
  readonly box: (session: string, place: Place) => Effect.Effect<void, Tool.Error>
  /** A queued notice that wakes the session (a background command or a job ended). */
  readonly notify: (session: string, text: string) => Effect.Effect<void>
  /** Whether the host no longer has the session (deleted): true only when it says it is not found. */
  readonly gone: (session: string) => Effect.Effect<boolean>
}

/** What execute.before tells of a call: the tool it runs as (after any rename) and its session. */
export interface Call {
  readonly tool: string
  readonly sessionID: string
}

/** The plugin's handlers over the host's sessions and the externals: everything but the host's registration. */
export const wire = Effect.fnUntraced(function* (sessions: Sessions, externals: Externals) {
  const { boxes, home, patience } = externals
  const scope = yield* Effect.scope
  const runs = yield* makeRuns({ notify: sessions.notify, fork: (work) => Effect.asVoid(Effect.forkIn(work, scope)) })
  /** A session's place, read once; a child this process boxed is known at once. */
  const places = new Map<string, Option.Option<Place>>()
  const stepped = new Set<string>()
  const placeOf = (session: string) =>
    Option.match(Option.fromUndefinedOr(places.get(session)), {
      onSome: Effect.succeed,
      onNone: () => Effect.tap(sessions.placeOf(session), (place) => Effect.sync(() => places.set(session, place))),
    })

  /** The child becomes boxed: its place kept, its session denying the kernel, its box asked for (held until it runs). */
  const boxed = (child: string, config: BoxConfig) =>
    Effect.gen(function* () {
      if (Option.isSome(Option.flatten(Option.fromUndefinedOr(places.get(child))))) return
      for (const workspace of Option.toArray(Option.fromUndefinedOr(config.workspace))) {
        const place: Place = { directory: workspace.directory, ...Option.match(Option.fromUndefinedOr(workspace.unit), { onNone: () => ({}), onSome: (unit) => ({ unit }) }) }
        places.set(child, Option.some(place))
        yield* sessions.box(child, place)
        yield* Effect.mapError(boxes.request(child, config, { held: true }), (error) => new Tool.Error({ message: `box: could not ask for a box for ${child}: ${error._tag}` }))
      }
    })

  /** The subagent tool with "box": the child is boxed from the progress that names it, admitted once it runs. */
  const start = (execute: Tool.Info["execute"]): Tool.Info["execute"] => (input, context) =>
    Option.match(decodeAsked(input), {
      onNone: () => execute(input, context),
      onSome: (asked) =>
        Effect.gen(function* () {
          const config = yield* configOf(home, asked.box)
          const claim = (update: Parameters<Tool.Context["progress"]>[0] | Tool.Result["output"]) =>
            Option.match(decodeChild(update), { onNone: () => Effect.void, onSome: ({ sessionID }) => boxed(sessionID, config) })
          const progress: typeof context.progress = (update) => Effect.andThen(Effect.ignore(claim(update)), context.progress(update))
          const result = yield* execute(input, { ...context, progress })
          yield* claim(result.output)
          const child = decodeChild(result.output)
          // HeldStartsHoldNoBox: a start the host answered held keeps its box request held; one that runs is admitted.
          if (Option.isSome(child) && Option.isNone(decodeHeld(result.output))) {
            yield* Effect.mapError(boxes.admit(child.value.sessionID), (error) => new Tool.Error({ message: `box: ${error._tag}` }))
            // The box is made in the background: the start answers now, and the child's first call waits for its box.
            yield* Effect.forkDetach(Effect.ignore(boxes.reconcile()))
          }
          return result
        }),
    })

  /**
   * A routed tool: a boxed session's call runs in its box; any other session's runs the tool's own execute. Nothing the
   * host hung on that execute is copied: the host would call a copied phase of it straight, past the box.
   */
  const routed =
    (tool: RoutedTool, execute: Tool.Info["execute"]): Tool.Info["execute"] =>
      (input: ToolInput, context: Tool.Context) =>
        Effect.flatMap(placeOf(context.sessionID), (place) =>
          Option.match(place, {
            onNone: () => execute(input, context),
            onSome: (found) =>
              Effect.flatMap(seen(context.sessionID, found), (where) => routeCall(runs, inBox(boxes, context.sessionID, patience(boxes)), context.sessionID, where, tool, input)).pipe(
                // An answer's output only when it has one: a tool without an output schema (job) must not declare it.
                Effect.map((answer) =>
                  Option.match(Option.fromUndefinedOr(answer.output), {
                    onNone: () => ({ content: answer.content }),
                    onSome: (output) => ({ output, content: answer.content }),
                  }),
                ),
                Effect.mapError((refused) => new Tool.Error({ message: refused.message })),
              ),
          }),
        )

  /**
   * NoBoxlessRun at the registry (execute.before): a boxed child's call to a tool that is neither routed nor
   * home-server-only is refused, and so is a routed one whose REGISTERED execute is not this plugin's (a plugin that
   * replaced it after this one: a home fallback) or that the registry does not hold. The registry is read by the
   * call's tool name; the call's own info is not, since the host gives it only for a tool the request offers directly.
   */
  const guard = (call: Call): Effect.Effect<void, Tool.Error> =>
    Effect.flatMap(placeOf(call.sessionID), (place) => {
      if (Option.isNone(place)) return Effect.void
      return Effect.flatMap(sessions.registered(call.tool), (registered) =>
        Option.match(boxedRefusal(call.tool, Option.map(registered, (info) => info.execute)), {
          onNone: () => Effect.void,
          onSome: (message) => Effect.fail(new Tool.Error({ message })),
        }),
      )
    })

  /** What each boxed session's box said of itself (worker.ts PROBE), read once. */
  const probed = new Map<string, Probed>()
  const probe = (session: string): Effect.Effect<Probed, BoxToolRefused> =>
    Option.match(Option.fromUndefinedOr(probed.get(session)), {
      onSome: Effect.succeed,
      onNone: () =>
        // A call from a boxed child is the proof it runs: a start the host held (the pool held it) is admitted now, so
        // the start's queue and the loop's pass make its box (the call never creates it: BoxPerSubagent.tla Admit).
        Effect.andThen(Effect.ignore(boxes.admit(session)), inBox(boxes, session, patience(boxes))({ tool: "shell", argv: ["sh", "-c", PROBE] })).pipe(
          Effect.flatMap((ran) =>
            Option.match(probedOf(ran.stdout), {
              onNone: () => Effect.fail(new BoxToolRefused({ message: `box: the box did not say its home (exit ${ran.exitCode})` })),
              onSome: (said) => Effect.sync(() => (probed.set(session, said), said)),
            }),
          ),
        ),
    })

  /**
   * A boxed session's place as its code sees it: with the box's home, so a path it is given is the box's, absolute, and
   * opens where its kernel worker runs. A box that cannot say its home yet leaves the home-shaped paths (the call itself
   * waits for the box or fails by name).
   */
  const seen = (session: string, place: Place): Effect.Effect<Place> =>
    probe(session).pipe(
      Effect.map((said): Place => ({ ...place, boxHome: said.home })),
      Effect.orElseSucceed(() => place),
    )

  /** The box's workspace, absolute in the box, and the worker version it has (after carrying this home's in). */
  const ready = (session: string, place: Place, bundle: Effect.Effect<WorkerBundle, BoxFailed>) =>
    Effect.gen(function* () {
      const said = yield* probe(session)
      const bun = yield* Option.match(said.bun, { onNone: () => Effect.fail(new BoxToolRefused({ message: NO_BUN })), onSome: Effect.succeed })
      const carried = yield* Effect.mapError(bundle, (error) => new BoxToolRefused({ message: `box: could not build the kernel worker to carry in: ${error.reason}` }))
      if (!Option.contains(said.version, carried.version)) {
        const installed = yield* inBox(boxes, session, patience(boxes))({ tool: "shell", argv: ["sh", "-c", INSTALL, "install", carried.version, bun], stdin: carried.archive })
        if (installed.exitCode !== 0) return yield* new BoxToolRefused({ message: `box: could not carry the kernel worker in (${carried.bytes} bytes): exit ${installed.exitCode} ${installed.stderr.trim()}` })
        probed.set(session, { ...said, version: Option.some(carried.version) })
      }
      return { home: said.home, bun, version: carried.version, workspace: `${said.home}/${rootOf(place)}` }
    })

  /** WORKER_PLACE `place`: a boxed session's kernel worker runs in its box over the box's channel; any other's here. */
  const place = (session: string, program: string): Effect.Effect<PlaceAnswer> =>
    Effect.flatMap(placeOf(session), (found) =>
      Option.match(found, {
        onNone: () => Effect.succeed<PlaceAnswer>({}),
        onSome: (where) =>
          Effect.gen(function* () {
            if (!WORKER_PROGRAMS.includes(program)) return yield* new BoxToolRefused({ message: `box: no kernel worker program named ${program}` })
            const bundle = yield* Option.match(Option.fromUndefinedOr(externals.bundle), {
              onNone: () => Effect.fail(new BoxToolRefused({ message: "box: this home carries no kernel worker into a box" })),
              onSome: Effect.succeed,
            })
            const there = yield* ready(session, where, bundle)
            const argv = yield* channelIn(boxes, session, patience(boxes), ["sh", "-c", tunnelled(there.bun, `${there.home}/${BOX_KERNEL}/${there.version}/${program}.js`, there.workspace)])
            const answer: PlaceAnswer = { argv, keptDir: `${there.home}/${BOX_KEPT}` }
            return answer
          }).pipe(Effect.catch((refused) => Effect.succeed<PlaceAnswer>({ refused: refused.message }))),
      }),
    )

  /** WORKER_PLACE `workspace`: a boxed session's workspace, absolute in its box; any other's is its own folder. */
  const workspace = (session: string): Effect.Effect<WorkspaceAnswer> =>
    Effect.flatMap(placeOf(session), (found) =>
      Option.match(found, {
        onNone: () => Effect.succeed<WorkspaceAnswer>({}),
        onSome: (where) =>
          probe(session).pipe(
            Effect.map((said): WorkspaceAnswer => ({ workspace: `${said.home}/${rootOf(where)}` })),
            Effect.catch((refused) => Effect.succeed<WorkspaceAnswer>({ refused: refused.message })),
          ),
      }),
    )

  /** Hand-back: a boxed child that has worked and whose turn ended with nothing running (its own or in its box). */
  const idle = (session: string, background: number) =>
    Effect.flatMap(placeOf(session), (place) => {
      if (Option.isNone(place) || !stepped.has(session) || background > 0 || runs.running(session)) return Effect.void
      return Effect.ignore(boxes.handBack(session))
    })

  /** A session event: a step ended (the child worked), or the session was deleted or archived. */
  /**
   * A session event: a step ended (the child worked), or the session was deleted or archived. The end goes to the
   * supervisor for every session, not only one whose place is known here: a deleted session can no longer be read, and
   * after a home restart nothing in memory names it, while its box is in the record. The supervisor ignores a session
   * it has no start for.
   */
  const event = (type: string, session: string) => {
    if (type === "session.step.ended") return Effect.sync(() => void stepped.add(session))
    if (type === "session.deleted") return Effect.ignore(boxes.sessionDeleted(session))
    return Effect.ignore(boxes.cancel(session))
  }

  /** The lost-record rule for sessions: a recorded child the host no longer has (deleted while the home was down) ends deleted. */
  const sweep = Effect.flatMap(boxes.recorded(), (recorded) =>
    Effect.forEach(recorded, (session) => Effect.flatMap(sessions.gone(session), (gone) => Effect.when(Effect.ignore(boxes.sessionDeleted(session)), Effect.succeed(gone))), { discard: true }),
  )

  return { start, routed, guard, idle, event, place, workspace, sweep }
})

/** The host's sessions as the plugin needs them. */
const hostSessions = (ctx: Plugin.Context): Sessions => ({
  registered: (tool) => Effect.map(ctx.tool.list(), (tools) => Option.fromUndefinedOr(tools.find((each) => each.id === tool))),
  placeOf: (session) =>
    decodeSessionID(session).pipe(
      Effect.flatMap((sessionID) => ctx.session.get({ sessionID })),
      Effect.map((found) => Option.map(decodePlace(Option.getOrElse(Option.fromUndefinedOr(found.metadata), () => ({}))), (kept) => kept[BOX_KEY])),
      Effect.orElseSucceed(() => Option.none<Place>()),
    ),
  box: (session, place) =>
    Effect.gen(function* () {
      const sessionID = yield* decodeSessionID(session)
      const found = yield* ctx.session.get({ sessionID })
      const metadata = Option.getOrElse(Option.fromUndefinedOr(found.metadata), () => ({}))
      const own = Option.getOrElse(Option.fromUndefinedOr(found.permissions), () => [])
      // A boxed child whose agent has the shell gets job too, routed into its box like the shell (route.ts jobRules).
      const agentRules = yield* Option.match(Option.fromUndefinedOr(found.agent), {
        onNone: () => Effect.succeed<ReadonlyArray<Rule>>([]),
        onSome: (agentID) =>
          ctx.agent.get({ agentID }).pipe(
            Effect.map((agent): ReadonlyArray<Rule> => agent.data.permissions),
            Effect.orElseSucceed((): ReadonlyArray<Rule> => []),
          ),
      })
      const permissions = [...own, ...BOX_RULES, ...jobRules([...agentRules, ...own])]
      const kept = { directory: place.directory, ...Option.match(Option.fromUndefinedOr(place.unit), { onNone: () => ({}), onSome: (unit) => ({ unit }) }) }
      yield* ctx.session.update({ sessionID, metadata: { ...metadata, [BOX_KEY]: kept }, permissions })
    }).pipe(Effect.catchCause((cause) => Effect.fail(new Tool.Error({ message: `box: could not box the subagent ${session}: ${Cause.pretty(cause)}` })))),
  gone: (session) =>
    decodeSessionID(session).pipe(
      Effect.flatMap((sessionID) => ctx.session.get({ sessionID })),
      Effect.as(false),
      Effect.catch((error) => Effect.succeed(Predicate.isTagged(error, "Session.NotFoundError"))),
      Effect.catchCause(() => Effect.succeed(false)),
    ),
  notify: (session, text) =>
    decodeSessionID(session).pipe(
      Effect.flatMap((sessionID) => ctx.session.synthetic({ sessionID, text, delivery: "queue", resume: true })),
      Effect.ignore,
    ),
})

/** What the routing needs of the host's tool registry while it is edited. */
export interface ToolEditor {
  readonly get: (tool: string) => Option.Option<Pick<Tool.Info, "execute">>
  readonly update: (tool: string, change: (info: { execute: Tool.Info["execute"] }) => void) => void
}

/**
 * Routes every ROUTED tool of the registry. The mark goes on the execute the registry holds afterwards, not on ours:
 * the host may wrap what it is given, and the guard reads what the host will run.
 */
export const routeIn = (editor: ToolEditor, routed: (tool: RoutedTool, execute: Tool.Info["execute"]) => Tool.Info["execute"]) => {
  for (const tool of ROUTED) {
    editor.update(tool, (info) => {
      info.execute = routed(tool, info.execute)
    })
    Option.map(editor.get(tool), (held) => Object.assign(held.execute, { [ROUTED_MARK]: true }))
  }
}

/** The plugin on "externals": instabox, the record file and git at home in OpenCode. */
export const make = <R>(externals: (ctx: Plugin.Context) => Effect.Effect<Externals, never, R>) =>
  Plugin.define({
    id: "dotfiles-opencode.box",
    effect: Effect.fn("Box.plugin")(function* (ctx) {
      const given = yield* externals(ctx)
      const wired = yield* wire(hostSessions(ctx), given)

      yield* ctx.tool.transform((editor) => {
        editor.update(SUBAGENT, (tool) => {
          tool.input = withBox(tool.input)
          tool.execute = wired.start(tool.execute)
        })
        routeIn({ get: (tool) => Option.fromUndefinedOr(editor.get(tool)), update: (tool, change) => editor.update(tool, change) }, wired.routed)
      })
      // Where a session's kernel worker runs: a boxed child's in its box (mods/kernel/worker/place.ts).
      const decodePlaceAsk = Schema.decodeUnknownEffect(PlaceAsk)
      const decodeWorkspaceAsk = Schema.decodeUnknownEffect(WorkspaceAsk)
      yield* ctx.rpc
        .register(WORKER_PLACE, {
          place: (input) => decodePlaceAsk(input).pipe(Effect.flatMap((asked) => wired.place(asked.sessionID, asked.program)), Effect.orElseSucceed((): PlaceAnswer => ({ refused: "box: the place ask did not decode" }))),
          workspace: (input) => decodeWorkspaceAsk(input).pipe(Effect.flatMap((asked) => wired.workspace(asked.sessionID)), Effect.orElseSucceed((): WorkspaceAnswer => ({ refused: "box: the workspace ask did not decode" }))),
        })
        .pipe(Effect.orDie)
      yield* ctx.tool.hook("execute.before", (event) => wired.guard({ tool: event.tool, sessionID: event.sessionID }))
      yield* ctx.session.hook("experimental.idle", (event) =>
        wired.idle(event.sessionID, event.background.filter((job) => String(job.sessionID) === String(event.sessionID)).length),
      )
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: ["session.step.ended", "session.deleted", "session.archived"] }).pipe(
          Stream.runForEach((event) => wired.event(event.type, event.data.sessionID)),
          Effect.ignoreCause,
        ),
        { startImmediately: true },
      )
      // The supervisor's passes (create, adopt, retry removals, reap) while the record has work, and one at start, which
      // also removes this home's boxes whose record was lost.
      // Each pass first ends the recorded children the host no longer has (deleted while the home was down).
      yield* Effect.forkScoped(
        Effect.ignore(Effect.andThen(wired.sweep, given.boxes.reconcile())).pipe(
          Effect.andThen(
            given.busy.pipe(
              Effect.delay("15 seconds"),
              Effect.flatMap((work) => Effect.when(Effect.ignore(Effect.andThen(wired.sweep, given.boxes.reconcile())), Effect.succeed(work))),
              Effect.forever,
            ),
          ),
          Effect.ignoreCause,
        ),
        { startImmediately: true },
      )
    }),
  })

/** How many hex digits of a home's digest its root id carries (64 bits). */
const ROOT_HEX = 16

/** How long a boxed call waits for its box: up to 10 minutes, 3 s between asks (the start's pass and the loop make it). */
export const PATIENCE_TRIES = 200

/** Each record file's supervisor in this process, made once. */
const supervisors = new Map<string, Boxes["Service"]>()

/**
 * One supervisor per record file in a process. The host loads a plugin once per location (a service has its resident
 * location and each project's), and two supervisors over one record each hold only their own boxes in memory: the one
 * that did not make a box takes it for a lost one and removes it, and answers its child's calls "box-not-ready". So
 * every location's plugin shares the first one's supervisor, which lives as long as the process (its scope is never
 * closed: a location that unloads leaves the others' boxes supervised).
 */
export const onePerRecord = <E, R>(file: string, make: Effect.Effect<Boxes["Service"], E, R | Scope.Scope>): Effect.Effect<Boxes["Service"], E, Exclude<R, Scope.Scope>> =>
  Effect.gen(function* () {
    const known = Option.fromUndefinedOr(supervisors.get(file))
    if (Option.isSome(known)) return known.value
    const lifetime = yield* Scope.make()
    const made = yield* Scope.provide(make, lifetime)
    const raced = Option.fromUndefinedOr(supervisors.get(file))
    if (Option.isSome(raced)) return raced.value
    supervisors.set(file, made)
    return made
  })

/** The live externals: instabox's CLI, the record file under the XDG state folder, git and tar at home. */
export const live = (_ctx: Plugin.Context): Effect.Effect<Externals, never, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* runner
    const instabox = yield* cliInstabox
    const stateHome = yield* Config.option(Config.String("XDG_STATE_HOME"))
    const userHome = yield* Config.withDefault(Config.String("HOME"), "/")
    const file = fileOf(stateHome, userHome)
    const record = yield* fileRecord(file)
    // This home's root id in its boxes' metadata: the same for this host and record file across restarts (and after
    // the record is lost), different for every other home on the same instabox account, whose boxes it never reaps.
    const host = yield* home(userHome, ["hostname"])
    const root = "h" + sha256Hex(new TextDecoder().decode(host.stdout).trim() + "\u0000" + file).slice(0, ROOT_HEX)
    const boxes = yield* onePerRecord(file, Effect.map(Layer.build(supervisor(instabox, { record, carry: carry(instabox, home), root })), (services) => Context.get(services, Boxes)))
    const busy = Effect.match(record.read, { onFailure: () => true, onSuccess: (now) => now.held.length + now.queue.length + now.boxes.length > 0 })
    // The kernel worker this home carries into a box: built once, at the first boxed cell, in a scratch directory.
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-box-worker-" })
    const bundle = yield* Effect.cached(buildBundle(home, scratch).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path)))
    const externals: Externals = {
      boxes,
      home,
      busy,
      // A waiting call (a tool, the kernel's placer) waits for the start's box; it never creates one: only the start's
      // pass and the loop's reconcile (BoxPerSubagent.tla Place, mutant placerCreates).
      patience: () => ({ tries: PATIENCE_TRIES, pause: Effect.sleep("3 seconds") }),
      bundle,
    }
    return externals
  }).pipe(Effect.orDie)

export default make(live)