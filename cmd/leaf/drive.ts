// The Leaf review plugin on the simulated host, with the machine around it in
// memory: the spool Leaf and the launcher write into, the files a plan is read
// from, the diff git would print, and whether a Leaf binary is there. The
// plugin itself is the real composition root (`server.ts`'s `make`) on its own
// OpenCode adapters over the world's context: storage and the session inbox.
//
// `drive(history)` is the adapter the spec's delivery oracle
// (`delivery.accept.test.ts`) imports through `LEAF_DRIVE`: it plays a history
// of submits, Leaf results, outages, focus changes and syncs on a world, and
// answers what a user sees: the requests the tool acknowledged, and each
// verdict message, by the session it reached.
import { Clock, ConfigProvider, Effect, FileSystem, Layer, Match, Option, Path, PubSub, Schema, Stream } from "effect"
import * as OpenCodeCourier from "@dotfiles/opencode-leaf/opencode/courier"
import * as OpenCodeStore from "@dotfiles/opencode-leaf/opencode/store"
import { Generation, ReviewId } from "@dotfiles/opencode-leaf/review"
import { type Ended, type Folder, Leaf, LeafUnavailable, ResultFile, SourceRefused, Sources, Spool, SpoolFailed as SpoolFailedError, type Staging } from "@dotfiles/opencode-leaf/service"
import type { Plugin } from "@opencode/plugin/effect"
import { hostServices } from "../../sim/host-services.ts"
import * as Seed from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import * as SpoolFiles from "@dotfiles/opencode-leaf/filestore/spool"
import { SecureRandom } from "effect/crypto"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { CHANGES, make, PLAN } from "./server.ts"

/**
 * One review as the machine holds it: what was staged (its generation among it), a diff's bytes there now (a test may
 * change them under the review; a plan's are its series', in `Machine.plans`, as the real spool keeps one `plan.md` per
 * series), what Leaf wrote into that generation, how the launcher saw Leaf end.
 */
export interface Held {
  readonly staging: Staging
  bytes: Uint8Array
  result: ResultFile
  ended: Option.Option<Ended>
}

/** A verdict a window wrote for a generation that is not its review's live one: it reaches nothing. */
export interface StrayWrite {
  readonly id: string
  readonly generation: string
  readonly json: string
}

/** The machine beside the server; a test sets and reads it, and it outlives every restart. */
export interface Machine {
  /** The files a plan or patch is read from, by the path the call names. */
  readonly files: Map<string, string>
  /** The diff each source tag prints; none is an empty diff. */
  readonly diffs: Map<string, string>
  /** Whether the Leaf binary is there. */
  leaf: boolean
  /** Whether staging fails (a full disk). */
  stageFails: boolean
  /** Whether removing a review's files fails. */
  discardFails: boolean
  readonly reviews: Map<string, Held>
  /**
   * The Leaf windows open on each review, oldest first, by the generation each was opened on: the owner opens every
   * staged generation at once, and a window stays open (outliving an expiry, a prune, a restage) until Leaf writes.
   */
  readonly windows: Map<string, Array<string>>
  /** What windows wrote for generations no longer live. */
  readonly strays: Array<StrayWrite>
  /** The series whose own files (a plan, Leaf's data) are on the machine. */
  readonly series: Set<string>
  /** Each plan series' one staged `plan.md`: every round of the series is staged over it, as in the real spool. */
  readonly plans: Map<string, Uint8Array>
  /** How many 64-bit words the machine's secure random source has drawn. */
  draws: number
  /** When each review's (`review:<id>`) and series' (`series:<id>`) folder last changed: a staging changes both. */
  readonly madeAt: Map<string, number>
  /** Every staging the spool took, in order: each review id with the generation it staged. */
  readonly log: Array<{ readonly id: string; readonly generation: string }>
  readonly changed: PubSub.PubSub<string>
}

export const machine = (): Machine => ({
  files: new Map(),
  diffs: new Map(),
  leaf: true,
  stageFails: false,
  discardFails: false,
  reviews: new Map(),
  windows: new Map(),
  strays: [],
  series: new Set(),
  plans: new Map(),
  madeAt: new Map(),
  draws: 0,
  log: [],
  changed: Effect.runSync(PubSub.unbounded<string>()),
})

const encoder = new TextEncoder()

/** Review `id` as held, when `generation` is its live one. */
const live = (m: Machine, id: string, generation: string) => Option.filter(Option.fromUndefinedOr(m.reviews.get(id)), (held) => held.staging.generation === generation)

