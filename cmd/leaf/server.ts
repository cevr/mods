/**
 * Leaf reviews as an OpenCode server plugin. The composition root: it builds
 * the Leaf review model (`@dotfiles/opencode-leaf/model`) on the plugin's
 * storage, the session inbox, the private spool and the host's git and Leaf,
 * registers the two direct tools and runs the reconciler.
 *
 * - `leaf_review_plan({ path, revises? })` and `leaf_review_changes({ source?,
 *   revises? })` record a review of the submitted bytes and return at once:
 *   an acknowledgment with the review id and, until the Rex placement unit
 *   lands, the command that opens it in Leaf on this host. A subagent is
 *   refused before anything is read.
 * - The verdict arrives later in the asking session as a steered synthetic
 *   message (`Leaf review <id> · <outcome>`, metadata `kind: "leaf-review"`),
 *   which wakes it. A close, an unavailable Leaf or an expiry says so and never
 *   says proceed.
 * - The reconciler is one fiber per copy: it settles and delivers on start,
 *   on each spool change and durable request, by the next durable deadline,
 *   and every `intervalMs` while a result, delivery or failed operation needs another look.
 *
 * Options (all optional; a malformed one stops the plugin): `leaf`, the Leaf
 * binary's absolute path (default the first of /opt/homebrew/bin/leaf,
 * /usr/local/bin/leaf, ~/.cargo/bin/leaf, ~/.local/bin/leaf that exists);
 * `git` (default /usr/bin/git); `bun` and `launcher`, the manual command's
 * program and `cmd/leaf/open.ts` (default `bun` and the installed tree's
 * `current.plugins` copy); `spool`, the private root (default
 * `$XDG_STATE_HOME/opencode/leaf-review`); `intervalMs` (default 5000).
 */
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Clock, Config, Context, Duration, Effect, FileSystem, Layer, Match, Option, Path, Queue, Schema, Stream } from "effect"
import { Digest, SecureRandom } from "effect/crypto"
import * as SpoolFiles from "@dotfiles/opencode-leaf/filestore/spool"
import * as Model from "@dotfiles/opencode-leaf/model"
import * as OpenCodeCourier from "@dotfiles/opencode-leaf/opencode/courier"
import * as OpenCodeStore from "@dotfiles/opencode-leaf/opencode/store"
import * as ProcessLeaf from "@dotfiles/opencode-leaf/process/leaf"
import * as ProcessSource from "@dotfiles/opencode-leaf/process/source"
import { ChangesInput, PlanInput, sourceOf } from "@dotfiles/opencode-leaf/tools"
import { ChangeSource, Launcher, type Leaf, type ReviewStore, type Session, type Sources, Spool } from "@dotfiles/opencode-leaf/service"

export const ID = "dotfiles-opencode.leaf"
export const PLAN = "leaf_review_plan"
export const CHANGES = "leaf_review_changes"

/** Storage has no watch across processes, and Effect sleeps use elapsed rather than wall time. */
export const BACKSTOP_MS = 60 * 60 * 1_000

/** Sleep no longer than the earliest deadline, active retry, or wall-clock/peer recheck. */
const waitForPass = (pass: Model.Pass, intervalMs: number, wake: Effect.Effect<unknown>) =>
  Clock.currentTimeMillis.pipe(
    Effect.flatMap((now) => {
      const limit = Match.value(pass.poll).pipe(Match.when(true, () => Math.min(intervalMs, BACKSTOP_MS)), Match.orElse(() => BACKSTOP_MS))
      const delay = Option.match(pass.due, { onNone: () => limit, onSome: (due) => Math.min(limit, Math.max(0, due - now)) })
      return Effect.raceFirst(Effect.sleep(Duration.millis(delay)).pipe(Effect.as(false)), wake.pipe(Effect.as(true)))
    }),
  )

export const runReconciler = (reviews: Model.LeafReviews["Service"], intervalMs: number, wake: Effect.Effect<unknown>) =>
  Effect.gen(function* () {
    let pass = yield* reviews.reconcile
    while (true) {
      const nudged = yield* waitForPass(pass, intervalMs, wake)
      if (nudged) pass = yield* reviews.reconcile
      else pass = yield* reviews.reconcileAfterWait(pass)
    }
  })

export const Options = Schema.Struct({
  leaf: Schema.optionalKey(Schema.String),
  git: Schema.optionalKey(Schema.String),
  bun: Schema.optionalKey(Schema.String),
  launcher: Schema.optionalKey(Schema.String),
  spool: Schema.optionalKey(Schema.String),
  intervalMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
})
export type Options = typeof Options.Type

export type Externals = ReviewStore | Session | Spool | Sources | Leaf | SecureRandom.SecureRandom

const NOTE =
  "It returns at once with an acknowledgment (never a verdict). The owner's verdict arrives later in this session as a message `Leaf review <id> · <outcome>`; continue unrelated work or end your turn, never wait or poll."

/** Who may ask, in the line the kernel tells a subagent's cell that names the tool (mods/kernel/tools.ts `WITHHELD`). */
const WHO = `Withheld: ${Model.SUBAGENT_MESSAGE}`

export const PLAN_DESCRIPTION = `Ask the owner to review a plan (a Markdown file in this session's worktree) in Leaf. The submitted bytes are snapshotted: later edits do not change what is reviewed; to submit a revision after the verdict, call again with revises. ${NOTE}\n\n${WHO}`
export const CHANGES_DESCRIPTION = `Ask the owner to review code changes in Leaf: working (tracked, unstaged; untracked files are not in it: stage them or supply a patch), staged, branch, range or patch, each named by its kind field. The diff is snapshotted when you call. ${NOTE}\n\n${WHO}`

