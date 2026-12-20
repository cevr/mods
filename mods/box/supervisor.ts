// The box supervisor (BoxPerSubagent.tla) over one instabox seam: one box per boxed subagent, named for its session,
// recorded BEFORE its create call, created in ticket order under the cap, removed when its subagent ends only after
// what must leave the box (the pushed branch and the request file) is checked, and dropped from the record only after
// list() shows the box gone. A restart forgets everything but the record (record.ts) and rebuilds from it and list().
import { Cause, Clock, Deferred, Effect, Exit, Layer, Match, Option, Result, Schema, Semaphore } from "effect"
import { setupTimeoutOf } from "./carry.ts"
import { boxNameOf, type BoxName, type BoxSpec, type BoxInfo, type ExecResult, type Instabox, InstaboxFailure, lineageOf, ROOT_HOST, secretsForRole, type SessionID } from "./instabox.ts"
import { type BoxEntry, type BoxRecord, type Ending, type Outcome, type Pending, type RecordedConfig, RecordStore, memoryRecord } from "./record.ts"
import { BoxFailed, Boxes, DEFAULT_CAP, HomePathRefused, type BoxConfig, type ChannelResult, type SessionState, type SessionStatus, type ToolCall, type ToolResult } from "./service.ts"

/** Where the subagent's request file is written in its box before the box is removed. */
export const REQUEST_FILE = ".box/request.json"

/** The request file: which session's box, and how its subagent ended. */
const RequestFile = Schema.Struct({ session: Schema.String, box: Schema.String, outcome: Schema.String })
const requestText = Schema.encodeSync(Schema.fromJsonString(RequestFile))

/**
 * What moves between the home and a box: the workspace goes in after create, before the box is ready; the branch and
 * the unit's files come home before remove. Without one the removal pushes and checks inside the box (leave below).
 */
export interface Carry {
  readonly into: (box: BoxName, config: RecordedConfig) => Effect.Effect<void, BoxFailed>
  readonly out: (box: BoxName, config: RecordedConfig) => Effect.Effect<void, BoxFailed>
}

export interface SupervisorOptions {
  /** The workspace in and the work out; the in-box push and check when absent. */
  readonly carry?: Carry
  readonly cap?: number
  /** The durable record; a record kept in this process only when absent. */
  readonly record?: RecordStore["Service"]
  /**
   * This home's root id in its boxes' lineage (ROOT_HOST when absent). A listed box whose metadata names this root and
   * this home as its starter, and which the record does not name (its record was lost), is ours and is removed.
   */
  readonly root?: string
  /** How long a box listed "creating" that this process did not make is waited for (CREATE_WAIT_MS when absent). */
  readonly createWaitMs?: number
}

/**
 * How long a box still "creating" when this home adopts it (its create call went with a home restart) is waited for:
 * a boxed call's patience (cmd/box/server.ts PATIENCE_TRIES x 3 s). Past it the box is removed and made again once;
 * a second one past it ends the start by name, its box removed.
 */
export const CREATE_WAIT_MS = 600_000

/** How many creates a start gets: a create refused this often ends its start, and its calls fail with the refusal. */
export const CREATE_TRIES = 3

/** How many boxes one child gets in its life: a box that keeps going away ends the start, never a create loop. */
export const CREATE_LIMIT = 3

const failedWith = (error: InstaboxFailure): BoxFailed =>
  new BoxFailed({ reason: Option.match(Option.fromUndefinedOr(error.message), { onNone: () => error.kind, onSome: (message) => `${error.kind}: ${message}` }) })

/** A path the box tool may not take: absolute, the home's ~, or one that climbs out with "..". */
const isHomePath = (path: string): boolean =>
  path === "" || path.startsWith("/") || path.startsWith("~") || path.split("/").some((segment) => segment === "..")