/** The bytes staged for a held review now: a plan's are its series' `plan.md`. */
export const stagedOf = (m: Machine, held: Held) =>
  Match.value(held.staging.kind).pipe(
    Match.when("plan", () => Option.fromUndefinedOr(m.plans.get(held.staging.series))),
    Match.orElse(() => Option.some(held.bytes)),
  )

/**
 * splitmix64's output for `state`: a bijection on 64-bit words, so distinct states give distinct words. The machine's
 * secure random source draws from it with a counter that outlives restarts: no two draws on a machine are alike, as no
 * two draws of a host's real source are.
 */
const splitmix = (state: bigint) => {
  let z = BigInt.asUintN(64, state + 0x9e3779b97f4a7c15n)
  z = BigInt.asUintN(64, (z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n)
  z = BigInt.asUintN(64, (z ^ (z >> 27n)) * 0x94d049bb133111ebn)
  return z ^ (z >> 31n)
}

/** The machine's secure random source: deterministic, never repeating on this machine. */
export const randomOf = (m: Machine) =>
  Layer.succeed(
    SecureRandom.SecureRandom,
    SecureRandom.make((size) => {
      const bytes = new Uint8Array(size)
      for (let at = 0; at < size; at += 8) {
        m.draws += 1
        const word = splitmix(BigInt(m.draws))
        for (let byte = 0; byte < 8 && at + byte < size; byte += 1) bytes[at + byte] = Number((word >> BigInt(8 * byte)) & 0xffn)
      }
      return bytes
    }),
  )

export const spoolOf = (m: Machine) =>
  Layer.succeed(
    Spool,
    Spool.of({
      stage: (staging) =>
        Effect.suspend(() =>
          Match.value(m.stageFails).pipe(
            Match.when(true, () => Effect.fail(new SpoolFailedError({ message: "the disk is full" }))),
            Match.orElse(() =>
              Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sync(() => {
                m.madeAt.set(`review:${staging.id}`, now)
                m.madeAt.set(`series:${staging.series}`, now)
                m.log.push({ id: staging.id, generation: staging.generation })
                const open = m.windows.get(staging.id) ?? []
                // A staging retried with its generation finishes that staging: no second window.
                if (m.reviews.get(staging.id)?.staging.generation !== staging.generation) m.windows.set(staging.id, [...open, staging.generation])
                m.reviews.set(staging.id, { staging, bytes: staging.bytes, result: ResultFile.cases.Absent.make({}), ended: Option.none() })
                m.series.add(staging.series)
                if (staging.kind === "plan") m.plans.set(staging.series, staging.bytes)
              })),
            ),
          ),
        ),
      staged: (id) => Effect.sync(() => m.reviews.has(id)),
      discard: (id, series) =>
        Effect.suspend(() =>
          Match.value(m.discardFails).pipe(
            Match.when(true, () => Effect.fail(new SpoolFailedError({ message: "the spool is not writable" }))),
            Match.orElse(() =>
              Effect.sync(() => {
                m.reviews.delete(id)
                Option.map(series, (each) => {
                  m.series.delete(each)
                  m.plans.delete(each)
                })
              }),
            ),
          ),
        ),
      result: (id, generation) =>
        Effect.sync(() => Option.getOrElse(Option.map(live(m, id, generation), (held) => held.result), () => ResultFile.cases.Absent.make({}))),
      ended: (id, generation) => Effect.sync(() => Option.flatMap(live(m, id, generation), (held) => held.ended)),
      snapshot: (id) =>
        Effect.sync(() =>
          Option.flatMap(Option.fromUndefinedOr(m.reviews.get(id)), (held) =>
            Option.map(stagedOf(m, held), (bytes) => ({ generation: held.staging.generation, digest: held.staging.digest, bytes })),
          ),
        ),
      folders: Effect.sync(() => {
        const madeAt = (key: string) => Option.getOrElse(Option.fromUndefinedOr(m.madeAt.get(key)), () => 0)
        return [
          ...Array.from(m.reviews.keys(), (id): Folder => ({ kind: "review", id: Schema.decodeUnknownSync(ReviewId)(id), modifiedAt: madeAt(`review:${id}`) })),
          ...Array.from(m.series, (id): Folder => ({ kind: "series", id: Schema.decodeUnknownSync(ReviewId)(id), modifiedAt: madeAt(`series:${id}`) })),
        ]
      }),
      forget: (each) =>
        Effect.sync(() =>
          Match.value(each.kind).pipe(
            Match.when("review", () => m.reviews.delete(each.id)),
            Match.orElse(() => [m.plans.delete(each.id), m.series.delete(each.id)].some((removed) => removed)),
          ),
        ),
      changes: Stream.fromPubSub(m.changed),
    }),
  )