const home = Config.String("HOME")

/** The first of the usual places a Leaf binary sits, when one is there; else the Homebrew place, refused at a call. */
const defaultLeaf = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* home
  const candidates = ["/opt/homebrew/bin/leaf", "/usr/local/bin/leaf", path.join(dir, ".cargo", "bin", "leaf"), path.join(dir, ".local", "bin", "leaf")]
  const found = yield* Effect.filter(candidates, (candidate) => fs.exists(candidate).pipe(Effect.orElseSucceed(() => false)))
  return Option.getOrElse(Option.fromUndefinedOr(found[0]), () => "/opt/homebrew/bin/leaf")
})

/** The manual command's launcher: the installed tree's stable copy of `cmd/leaf/open.ts`. */
const defaultLauncher = Effect.gen(function* () {
  const data = yield* Config.option(Config.String("XDG_DATA_HOME"))
  const dir = yield* home
  const base = Option.getOrElse(Option.filter(data, (value) => value.startsWith("/")), () => `${dir}/.local/share`)
  return `${base}/opencode-prime/current.plugins/opencode/cmd/leaf/open.ts`
})

/** The command that opens a review by hand, from the options. */
export const launcherOf = (options: Options) =>
  Layer.effect(
    Launcher,
    Effect.gen(function* () {
      const launcher = yield* Option.match(Option.fromUndefinedOr(options.launcher), { onNone: () => defaultLauncher, onSome: Effect.succeed })
      const bun = Option.getOrElse(Option.fromUndefinedOr(options.bun), () => "bun")
      return Launcher.of({ manual: (id, generation) => Model.commandOf([bun, launcher, id, generation]) })
    }).pipe(Effect.orDie),
  )

/** The live externals: the plugin's storage and inbox, the spool on the host's files, git and Leaf on its processes. */
export const live = (ctx: Plugin.Context, options: Options) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const leaf = yield* Option.match(Option.fromUndefinedOr(options.leaf), { onNone: () => defaultLeaf, onSome: Effect.succeed })
      const spool = Option.match(Option.fromUndefinedOr(options.spool), { onNone: () => SpoolFiles.layer, onSome: SpoolFiles.layerAt })
      return Layer.mergeAll(
        OpenCodeStore.fromContext(ctx),
        OpenCodeCourier.fromContext(ctx),
        spool,
        ProcessSource.layer(Option.getOrElse(Option.fromUndefinedOr(options.git), () => "/usr/bin/git")),
        ProcessLeaf.layer(leaf),
      ).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))
    }).pipe(Effect.orDie),
  ).pipe(Layer.orDie)

/** The tool's failure, in the small public code set. */
const toolError = (refused: Model.Refused) =>
  new Tool.Error({
    message: `leaf_review: ${refused.code}: ${refused.message}${Option.match(Option.fromUndefinedOr(refused.reviewId), { onNone: () => "", onSome: (id) => ` (review ${id})` })}`,
    error: refused,
  })

/** The plugin on `externals`: OpenCode's and the host's in a server, memory doubles in the seam tests. */
export const make = <R>(externals: (ctx: Plugin.Context, options: Options) => Layer.Layer<Externals, never, R>) =>
  Plugin.define({
    id: ID,
    effect: Effect.fn("Leaf.plugin")(function* (ctx) {
      const options = yield* Schema.decodeUnknownEffect(Options)(Option.getOrElse(Option.fromNullishOr(ctx.options), () => ({}))).pipe(
        Effect.catch((error) => Effect.die(`${ID}: invalid options: ${error.message}`)),
      )
      const nudges = yield* Queue.sliding<boolean>(1)
      const nudge = Queue.offer(nudges, true).pipe(Effect.asVoid)
      const services = yield* Layer.build(Model.layerNotifying(nudge).pipe(Layer.provideMerge(Layer.mergeAll(externals(ctx, options), launcherOf(options), Digest.layerWebCrypto))))
      const reviews = Context.get(services, Model.LeafReviews)
      const spool = Context.get(services, Spool)

      const answer = (call: Model.Call, ask: Model.Ask) =>
        reviews.request(call, ask).pipe(
          Effect.onExit(() => nudge),
          Effect.map((receipt) => ({ output: receipt, content: [{ type: "text" as const, text: Model.receiptText(receipt) }] })),
          Effect.mapError(toolError),
        )

      yield* ctx.tool.transform((editor) => {
        editor.add({
          name: PLAN,
          description: PLAN_DESCRIPTION,
          input: PlanInput,
          output: Model.Receipt,
          options: { codemode: false },
          execute: (input, context) =>
            answer({ sessionID: context.sessionID, messageID: context.messageID, callID: context.id }, { kind: "plan", path: input.path, revises: Option.fromUndefinedOr(input.revises) }),
        })
        editor.add({
          name: CHANGES,
          description: CHANGES_DESCRIPTION,
          input: ChangesInput,
          output: Model.Receipt,
          options: { codemode: false },
          execute: (input, context) =>
            answer(
              { sessionID: context.sessionID, messageID: context.messageID, callID: context.id },
              { kind: "changes", source: Option.match(Option.fromUndefinedOr(input.source), { onNone: () => ChangeSource.cases.working.make({}), onSome: sourceOf }), revises: Option.fromUndefinedOr(input.revises) },
            ),
        })
      })

      const interval = Option.getOrElse(Option.fromUndefinedOr(options.intervalMs), () => 5_000)
      // Each spool change is a nudge; a watch that cannot run leaves the interval.
      yield* Effect.forkScoped(Stream.runForEach(spool.changes, () => nudge))
      yield* Effect.forkScoped(runReconciler(reviews, interval, Queue.take(nudges)))
    }),
  })

export default make(live)