const SAFE_WORD = /^[A-Za-z0-9._/+][A-Za-z0-9._/+-]*$/
const quoted = (word: string): string => {
  if (SAFE_WORD.test(word)) return word
  return `'${word.replaceAll("'", `'\\''`)}'`
}

/** The argv that prints a relative path's bytes inside the box, as base64 (exact over a text channel). */
const readArgv = (path: string): ReadonlyArray<string> => ["sh", "-c", `base64 < ${quoted(path)}`]

/** The argv that writes stdin to a relative path inside the box. */
const writeArgv = (path: string): ReadonlyArray<string> => {
  const slash = path.lastIndexOf("/")
  const write = `cat > ${quoted(path)}`
  if (slash <= 0) return ["sh", "-c", write]
  return ["sh", "-c", `mkdir -p ${quoted(path.slice(0, slash))}; ${write}`]
}

/** The create call's spec: a worker unless the orchestrator names its role; the create credential never on a worker. */
const specOf = (root: string, entry: BoxEntry): BoxSpec => {
  const config = entry.config
  const role = Option.getOrElse(Option.fromUndefinedOr(config.role), () => "worker" as const)
  const lineage = { root, parent: ROOT_HOST, session: entry.session }
  return { name: entry.name, role, secrets: secretsForRole(role, config.secrets), snapshot: config.snapshot, template: config.template, vcpus: config.vcpus, memMib: config.memMib, lineage }
}

const recordedOf = (config: BoxConfig): RecordedConfig => ({
  role: config.role,
  snapshot: config.snapshot,
  template: config.template,
  secrets: [...config.secrets],
  vcpus: config.vcpus,
  memMib: config.memMib,
  repo: config.repo,
  setup: config.setup,
  setupTimeoutSeconds: config.setupTimeoutSeconds,
  diskGb: config.diskGb,
  workspace: config.workspace,
})

const ranOf = (result: ExecResult): ToolResult => ({ kind: "ran", exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr })

const withoutReason = (entry: BoxEntry): BoxEntry => ({
  session: entry.session,
  name: entry.name,
  config: entry.config,
  phase: entry.phase,
  ending: entry.ending,
  failed: entry.failed,
})
const isLive = (entry: BoxEntry): boolean => entry.ending === "live"
const without = (list: ReadonlyArray<Pending>, session: SessionID) => list.filter((item) => item.session !== session)
const entryOf = (record: BoxRecord, session: SessionID): Option.Option<BoxEntry> =>
  Option.fromUndefinedOr(record.boxes.find((entry) => entry.session === session))
const withEntry = (record: BoxRecord, session: SessionID, change: (entry: BoxEntry) => BoxEntry): BoxRecord => ({
  ...record,
  boxes: record.boxes.map((entry) => {
    if (entry.session === session) return change(entry)
    return entry
  }),
})
const dropEntry = (record: BoxRecord, session: SessionID): BoxRecord => ({ ...record, boxes: record.boxes.filter((entry) => entry.session !== session) })
/** A start whose box could not be had goes to the BACK of the queue with a new ticket (CreateFail); an ended one is dropped. */
const requeue = (record: BoxRecord, session: SessionID): BoxRecord =>
  Option.match(entryOf(record, session), {
    onNone: () => record,
    onSome: (entry) => {
      const dropped = dropEntry(record, session)
      if (!isLive(entry)) return dropped
      return { ...dropped, queue: [...without(dropped.queue, session), { session, config: entry.config }] }
    },
  })

const make = Effect.fnUntraced(function* (instabox: Instabox, options: SupervisorOptions) {
  const cap = Option.getOrElse(Option.fromUndefinedOr(options.cap), () => DEFAULT_CAP)
  const root = Option.getOrElse(Option.fromUndefinedOr(options.root), () => ROOT_HOST)
  const store = Option.getOrElse(Option.fromUndefinedOr(options.record), () => memoryRecord())
  const read = Effect.mapError(store.read, (error) => new BoxFailed({ reason: `record unreadable: ${error.message}` }))
  const permit = yield* Semaphore.make(1)
  let record = yield* read
  // Forgotten on a restart: which boxes this process has seen up (adopted), its creates in flight, who waits, how
  // sessions with no box entry ended.
  const adopted = new Set<SessionID>()
  const inflight = new Set<SessionID>()
  const waiting = new Set<SessionID>()
  const ended = new Map<SessionID, Outcome>()
  /** The last reconcile's provider failure (instabox could not list), until a list succeeds. */
  let unreachable: Option.Option<string> = Option.none()
  /** Each child's boxes made in this process (the churn guard). */
  const boxesMade = new Map<SessionID, number>()
  /**
   * A list taken before a start's box was recorded or made cannot show it: each record and each made box takes the
   * next generation, and a reconcile whose list began at an earlier one requeues no such start (it is a stale list,
   * not a lost box). Without this, a waiting call's pass that listed before the create requeued the start, the reaper
   * took its box for a lost one, and the start made it again (one create, a remove, another create).
   */
  let generation = 0
  const madeAt = new Map<SessionID, number>()
  const mark = (session: SessionID) => void madeAt.set(session, ++generation)
  /** Each removal in flight: a second pass that reaches the same removing box waits for it instead of its own rm. */
  const removals = new Map<SessionID, Deferred.Deferred<void, BoxFailed>>()
  /** Each start's refused creates: how many, and the last refusal's words. */
  const refusals = new Map<SessionID, { readonly count: number; readonly reason: string }>()
  const createWait = Option.getOrElse(Option.fromUndefinedOr(options.createWaitMs), () => CREATE_WAIT_MS)
  /** When this process first listed each adopted box still "creating", and the starts whose box was made again for it. */
  const creatingSince = new Map<SessionID, number>()
  const remade = new Set<SessionID>()
  /** The boxes this pass removed for being made too long: its list still shows them, and they are not lost ones. */
  const removedThisPass = new Set<BoxName>()

  /** Change the record: written whole to the store first, kept in memory only once it is durable. */
  const commit = (change: (current: BoxRecord) => BoxRecord) =>
    permit.withPermits(1)(
      Effect.gen(function* () {
        const next = change(record)
        if (next === record) return
        yield* Effect.mapError(store.write(next), (error) => new BoxFailed({ reason: `record unwritable: ${error.message}` }))
        record = next
      }),
    )

  const listed = Effect.mapError(instabox.list(), failedWith)

  const markFailed = (session: SessionID) => commit((current) => withEntry(current, session, (entry) => ({ ...entry, failed: true })))

  /** RemovedMeansRemoved: the entry leaves the record only when list() no longer shows the box. */
  const confirmGone = (entry: BoxEntry) =>
    Effect.gen(function* () {
      const boxes = yield* listed
      if (boxes.some((box) => box.name === entry.name)) return yield* markFailed(entry.session)
      adopted.delete(entry.session)
      return yield* commit((current) => dropEntry(current, entry.session))
    })

  /** What must leave the box before it goes: the branch pushed, the request file written, both checked. */
  const leave = (entry: BoxEntry): ReadonlyArray<{ readonly argv: ReadonlyArray<string>; readonly stdin: string }> => {
    const branch = `refs/heads/${entry.name}`
    const request = requestText({ session: entry.session, box: entry.name, outcome: entry.ending })
    return [
      { argv: ["sh", "-c", `git push origin HEAD:${branch}`], stdin: "" },
      { argv: ["sh", "-c", `mkdir -p .box && cat > ${REQUEST_FILE}`], stdin: `${request}\n` },
      { argv: ["sh", "-c", `git ls-remote origin ${branch} | grep -q . && test -f ${REQUEST_FILE}`], stdin: "" },
    ]
  }

  /**
   * Push the branch, write the request file, check both, remove, then check the box is gone. Any step that fails
   * leaves the entry removing and marked failed (visible); the next reconcile retries it. A box already gone is
   * confirmed by list() alone.
   */
  const leftInBox = (entry: BoxEntry): Effect.Effect<"left" | "gone" | "stuck"> =>
    Effect.gen(function* () {
      for (const step of leave(entry)) {
        const ran = yield* Effect.result(instabox.exec(entry.name, step.argv, step.stdin))
        if (ran._tag === "Failure") {
          if (ran.failure.kind === "box-missing") return "gone"
          return "stuck"
        }
        if (ran.success.exitCode !== 0) return "stuck"
      }
      return "left"
    })

  /** With a carry, what must leave comes home through it; a carry that fails on a box list() no longer shows is gone. */
  const left = (entry: BoxEntry): Effect.Effect<"left" | "gone" | "stuck"> =>
    Option.match(Option.fromUndefinedOr(options.carry), {
      onNone: () => leftInBox(entry),
      onSome: (carry) => Effect.match(carry.out(entry.name, entry.config), { onFailure: () => "gone" as const, onSuccess: () => "left" as const }),
    })

  const removeBox = (entry: BoxEntry): Effect.Effect<void, BoxFailed> =>
    Effect.suspend(() =>
      Option.match(Option.fromUndefinedOr(removals.get(entry.session)), {
        onSome: Deferred.await,
        onNone: () =>
          Effect.gen(function* () {
            // The removal runs on its own: a caller that is interrupted (the host ends the idle hook of a session it
            // deletes) never leaves it half done, its waiters (every later pass) waiting for ever.
            const done = yield* Deferred.make<void, BoxFailed>()
            removals.set(entry.session, done)
            yield* Effect.forkDetach(
              Effect.flatMap(Effect.exit(removeOnce(entry)), (exit) => Effect.andThen(Effect.sync(() => void removals.delete(entry.session)), Deferred.done(done, exit))),
            )
            return yield* Deferred.await(done)
          }),
      }),
    )

  const removeOnce = (entry: BoxEntry): Effect.Effect<void, BoxFailed> =>
    Effect.gen(function* () {
      const carried = yield* left(entry)
      // A deleted session's box goes whether or not its work could leave it: no one is left to hand it to.
      let outcome = carried
      if (entry.ending === "deleted") outcome = "left"
      // confirmGone drops an entry only when list() no longer shows its box, and marks a listed one failed (retried).
      if (outcome === "gone") return yield* confirmGone(entry)
      if (outcome === "stuck") return yield* markFailed(entry.session)
      const removed = yield* Effect.result(instabox.remove(entry.name))
      if (removed._tag === "Failure" && removed.failure.kind !== "box-missing") return yield* markFailed(entry.session)
      return yield* confirmGone(entry)
    }).pipe(Effect.catch((error) => Effect.andThen(Effect.ignore(markFailed(entry.session)), Effect.fail(error))))

  /** The entry enters removing (written first) and its removal runs; a failed removal stays visible for the next pass. */
  const startRemoving = (entry: BoxEntry, ending: Ending) =>
    Effect.gen(function* () {
      const removing: BoxEntry = { ...entry, phase: "removing", ending }
      adopted.delete(entry.session)
      yield* commit((current) => withEntry(current, entry.session, () => removing))
      yield* Effect.ignore(removeBox(removing))
    })

  /** The subagent ended: a box it has enters removing now; a create in flight removes its box when it answers. */
  const end = (session: SessionID, outcome: Outcome) =>
    Effect.gen(function* () {
      ended.set(session, outcome)
      waiting.delete(session)
      // Decided inside the commit, from the record as it is then: an end that comes while a pass's write is in flight
      // (the start moving from the queue to its box) is never lost to a stale read, and its box never outlives it.
      let removing = Option.none<BoxEntry>()
      yield* commit((current) =>
        Option.match(entryOf(current, session), {
          onNone: () => {
            if (![...current.held, ...current.queue].some((pending) => pending.session === session)) return current
            return { ...current, held: without(current.held, session), queue: without(current.queue, session) }
          },
          onSome: (found) => {
            // A session deleted while its box is being removed (its hand-back under way): the box goes even if nothing can leave it.
            if (found.phase === "removing") {
              if (outcome !== "deleted" || found.ending === "deleted") return current
              return withEntry(current, session, (item) => ({ ...item, ending: "deleted" }))
            }
            let ending: Ending = found.ending
            if (isLive(found)) ending = outcome
            if (found.phase === "creating") return withEntry(current, session, (item) => ({ ...item, ending }))
            const leaving: BoxEntry = { ...found, phase: "removing", ending }
            removing = Option.some(leaving)
            return withEntry(current, session, () => leaving)
          },
        }),
      )
      for (const leaving of Option.toArray(removing)) {
        adopted.delete(session)
        yield* Effect.ignore(removeBox(leaving))
      }
    })

  /**
   * A created box is ready once its disk is sized (when asked), the workspace is in it and its setup has run. A
   * failure leaves the box creating and marked failed with the reason (visible; its tools fail with that reason),
   * and the next reconcile tries again.
   */
  const preparing = new Map<SessionID, Deferred.Deferred<void>>()
  const ready = (entry: BoxEntry) =>
    Effect.gen(function* () {
      // Two reconciles can reach the same creating box (a waiting call's pass and the start's): one prepares it, the
      // other waits for that pass instead of carrying into the same box twice.
      const inFlight = Option.fromUndefinedOr(preparing.get(entry.session))
      if (Option.isSome(inFlight)) return yield* Deferred.await(inFlight.value)
      const done = yield* Deferred.make<void>()
      preparing.set(entry.session, done)
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const prepared = yield* Effect.exit(
            Effect.gen(function* () {
              for (const diskGb of Option.toArray(Option.fromUndefinedOr(entry.config.diskGb))) {
                const resize = Option.fromUndefinedOr(instabox.resize)
                if (Option.isNone(resize)) return yield* new BoxFailed({ reason: `diskGb ${diskGb}: this instabox seam cannot resize the box's disk` })
                yield* Effect.mapError(resize.value(entry.name, diskGb), failedWith)
              }
              for (const carry of Option.toArray(Option.fromUndefinedOr(options.carry))) yield* carry.into(entry.name, entry.config)
            }),
          )
          if (Exit.isFailure(prepared)) {
            if (Cause.hasInterruptsOnly(prepared.cause)) return yield* Effect.interrupt
            const reason = Option.match(Cause.findErrorOption(prepared.cause), {
              onNone: () => Cause.pretty(prepared.cause),
              onSome: (failure) => failure.reason,
            })
            return yield* commit((current) => withEntry(current, entry.session, (item) => ({ ...item, failed: true, reason })))
          }
          adopted.add(entry.session)
          return yield* commit((current) => withEntry(current, entry.session, (item) => withoutReason({ ...item, phase: "ready", failed: false })))
        }),
        Effect.gen(function* () {
          preparing.delete(entry.session)
          yield* Deferred.done(done, Exit.void)
        }),
      )
    })

  const create = (entry: BoxEntry) =>
    Effect.gen(function* () {
      // The churn guard: a child whose boxes keep going away gets at most CREATE_LIMIT of them, then its start ends.
      const before = Option.getOrElse(Option.fromUndefinedOr(boxesMade.get(entry.session)), () => 0)
      if (before >= CREATE_LIMIT) {
        refusals.set(entry.session, { count: CREATE_TRIES, reason: `${CREATE_LIMIT} boxes were made for this child and each went away; its start ends here` })
        return yield* commit((current) => dropEntry(current, entry.session))
      }
      inflight.add(entry.session)
      const made = yield* Effect.result(instabox.create(specOf(root, entry))).pipe(Effect.ensuring(Effect.sync(() => void inflight.delete(entry.session))))
      if (made._tag === "Failure") {
        const count = Option.getOrElse(Option.map(Option.fromUndefinedOr(refusals.get(entry.session)), (seen) => seen.count), () => 0) + 1
        refusals.set(entry.session, { count, reason: failedWith(made.failure).reason })
        // A start whose creates are refused CREATE_TRIES times ends: retrying a refused create forever only burns calls.
        if (count >= CREATE_TRIES) return yield* commit((current) => dropEntry(current, entry.session))
        return yield* commit((current) => requeue(current, entry.session))
      }
      refusals.delete(entry.session)
      boxesMade.set(entry.session, before + 1)
      mark(entry.session)
      const now = entryOf(record, entry.session)
      if (Option.isNone(now)) return
      if (!isLive(now.value)) return yield* startRemoving(now.value, now.value.ending)
      return yield* ready(entry)
    })

  /** An adopted box listed "creating" past createWait is removed and made again once; then its start ends by name. */
  const stillCreating = (entry: BoxEntry) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const since = Option.getOrElse(Option.fromUndefinedOr(creatingSince.get(entry.session)), () => now)
      creatingSince.set(entry.session, since)
      if (now - since < createWait) return
      creatingSince.delete(entry.session)
      yield* Effect.ignore(instabox.remove(entry.name))
      removedThisPass.add(entry.name)
      if (!remade.has(entry.session)) {
        remade.add(entry.session)
        return yield* commit((current) => requeue(current, entry.session))
      }
      refusals.set(entry.session, { count: CREATE_TRIES, reason: `the box stayed "creating" past ${createWait / 1000} s, twice; its start ends here` })
      return yield* commit((current) => dropEntry(current, entry.session))
    })

  /** A box the record names is adopted when list() shows it; its start is requeued when it does not (a create lost to a restart, or a lost box). */
  const adopt = (states: ReadonlyMap<BoxName, BoxInfo["state"]>, listedAt: number) =>
    Effect.gen(function* () {
      const names = new Set(states.keys())
      for (const entry of record.boxes) {
        if (entry.phase === "removing" || inflight.has(entry.session)) continue
        // A list begun before this start's box was recorded or made says nothing of it.
        if (!names.has(entry.name) && Option.getOrElse(Option.fromUndefinedOr(madeAt.get(entry.session)), () => 0) > listedAt) continue
        if (!names.has(entry.name)) {
          adopted.delete(entry.session)
          yield* commit((current) => requeue(current, entry.session))
          continue
        }
        if (!isLive(entry)) {
          yield* commit((current) => withEntry(current, entry.session, (item) => ({ ...item, phase: "removing" })))
          continue
        }
        // A box still being made (its create call went with a restart): waited for, never carried into yet.
        if (entry.phase === "creating" && states.get(entry.name) === "creating") {
          yield* stillCreating(entry)
          continue
        }
        creatingSince.delete(entry.session)
        if (entry.phase === "creating") {
          yield* ready(entry)
          continue
        }
        adopted.add(entry.session)
      }
    })

  /**
   * A box whose record was lost: listed, its metadata naming this home as its root and starter (lineageOf checks the
   * name against it), and no entry naming it. It is ours and nothing will reap it, so it is removed now.
   */
  const reapLost = (boxes: ReadonlyArray<BoxInfo>) =>
    Effect.gen(function* () {
      const lost = boxes.filter(
        (box) =>
          Option.exists(lineageOf(box), (lineage) => lineage.root === root && lineage.parent === ROOT_HOST) &&
          !record.boxes.some((entry) => entry.name === box.name) &&
          box.state !== "removing",
      )
      if (lost.length === 0) return
      // The durable record, read again: a box another supervisor over the same record (another plugin instance, a
      // create this one has not heard of) names is never taken for lost. Only a box no record names is reaped.
      const durable = yield* read
      yield* Effect.forEach(
        lost.filter((box) => !durable.boxes.some((entry) => entry.name === box.name)),
        (box) => Effect.ignore(instabox.remove(box.name)),
        { discard: true },
      )
    })

  const reconcile = Effect.gen(function* () {
    const listedAt = generation
    // A provider that cannot list (not signed in, unreachable) makes no box: a waiting call says so instead of waiting.
    const boxes = yield* listed.pipe(
      Effect.tapError((error) => Effect.sync(() => void (unreachable = Option.some(error.reason)))),
      Effect.tap(() => Effect.sync(() => void (unreachable = Option.none()))),
    )
    removedThisPass.clear()
    yield* adopt(new Map(boxes.map((box) => [box.name, box.state] as const)), listedAt)
    yield* reapLost(boxes.filter((box) => !removedThisPass.has(box.name)))
    const removing = record.boxes.filter((entry) => entry.phase === "removing")
    yield* Effect.forEach(removing, (entry) => Effect.ignore(removeBox(entry)), { concurrency: cap, discard: true })
    // CapHolds: boxes that exist or are being created (removing ones too) never exceed the cap; the batch is the
    // front of the queue, so no later ticket creates while an earlier one waits. The batch is recorded before create.
    // The batch is taken inside the commit, from the record as it is then: two passes at once (the start's, the loop's,
    // a waiting call's) never take the same start, so a child gets one create (OneCreatePerChild).
    let batch: ReadonlyArray<BoxEntry> = []
    yield* commit((current) => {
      const free = Math.max(0, cap - current.boxes.length)
      batch = current.queue
        .slice(0, free)
        .map((pending): BoxEntry => ({ session: pending.session, name: boxNameOf(pending.session, ROOT_HOST, root), config: pending.config, phase: "creating", ending: "live", failed: false }))
      const taken = new Set(batch.map((entry) => entry.session))
      for (const session of taken) mark(session)
      return { ...current, queue: current.queue.filter((pending) => !taken.has(pending.session)), boxes: [...current.boxes, ...batch] }
    })
    yield* Effect.forEach(batch, create, { concurrency: cap, discard: true })
  })

  const reasonOf = (error: InstaboxFailure): Effect.Effect<ToolResult, BoxFailed> => {
    if (error.kind === "cert-expired") return Effect.succeed({ kind: "waited", reason: "cert-expired" })
    if (error.kind === "box-paused") return Effect.succeed({ kind: "waited", reason: "box-paused" })
    if (error.kind === "box-missing") return Effect.succeed({ kind: "failed", reason: "box-not-ready" })
    return Effect.fail(failedWith(error))
  }

  const execOf = (box: BoxName, call: ToolCall): Effect.Effect<ToolResult, InstaboxFailure> => {
    if (call.tool === "write") return Effect.map(instabox.exec(box, writeArgv(call.path), call.content), ranOf)
    if (call.tool === "read")
      return Effect.map(instabox.exec(box, readArgv(call.path)), (result): ToolResult => {
        const bytes = Uint8Array.from(Buffer.from(result.stdout, "base64"))
        return { kind: "ran", exitCode: result.exitCode, stdout: new TextDecoder().decode(bytes), stderr: result.stderr, bytes }
      })
    return Effect.map(instabox.exec(box, call.argv, call.stdin), ranOf)
  }

  /** NoBoxlessRun: a call runs in the session's own box or waits/fails with a named reason; never on the home host. */
  /** The session's ready box, or why there is none now: it waits (coming) or failed, by name. */
  const readyBox = (session: SessionID): Result.Result<BoxName, Exclude<ToolResult, { readonly kind: "ran" }>> => {
    const entry = entryOf(record, session)
    if (Option.isNone(entry))
      return Result.fail(
        Option.match(Option.fromUndefinedOr(refusals.get(session)), {
          // A start not yet admitted (the host runs the child before its tool answers) or waiting its turn under the
          // cap: its box is coming, so the call waits for it.
          onNone: (): Exclude<ToolResult, { readonly kind: "ran" }> => {
            const pending = [...record.held, ...record.queue].some((each) => each.session === session)
            if (pending && Option.isSome(unreachable)) return { kind: "failed", reason: "box-not-ready", detail: unreachable.value }
            if (pending) return { kind: "waited", reason: "box-not-ready" }
            return { kind: "failed", reason: "box-not-ready" }
          },
          onSome: (refused): Exclude<ToolResult, { readonly kind: "ran" }> => ({ kind: "failed", reason: "create-failed", detail: refused.reason }),
        }),
      )
    if (entry.value.phase === "removing" || !isLive(entry.value)) return Result.fail({ kind: "failed", reason: "box-removing" })
    // A start whose carry or setup failed says why: a call (a tool, the kernel's channel) reads that reason, by name.
    if (entry.value.phase === "creating")
      return Result.fail(
        Option.match(Option.fromUndefinedOr(entry.value.reason), {
          // The box exists: its reason is the failed carry in (resize, carry, setup), never "no box yet".
          onSome: (why): Exclude<ToolResult, { readonly kind: "ran" }> => ({ kind: "failed", reason: "carry-failed", detail: why }),
          onNone: () => ({ kind: "waited", reason: "box-creating" }),
        }),
      )
    return Result.succeed(entry.value.name)
  }

  const tool = (session: SessionID, call: ToolCall) =>
    Effect.gen(function* () {
      if (call.tool !== "shell" && isHomePath(call.path)) return yield* new HomePathRefused({ path: call.path })
      const box = readyBox(session)
      if (Result.isFailure(box)) return box.failure satisfies ToolResult
      return yield* Effect.matchEffect(execOf(box.success, call), { onFailure: reasonOf, onSuccess: Effect.succeed })
    })

  /** A channel to argv in the session's own box, ready or not, as a call is; a seam with no channel fails by name. */
  const channel = (session: SessionID, argv: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const box = readyBox(session)
      if (Result.isFailure(box)) return box.failure satisfies ChannelResult
      const made = Option.match(Option.fromUndefinedOr(instabox.tunnel), {
        onNone: () => Effect.fail(new InstaboxFailure({ kind: "exec-failed", message: "this instabox seam makes no channel" })),
        onSome: (tunnel) => tunnel(box.success, argv),
      })
      return yield* Effect.matchEffect(made, {
        onFailure: (error) =>
          Effect.flatMap(reasonOf(error), (said) =>
            Match.value(said).pipe(
              Match.when({ kind: "ran" }, () => Effect.fail(failedWith(error))),
              Match.orElse((reason) => Effect.succeed<ChannelResult>(reason)),
            ),
          ),
        onSuccess: (home) => Effect.succeed<ChannelResult>({ kind: "channel", argv: home }),
      })
    })

  const boxStatus = (session: SessionID, entry: BoxEntry): SessionStatus => {
    if (entry.ending !== "live") return entry.ending
    if (entry.phase === "creating") return "creating"
    if (!adopted.has(session)) return "queued"
    if (waiting.has(session)) return "waiting"
    return "running"
  }

  const statusOf = (session: SessionID): SessionStatus =>
    Option.match(Option.fromUndefinedOr(ended.get(session)), {
      onSome: (outcome) => outcome,
      onNone: () =>
        Option.match(entryOf(record, session), {
          onSome: (entry) => boxStatus(session, entry),
          onNone: () => {
            if (record.held.some((pending) => pending.session === session)) return "held"
            if (record.queue.some((pending) => pending.session === session)) return "queued"
            return "unknown"
          },
        }),
    })

  const state = (session: SessionID) =>
    Effect.sync((): SessionState => {
      const entry = entryOf(record, session)
      const rank = record.queue.findIndex((pending) => pending.session === session)
      return {
        status: statusOf(session),
        box: Option.map(entry, (found) => found.name),
        recorded: Option.isSome(entry),
        ticket: Option.map(Option.liftPredicate(rank, (index) => index >= 0), (index) => index + 1),
      }
    })

  const known = (session: SessionID) =>
    Option.isSome(entryOf(record, session)) || record.held.some((pending) => pending.session === session) || record.queue.some((pending) => pending.session === session)

  return Boxes.of({
    request: (session, config, requestOptions) =>
      Effect.gen(function* () {
        if (known(session)) return
        // OneBoxOneSubagent: a session that ended never gets a box again.
        if (ended.has(session)) return yield* new BoxFailed({ reason: `session ${session} ended` })
        // A setup limit outside 1..3600 is refused here, before any box is made.
        yield* setupTimeoutOf(config.setupTimeoutSeconds)
        const pending: Pending = { session, config: recordedOf(config) }
        const held = Option.getOrElse(Option.flatMap(Option.fromUndefinedOr(requestOptions), (given) => Option.fromUndefinedOr(given.held)), () => false)
        if (held) return yield* commit((current) => ({ ...current, held: [...current.held, pending] }))
        return yield* commit((current) => ({ ...current, queue: [...current.queue, pending] }))
      }),
    admit: (session) =>
      commit((current) =>
        Option.match(Option.fromUndefinedOr(current.held.find((pending) => pending.session === session)), {
          onNone: () => current,
          onSome: (held) => ({ ...current, held: without(current.held, session), queue: [...current.queue, held] }),
        }),
      ),
    reconcile: () => reconcile,
    tool,
    channel,
    wait: (session) => Effect.sync(() => void waiting.add(session)),
    wake: (session) => Effect.sync(() => void waiting.delete(session)),
    handBack: (session) => end(session, "handback"),
    cancel: (session) => end(session, "cancelled"),
    sessionDeleted: (session) => end(session, "deleted"),
    recorded: () => Effect.sync(() => [...new Set([...record.held, ...record.queue, ...record.boxes].map((each) => each.session))]),
    restart: () =>
      permit.withPermits(1)(
        Effect.gen(function* () {
          record = yield* read
          adopted.clear()
          inflight.clear()
          waiting.clear()
          ended.clear()
        }),
      ),
    state,
  })
})

/** The box supervisor over one instabox seam, its record in `options.record` (in this process when absent). */
export const layer = (instabox: Instabox, options: SupervisorOptions = {}): Layer.Layer<Boxes, BoxFailed> => Layer.effect(Boxes, make(instabox, options))