export const sourcesOf = (m: Machine) =>
  Layer.succeed(
    Sources,
    Sources.of({
      plan: (_directory, path) =>
        Effect.suspend(() =>
          Option.match(Option.fromUndefinedOr(m.files.get(path)), {
            onNone: () => Effect.fail(new SourceRefused({ code: "invalid_source", message: `${path} does not exist` })),
            onSome: (text) => Effect.succeed({ bytes: encoder.encode(text), label: `plan ${path}`, title: path }),
          }),
        ),
      changes: (_directory, source) =>
        Effect.suspend(() =>
          Option.match(Option.filter(Option.fromUndefinedOr(m.diffs.get(source._tag)), (text) => text !== ""), {
            onNone: () => Effect.fail(new SourceRefused({ code: "empty", message: `no changes in ${source._tag}` })),
            onSome: (text) => Effect.succeed({ bytes: encoder.encode(text), label: `changes (${source._tag})`, title: "changes" }),
          }),
        ),
    }),
  )

export const leafOf = (m: Machine) =>
  Layer.succeed(
    Leaf,
    Leaf.of({
      binary: Effect.suspend(() =>
        Match.value(m.leaf).pipe(
          Match.when(true, () => Effect.succeed("/machine/bin/leaf")),
          Match.orElse(() => Effect.fail(new LeafUnavailable({ message: "Leaf is unavailable on this host: /machine/bin/leaf is not there" }))),
        ),
      ),
    }),
  )

/** The machine's side of the plugin's externals: its spool, sources, Leaf and secure random source. */
export const machineLayers = (m: Machine) => Layer.mergeAll(spoolOf(m), sourcesOf(m), leafOf(m), randomOf(m))

/** The plugin's externals on `m`: OpenCode's own adapters for storage and the inbox, the machine for the rest. */
export const externalsOn = (m: Machine) => (ctx: Plugin.Context) =>
  Layer.mergeAll(OpenCodeStore.fromContext(ctx), OpenCodeCourier.fromContext(ctx)).pipe(Layer.provideMerge(machineLayers(m)))

/** The Leaf plugin on the world, over `m`. */
export const plugin = (m: Machine) => make(externalsOn(m))

/**
 * Leaf writes its result for review `id`: the oldest window open on it answers, into the generation it was opened on
 * (the bytes it renames into place). When that generation is no longer the review's live one (pruned, restaged), the
 * write reaches nothing the plugin reads: it is kept in `strays`. With no window open, the live generation is written.
 */
export const leafWrites = (m: Machine, id: string, json: string) => windowWrites(m, id, 0, json)

/**
 * The window at `index` among those open on review `id` (oldest first) answers, as `leafWrites` says; with none there,
 * the live generation is written. The generation it wrote into, if any.
 */
export const windowWrites = (m: Machine, id: string, index: number, json: string) =>
  Effect.gen(function* () {
    const held = m.reviews.get(id)
    const open = m.windows.get(id) ?? []
    const window = Option.orElse(Option.fromUndefinedOr(open.at(index)), () => Option.map(Option.fromUndefinedOr(held), (each) => each.staging.generation))
    m.windows.set(
      id,
      open.filter((_, at) => at !== index),
    )
    Option.map(window, (generation) =>
      Match.value(held !== void 0 && held.staging.generation === generation).pipe(
        Match.when(true, () => {
          if (held !== void 0) held.result = ResultFile.cases.Bytes.make({ bytes: encoder.encode(json) })
        }),
        Match.orElse(() => m.strays.push({ id, generation, json })),
      ),
    )
    yield* PubSub.publish(m.changed, id)
    return window
  })

/** Something other than the plugin changes the bytes staged for review `id` (a plan's: its series' file; its digest stays as recorded). */
export const tamper = (m: Machine, id: string, text: string) =>
  Effect.sync(() => {
    const held = m.reviews.get(id)
    if (held === void 0) return
    if (held.staging.kind === "plan") m.plans.set(held.staging.series, encoder.encode(text))
    else held.bytes = encoder.encode(text)
  })

/** The launcher records how Leaf ended for review `id`. */
export const launcherEnds = (m: Machine, id: string, code: number, at: number) =>
  Effect.gen(function* () {
    const held = m.reviews.get(id)
    if (held !== void 0) held.ended = Option.some({ code, at })
    yield* PubSub.publish(m.changed, id)
  })

const LeafSent = Schema.Struct({ outcome: Schema.Literal("sent"), verdict: Schema.Literals(["approve", "approve_with_notes", "request_changes"]), text: Schema.String })

/** A Leaf result file's JSON for a verdict or a close. */
export const resultJson = (verdict: "approve" | "approve_with_notes" | "request_changes" | "closed", text = "1. Looks right.") =>
  Match.value(verdict).pipe(
    Match.when("closed", () => '{"outcome":"closed"}'),
    Match.orElse((sent) => Schema.encodeSync(Schema.fromJsonString(LeafSent))({ outcome: "sent" as const, verdict: sent, text })),
  )

/**
 * The model: each prompt `plan <path> [revises]` or `changes <tag> [revises]` is one call, then a word; any other
 * prompt (the owner talking in the session they focused) is a turn with no call.
 */
export const script: World.Script = (request) => {
  if (request.kind !== "primary") return World.say("Leaf")
  const lines = request.text.split("\n")
  const calls = lines.filter((line) => line.startsWith("tool ")).length
  const asks = lines.filter((line) => line.startsWith("user: plan ") || line.startsWith("user: changes "))
  const last = lines.filter((line) => line.startsWith("user: ")).at(-1) ?? ""
  if (calls >= asks.length || !asks.includes(last)) return World.say("Waiting for the verdict.")
  const [verb = "plan", target = "", revises] = last.slice("user: ".length).split(" ")
  const extra = Option.match(Option.fromUndefinedOr(revises), { onNone: () => ({}), onSome: (id) => ({ revises: id }) })
  return Match.value(verb).pipe(
    Match.when("plan", () => World.call(`call_${asks.length}`, PLAN, { path: target, ...extra })),
    Match.orElse(() => World.call(`call_${asks.length}`, CHANGES, { source: { kind: target }, ...extra })),
  )
}

/** The tool answers a session holds, in order. */
export const toolOutputs = (world: World.World, sessionID: string) =>
  world
    .messages(sessionID)
    .filter((message): message is Extract<World.Message, { readonly type: "tool" }> => message.type === "tool" && (message.name === PLAN || message.name === CHANGES))

/** The verdict messages a session holds: the plugin's synthetic letters. */
export const letters = (world: World.World, sessionID: string) =>
  world
    .messages(sessionID)
    .filter((message): message is Extract<World.Message, { readonly type: "synthetic" }> => message.type === "synthetic" && message.metadata["kind"] === "leaf-review")

/** The review id a receipt names. */
export const reviewIdOf = (output: string) => Option.fromNullishOr(/lr_[0-9a-f]{40}/.exec(output)?.[0])

export const WORK = "/scratch/work"
/** How long one sync lets the reconciler run: past its interval. */
export const SYNC_MS = 12_000

// The oracle's types, as `delivery.accept.test.ts` declares them.
type Verdict = "approve" | "approve_with_notes" | "request_changes" | "closed"
type Action =
  | { type: "submit"; request: 0 | 1; session: "A" | "B" }
  | { type: "leaf"; request: 0 | 1; verdict: Verdict }
  | { type: "online"; on: boolean }
  | { type: "focus"; session: "A" | "B" }
  | { type: "sync" }
type Delivery = { request: 0 | 1; session: "A" | "B"; verdict: Verdict }
type Surface = { receipts: number[]; deliveries: Delivery[] }

// A letter as the oracle names it: a verdict, or a close. Any other outcome (unavailable, expired) is no step of
// these histories: it fails the drive rather than reading as a close.
const SentLetter = Schema.Struct({ outcome: Schema.Literal("sent"), verdict: Schema.Literals(["approve", "approve_with_notes", "request_changes"]) })
const ClosedLetter = Schema.Struct({ outcome: Schema.Literal("closed") })
/** A letter the drive's surface has no place for: a defect of the run, never dropped or renamed. */
export class OffSurface extends Schema.TaggedError<OffSurface>()("OffSurface", { message: Schema.String }) {}

const verdictOf = (letter: World.Message & { readonly type: "synthetic" }): Effect.Effect<Verdict> =>
  Option.match(
    Option.orElse(
      Option.map(Schema.decodeUnknownOption(SentLetter)(letter.metadata), (sent): Verdict => sent.verdict),
      () => Option.map(Schema.decodeUnknownOption(ClosedLetter)(letter.metadata), (): Verdict => "closed"),
    ),
    {
      onSome: Effect.succeed,
      onNone: () => Effect.die(new OffSurface({ message: `a letter the oracle has no word for: ${String(letter.metadata["outcome"])}` })),
    },
  )

/** One history on a fresh world: what the user saw. */
export const play = (history: ReadonlyArray<Action>, seed = 1) =>
  Effect.gen(function* () {
    const m = machine()
    m.files.set("notes-0.md", "# Plan zero\n\n1. Do the first thing.\n")
    m.files.set("notes-1.md", "# Plan one\n\n1. Do another thing.\n")
    const world = World.make({ seed, script })
    yield* world.load(plugin(m), { directory: WORK })
    const sessions = { A: yield* world.session(WORK, { title: "A" }), B: yield* world.session(WORK, { title: "B" }) }
    const receipts = new Map<0 | 1, ReviewId | string>()
    for (const action of history) {
      yield* Match.value(action).pipe(
        Match.when({ type: "submit" }, (submit) =>
          Effect.gen(function* () {
            if (!world.isUp() || receipts.has(submit.request)) return
            const session = sessions[submit.session]
            const before = toolOutputs(world, session).length
            yield* world.prompt(session, `plan notes-${submit.request}.md`)
            yield* world.until(() => toolOutputs(world, session).length > before && world.sessions.get(session)?.running !== true, 60_000)
            const output = toolOutputs(world, session).at(-1)?.output ?? ""
            Option.map(reviewIdOf(output), (id) => receipts.set(submit.request, id))
          }),
        ),
        Match.when({ type: "leaf" }, (leaf) =>
          Option.match(Option.fromUndefinedOr(receipts.get(leaf.request)), {
            onNone: () => Effect.void,
            onSome: (id) =>
              Match.value(m.reviews.get(id)?.result._tag === "Absent").pipe(
                Match.when(true, () => leafWrites(m, id, resultJson(leaf.verdict))),
                Match.orElse(() => Effect.void),
              ),
          }),
        ),
        Match.when({ type: "online" }, (online) =>
          Match.value(online.on === world.isUp()).pipe(
            Match.when(true, () => Effect.void),
            Match.orElse(() => Match.value(online.on).pipe(Match.when(true, () => world.up), Match.orElse(() => world.down))),
          ),
        ),
        // The owner turns to a session and talks in it: a real turn there, while a review of either may be open.
        Match.when({ type: "focus" }, (focus) =>
          Match.value(world.isUp()).pipe(
            Match.when(true, () =>
              world.prompt(sessions[focus.session], "focus: the owner is here now").pipe(Effect.andThen(world.until(() => world.sessions.get(sessions[focus.session])?.running !== true, 60_000))),
            ),
            Match.orElse(() => Effect.void),
          ),
        ),
        Match.orElse(() => Match.value(world.isUp()).pipe(Match.when(true, () => world.advance(SYNC_MS)), Match.orElse(() => Effect.void))),
      )
    }
    return yield* surfaceOf(world, sessions, receipts)
  })

/**
 * What the user saw: the requests acknowledged, and every Leaf letter in either session by the request it answers. A
 * letter for no acknowledged request, or with an outcome the oracle has no word for, fails the run: nothing is dropped.
 */
export const surfaceOf = (world: World.World, sessions: Readonly<Record<"A" | "B", string>>, receipts: ReadonlyMap<0 | 1, string>) =>
  Effect.gen(function* () {
    const byId = new Map([...receipts].map(([request, id]) => [id, request]))
    const deliveries = yield* Effect.forEach(
      (["A", "B"] as const).flatMap((name) => letters(world, sessions[name]).map((letter) => ({ name, letter }))),
      ({ name, letter }) =>
        Option.match(Option.fromUndefinedOr(byId.get(String(letter.metadata["reviewId"]))), {
          onNone: () => Effect.die(new OffSurface({ message: `a letter for a review no request was acknowledged for: ${String(letter.metadata["reviewId"])}` })),
          onSome: (request) => Effect.map(verdictOf(letter), (verdict): Delivery => ({ request, session: name, verdict })),
        }),
    )
    return {
      receipts: Array.from<number>(receipts.keys()).sort(),
      deliveries: [...deliveries].sort((a, b) => a.request - b.request),
    } satisfies Surface
  })

/** The launcher's own plain-Bun entry, as a terminal runs it. */
/** The launcher's own plain-Bun entry's URL, as a terminal runs it. */
const OPEN = new URL("./open.ts", import.meta.url)

/**
 * `bun cmd/leaf/open.ts <id> <generation>` as its own process, as a terminal runs it: only `env` as its environment,
 * stdin closed, its output the test's, in its own process group, ended with its group when it outlives a minute or its
 * caller is interrupted. Its exit code.
 */
const launcherChild = (id: string, generation: string, env: Readonly<Record<string, string>>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const open = yield* (yield* Path.Path).fromFileUrl(OPEN)
      const child = yield* spawner.spawn(
        ChildProcess.make(process.execPath, [open, id, generation], { env: { ...env }, extendEnv: false, stdin: "ignore", stdout: "inherit", stderr: "inherit", detached: true, forceKillAfter: "3 seconds" }),
      )
      return Number(yield* child.exitCode)
    }),
  ).pipe(Effect.timeout("60 seconds"))

/**
 * The terminal's run of the launcher for review `id`, with `env` as its environment (whose state folder holds the spool
 * at `rootDir`): the launcher's own process (`launcherChild`) with the newest receipt's generation. Leaf's exit code, or
 * the code it ends with when the review does not open.
 */
export const terminal = (rootDir: string, id: string, env: Readonly<Record<string, string>>): Promise<number> =>
  Effect.runPromise(Effect.flatMap(newest(rootDir, id), (generation) => launcherChild(id, generation, env)).pipe(Effect.provide(hostServices)))

/** A generation that names no staging: what a command for a review this host does not have carries. */
const NO_GENERATION = "g0000000000000000000000000000000000000000"

/**
 * The generation the newest receipt for review `id` names, read from its launch descriptor in the spool at `rootDir`
 * (the owner copies the newest receipt's command); `NO_GENERATION` when the spool has no such review.
 */
const newest = (rootDir: string, id: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const found = yield* SpoolFiles.anchor(fs, path, rootDir, false).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeedNone,
          onSome: (at) =>
            SpoolFiles.readIn(fs, path, at, ["reviews", id], "launch.json", SpoolFiles.LAUNCH_MAX_BYTES).pipe(
              Effect.flatMap((file) =>
                Match.valueTags(file, {
                  Bytes: (bytes) => Effect.option(Schema.decodeUnknownEffect(Schema.fromJsonString(SpoolFiles.Launch))(new TextDecoder().decode(bytes.bytes))),
                  Absent: () => Effect.succeedNone,
                  Refused: () => Effect.succeedNone,
                }),
              ),
            ),
        }),
      ),
      Effect.orElseSucceed(() => Option.none<SpoolFiles.Launch>()),
    )
    return Option.match(found, { onNone: () => NO_GENERATION, onSome: (launch): string => launch.generation })
  }).pipe(Effect.scoped)

/**
 * The owner's run of the launcher in a terminal whose environment is `env`, with the newest receipt's command
 * (`bun open.ts <id> <generation>`, its own process): it finds the spool itself, from the user's state folder
 * (`XDG_STATE_HOME`, else `HOME`). Its exit code.
 */
export const owner = (id: string, env: Readonly<Record<string, string>>): Promise<number> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const rootDir = yield* SpoolFiles.root.pipe(Effect.orElseSucceed(() => "/nonexistent/leaf-review"))
      return yield* launcherChild(id, yield* newest(rootDir, id), env)
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))), Effect.provide(hostServices)),
  )

/** What the plugin's own spool (the default root, found from `env` as a server with that environment finds it) holds of review `id`. */
export const spoolSees = (id: ReviewId, env: Readonly<Record<string, string>>): Promise<{ readonly staged: boolean; readonly result: string }> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const spool = yield* Spool
      const rootDir = yield* SpoolFiles.root
      const generation = Schema.decodeUnknownSync(Generation)(yield* newest(rootDir, id))
      return { staged: yield* spool.staged(id), result: (yield* spool.result(id, generation))._tag }
    }).pipe(Effect.provide(SpoolFiles.layer), Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))), Effect.provide(hostServices), Effect.scoped),
  )

/** The oracle's driver: one history, on a fresh world, within a minute of wall time. */
export const drive = (history: ReadonlyArray<Action>): Promise<Surface> => Seed.bounded("leaf drive", 60_000, play(history))
