// The handle registry at work, in the wakes plugin. Every change goes through the `Handles` decider
// (handle.ts): decide, commit the changed handles to the wake store, then act — send a letter, set the
// one timer of a burst, say what was cancelled. A letter's delivery id is in `Claimed`, so a send that
// stopped short goes again under the same id and the host's inbox keeps one (H1).
//
// - The claim: at once when the session's turn runs (the letter joins it, H9), else one one-shot timer per
//   session at what is due next: the first settle plus the window (H6), a turn's batch once whole, or its cap after
//   the turn's end (H12; the host's execution end is `ended`); a schedule wakes a sleeping timer to read it anew.
//   Never a poll (W5a). The one thing looked at again is a process whose end no event tells (`follow`), while a lost cell waits on it.
// - What a restart lost starts a turn only while its session's work is open, which the host says as the letter is claimed
//   (`awaited`, H14); else the letter waits in the host's inbox, which outlives a restart, for the session's next turn.
// - A send the host refuses for an archived session parks the letter; it goes again, under its id,
//   when the session is back or at the next instance start, never in a loop. A deleted session's go.
// - Ownership (H4): each handle names the instance that runs its work, `<server id>/<location>/<epoch>`.
//   This instance's own end retires its open calls (`lost`); at its start, and when a session's handles
//   are read, it retires every other owner proven dead: the same server and location at an earlier
//   epoch, or a server that no longer runs, or that this one took over from (`replaced`). Nothing else retires a call,
//   and no timer does.
// - A call's value is kept in this instance's memory only (at most VALUE_BYTES each and SESSION_BYTES
//   per session; past that it reads `Unavailable`), never in the store (a running cell's is, below). Its letter carries it when its JSON is
//   at most VALUE_CHARS (handle.ts), else says how long it is and how to read it; a running cell's, whole.
//
// - What a call started: each shell the host reports created (`seen`) for a session's open call that runs
//   that command, started after the call did, is recorded on the call's handle with its pid and the OS's
//   start time of that pid. A call that ends, or answers with work its tool reports itself (handed on),
//   drops the record: what it started is its tool's to report. A call lost (its owner's end) or cancelled
//   still holding some is reaped: each pid alive, still its group's leader and with the recorded start time
//   gets TERM on its group, then KILL after GRACE_MS; any guard failing leaves it alone. The letter of a lost
//   call waits for its reap and says what it found. A reap owed by a server that went is done at the next
//   start. A shell the host still reports itself is never on a lost handle's record, so it is never touched.
//
// - A running cell's row (handle.ts `isCell`) goes with the delivery of its letter, or its stop. Until then it holds what
//   the cell ended with (at most VALUE_BYTES), so a server that dies between the settle and the letter loses none of it.
//   The value stays in this instance's memory like any call's, so `get` still reads it; after a restart its id is unknown.
//
// The registry opens only `call` and `land` (H8): no path here sends for an entry, a shell or a subagent.
import { Clock, Context, Deferred, Duration, Effect, Exit, FiberMap, FiberSet, Layer, Option, Predicate, Ref, Schema, Semaphore, Struct } from "effect"
import { isAwaited, type Standing } from "./awaited.ts"
import * as Handles from "./handle.ts"
import { Courier, replaced, type ServerRecord, WakeStore } from "./service.ts"

/** Where this instance runs, and the host's facts the registry reads at the moment it decides. */
export interface Config {
  /** Whether all the input the session has not read waits in its queue. */
  readonly queued?: (session: string) => boolean
  /** The server's id (`Config.server`) and this plugin's location; the instance's epoch there is the store's next one, taken as it starts. */
  readonly server: string
  readonly location: string
  /** Whether the server by `id` still runs: a fact of its process, not a timer. */
  readonly live: (id: string) => Effect.Effect<boolean>
  /** What this server says of itself: kept as the instance starts, for the next server to read (`replaced`). None: a peer. */
  readonly self?: ServerRecord
  /** Whether a turn of the session runs now (or a compaction, or the owner's prompt waits). */
  readonly busy: (sessionID: string) => Effect.Effect<boolean>
  /** When the session's running turn started; none when no turn runs. The calls a turn leaves running are one batch (H12); without it each call keeps the burst window (H6). */
  readonly turn?: (sessionID: string) => Effect.Effect<Option.Option<number>>
  /** The handles a stop or a cancel ended: their work is to be interrupted by whoever runs it. */
  readonly cancelled?: (ids: ReadonlyArray<string>) => Effect.Effect<void>
  /**
   * Asks the owner of these open handles, an earlier instance of this server, to leave them before they are told as lost:
   * it may run yet, and takes no more ends for them. `answered`: over once it left, or had its time; else told alone.
   */
  readonly lost?: (ids: ReadonlyArray<string>, answered: boolean) => Effect.Effect<void>
  /** What the host says of whether the session's work is open. None, or left out: it cannot say, and a loss wakes its session. */
  readonly awaited?: (session: string) => Effect.Effect<Option.Option<Standing>>
  /**
   * What became of the shell a lost cell of `session` waited on (`Asked`: when this asks; `runs`: its process is still
   * there, which is asked of as a turn starts only; `left`: whether anything it started is). None: not to be said yet. Left out: the host's notice of an ended
   * one is in the turn that starts, and past that nothing is known.
   */
  readonly fate?: (session: string, shell: Handles.Process, asked: Asked, runs: boolean, left: Effect.Effect<Left>) => Effect.Effect<Option.Option<Handles.ShellFate>>
  /** Whether the session has the job tool: its letter of a cut command then names it. None, or left out: it has not. */
  readonly job?: (session: string) => Effect.Effect<boolean>
  /** The host's processes: how a recorded pid is found again, and how its group is signalled. None: nothing is ever found alive. */
  readonly processes?: Processes
}

/** A process as the OS shows it now: its start time and its process group. */
export interface Found {
  readonly start: string
  readonly group: number
}

/** Whether any process of a command is left; `unknown`: the OS did not say. */
export type Left = "gone" | "running" | "unknown"

/** The host's processes, as the reap reads and signals them. */
export interface Processes {
  /** The live process `pid`, if there is one. */
  readonly find: (pid: number) => Effect.Effect<Option.Option<Found>>
  /** Whether a process of the group `group` is left, its leader or not. Left out: that is not known. */
  readonly left?: (group: number) => Effect.Effect<Left>
  /** Signal the process group `group` (a recorded, confirmed leader's pid; never 0, 1 or below). */
  readonly signal: (group: number, signal: "SIGTERM" | "SIGKILL") => Effect.Effect<void>
}

/** A shell the host reported created: whose session, what it runs, its pid and when it started. */
export interface Seen {
  readonly shell: string
  readonly sessionID: string
  readonly command: string
  readonly pid: number
  readonly created: number
  /** The file its output goes to. */
  readonly file?: string
}

/** How long a reaped group has after TERM before KILL. */
export const GRACE_MS = 2_000
/** A shell may be reported up to this long before the call it belongs to says it started (clocks of two processes). */
const SKEW_MS = 1_000
/**
 * How long a lost cell's letter leaves the host to tell the end of the shell the cell waited on: the turn that notice
 * starts takes the letter with it (`began`). A host that tells nothing within it leaves the letter a turn of its own.
 */
export const NOTICE_MS = 5_000
/** How late, at most, a look for an end no event tells comes after the one before it (`follow`). */
export const LOOK_MS = 60_000
/** The shells seen and not yet recorded on a handle: the newest this many. */
const SEEN_KEPT = 200

/** A value kept for `get` is at most this large, and a session's values together at most `SESSION_BYTES`. */
export const VALUE_BYTES = 256 * 1024
export const SESSION_BYTES = 16 * 1024 * 1024
/** A send that failed for another reason than an archive or a deletion goes once more after this long. */
export const RETRY_MS = 30_000

/** The owner string of an instance. */
export const ownerOf = (server: string, location: string, epoch: number) => `${server}/${location}/${epoch}`

/**
 * When a shell's fate is asked. `starting`: a turn of its session starts, the cell lost with its plugins alone, so no
 * start of a server has the host tell that shell. `restarted`: a turn starts, the cell lost with its server, and the
 * notice the host makes of it at its start may be in that turn. `later`: the host has had its time (`NOTICE_MS`).
 */
export type Asked = "starting" | "restarted" | "later"

interface Owner {
  readonly server: string
  readonly location: string
  readonly epoch: number
}

/** An owner string read back; none when it does not read (it is then never proven dead). */
export const ownerParts = (owner: string): Option.Option<Owner> => {
  const first = owner.indexOf("/")
  const last = owner.lastIndexOf("/")
  if (first < 0 || last <= first) return Option.none()
  const epoch = Number(owner.slice(last + 1))
  if (!Number.isInteger(epoch)) return Option.none()
  return Option.some({ server: owner.slice(0, first), location: owner.slice(first + 1, last), epoch })
}

/** What opening a handle asks: its id, its session, its kind and, for a call, its tool. */
export interface Opening {
  readonly id: string
  readonly sessionID: string
  readonly kind: Handles.Kind
  readonly tool: Option.Option<string>
  /** A routine tool's call: its success nobody awaited starts no turn (handle.ts H13). */
  readonly routine?: boolean
  /** What a call ran, and when it started: its letter names both. */
  readonly note?: string
  readonly startedAt?: number
  /** A running cell's row: the line it stands in, its last line, and the call it waits on (handle.ts `Handle.line`). */
  readonly line?: number
  readonly lines?: number
  readonly unsaved?: ReadonlyArray<string>
  readonly call?: string
}

/** What settling a handle says: how it ended, what it answered, and for a `started` end what it started. */
export interface Ending {
  readonly id: string
  readonly outcome: Handles.Outcome
  readonly value: Option.Option<Schema.Json>
  readonly to: Option.Option<string>
  /** A cell waited on it (handle.ts H13). */
  readonly awaited?: boolean
  /** True: this success is routine, whatever its row was opened as (handle.ts H13). */
  readonly routine?: boolean
  /** Bounds a running cell's value (its text, or its JSON) as an answer is bounded: its letter carries what this leaves. */
  readonly view?: (text: string) => string
  /** The call's end as its kernel call's record has it, which its letter carries (handle.ts `Told.record`). */
  readonly record?: Option.Option<Schema.Json>
}

export class Registry extends Context.Service<
  Registry,
  {
    /** Record a handle of this instance's; whether it was opened (not for a deleted session, nor an id opened before). Committed when this returns (H11). */
    readonly open: (opening: Opening) => Effect.Effect<boolean>
    /** The open cell `id` is about to run `line`: whether its row says so, stored when this returns. False: the row is not open, and the line must not run. */
    readonly line: (at: { readonly id: string; readonly line: number; readonly call?: string; readonly unsaved?: ReadonlyArray<string> }) => Effect.Effect<boolean>
    /** The handle's end, once (H3); its letter follows by the claim's rule. */
    readonly settle: (ending: Ending) => Effect.Effect<void>
    /** The session's turn ended at `at`: the caps of the batches its turns left start (H12). */
    readonly ended: (sessionID: string, at: number) => Effect.Effect<void>
    /** A turn of the session starts: what settled and is not told yet joins it, so its first request has it (H9, H13). */
    readonly began: (sessionID: string) => Effect.Effect<void>
    /** A step of the session's turn is about to ask the model: the quiet ends kept for a request go to it (H13). */
    readonly rides: (sessionID: string) => Effect.Effect<void>
    /** How the session's handle stands, at once. */
    readonly get: (sessionID: string, id: string) => Effect.Effect<Handles.Reading>
    /** The session's handles, but for the quiet ends kept for its next request. */
    readonly list: (sessionID: string) => Effect.Effect<ReadonlyArray<Handles.Handle>>
    /** The session's cells owed a letter that starts a turn. */
    readonly owing: (sessionID: string) => Effect.Effect<ReadonlyArray<Handles.Handle>>
    /** Done once no cell of the session is owed a letter that starts a turn. */
    readonly cellsOver: (sessionID: string) => Effect.Effect<void>
    /** Cancel the session's open handle; whether it was open. */
    readonly cancel: (sessionID: string, id: string) => Effect.Effect<boolean>
    /** The owner stopped the session (H10): its open handles cancelled, no letter. The ids cancelled. */
    readonly stopped: (sessionID: string) => Effect.Effect<ReadonlyArray<string>>
    /** The session was deleted: its handles go, and nothing of it is told again (H5). */
    readonly forget: (sessionID: string) => Effect.Effect<void>
    /** The session is back from the archive: its parked letters go, under their ids. */
    readonly unpark: (sessionID: string) => Effect.Effect<void>
    /** At the instance's start: retire the dead owners, reap what they left, unpark, send what is owed, claim what settled meanwhile. */
    readonly start: Effect.Effect<void>
    /** The host created a shell: recorded on the open call it belongs to, now or when that call's handle opens. */
    readonly seen: (shell: Seen) => Effect.Effect<void>
    /** A call of the session waits on `shell` now (`answered`: that call has its answer): recorded on the cell that waits, now or when its row opens. */
    readonly waitsOn: (shell: Seen) => Effect.Effect<void>
    readonly answered: (shell: Seen) => Effect.Effect<void>
    /** The host's shell ended: the letter of a lost cell that waited on it is due. */
    readonly shellOver: (shell: string) => Effect.Effect<void>
    /** Reap every handle owed one; done when they are reaped. */
    readonly reap: Effect.Effect<void>
  }
>()("dotfiles-opencode/wake/Registry") {}

const encodedLength = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Json))

export const layer = (config: Config) =>
  Layer.effect(
    Registry,
    Effect.gen(function* () {
      const store = yield* WakeStore
      const courier = yield* Courier
      const lock = yield* Semaphore.make(1)
      const locked = lock.withPermits(1)
      const timers = yield* FiberMap.make<string>()
      const later = yield* FiberSet.make()
      const epoch = yield* store.nextEpoch(config.server, config.location)
      const me = ownerOf(config.server, config.location, epoch)
      const self = Option.fromUndefinedOr(config.self)
      yield* Effect.forEach(Option.toArray(self), (record) => store.writeServer(config.server, record), { discard: true })
      /** Sessions deleted while this instance ran. */
      const gone = yield* Ref.make<ReadonlySet<string>>(new Set())
      /** Each settled call's value, by handle id, with its session, its end and size: a told cell's is read here once its row is gone. */
      const values = new Map<string, { readonly session: string; readonly disposition: Handles.Disposition; readonly value: Schema.Json; readonly bytes: number }>()
      /** The bytes `values` holds of each session. */
      const bytesHeld = new Map<string, number>()
      /** Each settled call's record (`Ending.record`), by handle id, with its session, until its letter carries it. */
      const records = new Map<string, { readonly session: string; readonly record: Schema.Json }>()
      const cancelled = config.cancelled ?? (() => Effect.void)
      const lost = config.lost ?? (() => Effect.void)
      const fateOf =
        config.fate ??
        ((_session: string, _shell: Handles.Process, asked: Asked, runs: boolean) => {
          if (runs) return Effect.succeedSome(Handles.ShellFate.cases.Running.make({ output: "" }))
          if (asked !== "later") return Effect.succeedSome(Handles.ShellFate.cases.Noticed.make({}))
          return Effect.succeedSome(Handles.ShellFate.cases.Unknown.make({ output: "" }))
        })
      const processes: Processes = config.processes ?? { find: () => Effect.succeedNone, signal: () => Effect.void }
      /** Shells seen that no open call took yet, newest last. */
      const unclaimed: Array<Seen> = []
      /** One reap at a time: a group is signalled by one reap only. */
      const reaping = yield* Semaphore.make(1)

      const current = Effect.gen(function* () {
        const held = yield* store.held
        return { ...held, gone: yield* Ref.get(gone) }
      })

      /** Done at the next change of the handles. */
      let change = Deferred.makeUnsafe<void>()

      /** Decide `command` on the stored handles and commit what changed; the events and the state after. */
      const transact = (command: Handles.Command) =>
        locked(
          Effect.gen(function* () {
            const before = yield* current
            const events = yield* Handles.Handles.decide(before, command, yield* Clock.currentTimeMillis)
            const after = events.reduce(Handles.Handles.evolve, before)
            for (const id of new Set(events.flatMap((event) => Handles.touched(before, event)))) {
              const was = Handles.handleIn(before, id)
              const is = Handles.handleIn(after, id)
              if (Option.isNone(is)) yield* store.removeHandle(id)
              else if (!Option.exists(was, (handle) => handle === is.value)) yield* store.writeHandle(is.value)
            }
            yield* Ref.set(gone, after.gone)
            if (events.length > 0) {
              yield* Deferred.done(change, Exit.void)
              change = Deferred.makeUnsafe<void>()
            }
            return { events, before, after }
          }),
        )

      /** Whether `owner` is proven dead: this server and location at an earlier epoch, or a server that no longer runs or that this one took over from. */
      const dead = (owner: string) =>
        Option.match(Option.filter(ownerParts(owner), () => owner !== me), {
          onNone: () => Effect.succeed(false),
          onSome: (parts) => {
            if (parts.server !== config.server) {
              return Effect.flatMap(config.live(parts.server), (runs) => {
                if (!runs) return Effect.succeed(true)
                return Effect.map(store.server(parts.server), (before) => replaced(before, self))
              })
            }
            return Effect.succeed(parts.location === config.location && parts.epoch < epoch)
          },
        })

      const inServer = (owner: string) => Option.exists(ownerParts(owner), ({ server }) => server === config.server)

      /** The sessions whose turn is at its start now: whether its first request takes the letters sent meanwhile. */
      const starting = new Map<string, boolean>()

      /**
       * Whether a letter tells what a restart lost. The host steers its own notices of a restart, and a turn takes every
       * steer at its start, then a queue's head in a turn after it: the letter is steered too, so the one turn the host
       * starts or resumes for that loss reads both.
       */
      const ofRestart = (letter: Handles.Owed) =>
        Effect.gen(function* () {
          const state = yield* current
          const losses = letter.ids.flatMap((id) => Option.toArray(Handles.handleIn(state, id))).filter(({ phase }) => phase._tag === "Claimed" && phase.disposition === "lost")
          return (yield* Effect.filter(losses, ({ owner }) => dead(owner))).length > 0
        })

      /** Whether the letter goes at the start of the turn that starts now or next, ahead of what is queued. */
      const steered = (letter: Handles.Owed) =>
        Option.match(Option.fromUndefinedOr(starting.get(letter.session)), { onNone: () => ofRestart(letter), onSome: Effect.succeed })

      /** Send the owed letter: admitted, it is delivered; an archived session parks it; a deleted one is forgotten. */
      const send = (letter: Handles.Owed): Effect.Effect<void> =>
        Effect.gen(function* () {
          const state = yield* current
          const told = letter.ids.flatMap((id) =>
            Option.toArray(Option.flatMap(Handles.handleIn(state, id), (handle) => Option.map(Handles.toldOf(handle), (each) => withValue(each, Option.fromUndefinedOr(handle.value))))),
          )
          const job = yield* Option.match(Option.filter(Option.fromUndefinedOr(config.job), () => told.some(Handles.isCut)), { onNone: () => Effect.succeed(false), onSome: (has) => has(letter.session) })
          const sent = yield* courier.deliver(letter.session, letter.delivery, Handles.letterOf(told, Handles.besideOf(state, letter), job), letter.mode !== "notice", yield* steered(letter)).pipe(
            Effect.as("sent" as const),
            Effect.catchTag("DeliveryRefused", (refused) => {
              if (refused.archived === true) return Effect.succeed("archived" as const)
              if (refused.gone) return Effect.succeed("gone" as const)
              return Effect.logWarning("handles: the session did not take a letter; it goes again", { delivery: letter.delivery, message: refused.message }).pipe(Effect.as("refused" as const))
            }),
          )
          if (sent === "sent") for (const id of letter.ids) records.delete(id)
          if (sent === "sent") yield* transact(Handles.Deliver.make({ delivery: letter.delivery }))
          if (sent === "archived") yield* transact(Handles.Park.make({ delivery: letter.delivery }))
          if (sent === "gone") yield* forget(letter.session)
          if (sent === "refused") yield* FiberSet.run(later, Effect.sleep(Duration.millis(RETRY_MS)).pipe(Effect.andThen(sendOwed(Option.some(letter.session)))))
        })

      /** Send every letter the session is owed (every session's, with none named). */
      const sendOwed = (session: Option.Option<string>): Effect.Effect<void> =>
        Effect.gen(function* () {
          const letters = Handles.owed(yield* current, session)
          for (const letter of letters) yield* send(letter)
        })

      /** What a restart (or a reload) lost of the session that nobody waits on, as the host says; nothing when it cannot say. A loss under an owner that still runs is news. */
      const unawaited = (session: string) =>
        Effect.gen(function* () {
          const losses = yield* Effect.filter(Handles.lossesOf(yield* current, session), (loss) => dead(loss.owner))
          const read = Option.filter(Option.fromUndefinedOr(config.awaited), () => losses.length > 0)
          const standing = yield* Option.match(read, { onNone: () => Effect.succeedNone, onSome: (ask) => ask(session) })
          return Option.match(standing, { onNone: () => [], onSome: (says) => losses.filter((loss) => !isAwaited(says, loss)).map((loss) => loss.id) })
        })

      /** Claim the session's settled handles now (`reading`: a request is about to read the inbox); whether a letter was claimed. */
      const claimNow = (session: string, quiet = false, running = config.busy(session), reading = false) =>
        Effect.gen(function* () {
          const delivery = yield* courier.newDelivery
          const busy = yield* running
          const ids = yield* unawaited(session)
          const now = yield* Clock.currentTimeMillis
          const { events } = yield* transact(Handles.Claim.make({ session, delivery, now, busy, quiet, reading, unawaited: ids }))
          if (events.length === 0) return false
          yield* sendOwed(Option.some(session))
          return true
        })

      /**
       * Each running session timer's nudge, which a schedule gives so the timer reads what is due anew: made before each
       * read, so a settle that lands while the timer reads, or as it ends, is not missed.
       */
      const nudges = new Map<string, Deferred.Deferred<void>>()

      /** The session's one timer: claim what is due, then sleep until the next letter is due (a burst's window, a whole batch, a cap), until none is. */
      const waitAndClaim = (session: string): Effect.Effect<void> => Effect.suspend(() => {
        let nudge = Deferred.makeUnsafe<void>()
        // A schedule after this starts a timer of its own, whose nudge is not this one's to drop.
        const letGo = () => {
          if (nudges.get(session) === nudge) nudges.delete(session)
        }
        return Effect.gen(function* () {
          for (;;) {
            nudge = Deferred.makeUnsafe<void>()
            nudges.set(session, nudge)
            const asked = yield* Clock.currentTimeMillis
            const claimed = yield* claimNow(session)
            const due = Handles.dueAt(yield* current, session)
            const now = yield* Clock.currentTimeMillis
            if (Deferred.isDoneUnsafe(nudge)) continue
            // Nothing is due, or what was due as the claim was asked is not claimed: over. What came due since is claimed next.
            if (Option.isNone(due) || (due.value <= asked && !claimed)) return letGo()
            if (due.value > now) yield* Effect.raceFirst(Effect.sleep(Duration.millis(due.value - now)), Deferred.await(nudge))
          }
        }).pipe(Effect.ensuring(Effect.sync(letGo)))
      })

      /** A settle, a stop or a turn's end came: claim what is due now (a running turn is joined), and set the session's timer anew for what is due next. */
      const schedule = (session: string) =>
        Effect.gen(function* () {
          if (yield* config.busy(session)) yield* claimNow(session)
          if (Option.isNone(Handles.dueAt(yield* current, session))) return
          // The timer under way reads what is due anew; else one starts (one that is over has let go of its nudge).
          const running = Option.fromUndefinedOr(nudges.get(session))
          if (Option.isSome(running)) return yield* Deferred.done(running.value, Exit.void)
          yield* FiberMap.run(timers, session, waitAndClaim(session))
        })

      /** What the events of a command call for: the claims of what settled, and the work of what was cancelled. */
      const act = (events: ReadonlyArray<Handles.Event>, before: Handles.State) =>
        Effect.gen(function* () {
          const settled = new Set<string>()
          const ended: Array<string> = []
          const state = yield* current
          for (const event of events) {
            if (endsHandle(event)) Option.map(Handles.handleIn(state, event.id), (handle) => settled.add(handle.session))
            if (event._tag === "Cancelled") ended.push(event.id)
            // A stopped call counts as settled for its batch (H12); a stopped cell's row is gone already.
            if (event._tag === "Cancelled") Option.map(Handles.handleIn(before, event.id), (handle) => settled.add(handle.session))
          }
          if (ended.length > 0) yield* cancelled(ended)
          for (const session of settled) yield* schedule(session)
          // What a lost or cancelled call started is stopped by its reap, apart from this command's work.
          if (Handles.owedReaps(state).length > 0) yield* FiberSet.run(later, reap)
        })

      const run = (command: Handles.Command) => transact(command).pipe(Effect.tap(({ events, before }) => act(events, before)))

      /** The recorded process as it is now: alive, its own group's leader and started when recorded; else none. */
      const confirmed = (process: Handles.Process) =>
        processes.find(process.pid).pipe(Effect.map((found) => ({ alive: Option.isSome(found), same: Option.exists(found, (now) => now.start === process.start && now.group === process.pid && process.pid > 1) })))

      /** What a reap of `owned` finds, signalling each confirmed group: TERM, then KILL to one still there after the grace. */
      const reapOne = (owned: ReadonlyArray<Handles.Process>) =>
        Effect.gen(function* () {
          const now = yield* Effect.forEach(owned, (process) => Effect.map(confirmed(process), (state) => ({ process, ...state })))
          const ours = now.filter((each) => each.same)
          for (const each of ours) yield* processes.signal(each.process.pid, "SIGTERM")
          if (ours.length > 0) yield* Effect.sleep(Duration.millis(GRACE_MS))
          for (const each of ours) if ((yield* confirmed(each.process)).same) yield* processes.signal(each.process.pid, "SIGKILL")
          if (ours.length > 0) return "stopped" as const
          if (now.some((each) => each.alive)) return "unconfirmed" as const
          return "ended" as const
        })

      const reap: Effect.Effect<void> = reaping.withPermits(1)(
        Effect.gen(function* () {
          for (const owed of Handles.owedReaps(yield* current)) yield* run(Handles.Reaping.make({ id: owed.id, outcome: yield* reapOne(owed.processes) }))
        }),
      )

      /** Record `shell` on the open call of its session that ran its command and started last before it; whether one took it. */
      const take = (shell: Seen) =>
        Effect.gen(function* () {
          const calls = Handles.openRunning(yield* current, shell.sessionID, shell.command).filter(
            (call) => call.startedAt <= shell.created + SKEW_MS && !call.shells.includes(shell.shell),
          )
          const call = calls.reduce<Option.Option<(typeof calls)[number]>>(
            (best, each) => Option.some(Option.getOrElse(Option.filter(best, (kept) => kept.startedAt >= each.startedAt), () => each)),
            Option.none(),
          )
          if (Option.isNone(call)) return false
          const found = yield* processes.find(shell.pid)
          if (Option.isNone(found)) return true
          yield* transact(Handles.Track.make({ id: call.value.id, process: { shell: shell.shell, pid: shell.pid, start: found.value.start } }))
          return true
        })

      /** The shells seen for the handle just opened: each one its call may have started is offered again. */
      const offerSeen = (sessionID: string) =>
        Effect.gen(function* () {
          for (const shell of unclaimed.filter((each) => each.sessionID === sessionID))
            if (yield* take(shell)) unclaimed.splice(unclaimed.indexOf(shell), 1)
        })

      /** Retire every owner of the state's open calls that is proven dead (`within`: only the session's). */
      const retireDead = (within: Option.Option<string>) =>
        Effect.gen(function* () {
          for (const owner of Handles.openOwners(yield* current, within)) {
            if (!(yield* dead(owner))) continue
            const state = yield* current
            const ids = Handles.openOf(state, owner)
            const cells = Handles.runningCells(ids.flatMap((id) => Option.toArray(Handles.handleIn(state, id))))
            const retire = Effect.flatMap(Clock.currentTimeMillis, (at) => run(Handles.Retired.make({ owner, at })))
            // A cell of this server may run yet: its owner leaves it first, and settles what it knows the end of. No other call has more to tell.
            if (inServer(owner) && cells.length > 0) yield* Effect.andThen(lost(ids, true), retire)
            else yield* Effect.andThen(retire, lost(ids, false))
          }
        })

      /** The shells a call waits on now, by id. */
      const waitedOn = new Map<string, Seen>()

      /** Record on each running cell of the session the newest shell waited on since it started. */
      const recordWaits = (session: string) =>
        Effect.gen(function* () {
          for (const cell of Handles.cellsAt(yield* current, session)) {
            const shell = Option.fromUndefinedOr([...waitedOn.values()].findLast((each) => each.sessionID === session && each.created + SKEW_MS >= cell.startedAt))
            if (Option.getOrUndefined(shell)?.shell === Option.getOrUndefined(cell.shell)?.shell) continue
            const process = yield* Option.match(shell, { onNone: () => Effect.succeedNone, onSome: (seen) => Effect.map(processes.find(seen.pid), Option.map((found): Handles.Process => ({ shell: seen.shell, pid: seen.pid, start: found.start, ...Struct.pick(seen, ["file"]) }))) })
            yield* transact(Handles.Await.make({ id: cell.id, ...Option.match(process, { onNone: () => ({}), onSome: (kept) => ({ shell: kept }) }) }))
          }
        })

      const askedOf = (owner: string, within: Option.Option<string>): Asked => {
        if (Option.isNone(within)) return "later"
        if (inServer(owner)) return "starting"
        return "restarted"
      }

      const runs = (shell: Handles.Process) => Effect.map(processes.find(shell.pid), Option.exists(({ start }) => start === shell.start))

      /** Whether anything of the shell's process group is left. A pid is given out again only once no group has its number. */
      const leftOf = (shell: Handles.Process) =>
        Effect.flatMap(processes.find(shell.pid), Option.match({
          onNone: () => Option.match(Option.fromUndefinedOr(processes.left), { onNone: () => Effect.succeed<Left>("unknown"), onSome: (ask) => ask(shell.pid) }),
          onSome: ({ start }): Effect.Effect<Left> => {
            if (start === shell.start) return Effect.succeed("running")
            return Effect.succeed("gone")
          },
        }))

      /**
       * Let go the letters of lost cells whose shell runs no more, each with what became of it; the sessions they are due
       * in. `within`: only the session's, whose turn starts, and there a shell that still runs holds the letter back only
       * while `fate` has nothing to say of it: told once it ends, the loss would be a turn more for the cause that started
       * this one, or a prompt late.
       */
      const releaseShells = (within: Option.Option<string>) =>
        Effect.gen(function* () {
          const due = new Set<string>()
          for (const { id, session, owner, shell } of Handles.shellWaits(yield* current, within)) {
            const running = yield* runs(shell)
            if (running && Option.isNone(within)) continue
            // Not to be said yet: `releaseLater` says it.
            for (const fate of Option.toArray(yield* fateOf(session, shell, askedOf(owner, within), running, leftOf(shell)))) {
              yield* transact(Handles.Await.make({ id, fate }))
              due.add(session)
            }
          }
          return due
        })

      /** `releaseShells` once the host has had its time to tell those ends itself, each letter then due by the window's rule. */
      const releaseLater = Effect.gen(function* () {
        yield* Effect.sleep(Duration.millis(NOTICE_MS))
        for (const session of yield* releaseShells(Option.none())) yield* schedule(session)
      })

      /** Whether an open call is a server's that is neither this one nor known to be gone. */
      const overlapped = Effect.map(current, (state) => Handles.openOwners(state, Option.none()).some((owner) => Option.isSome(ownerParts(owner)) && !inServer(owner)))

      /** Whether `follow` looks now. */
      let following = false
      /**
       * Two ends come with no event this instance is sure to hear: that of a shell a lost cell waited on, which its server
       * left running and this host may not watch, and that of a server still going as this one started, which may be ending.
       * A session that waits on either would never be woken, so their processes are looked at again, ever later, until
       * no lost cell waits on a shell. A server that outlasts the looks up to LOOK_MS is a peer, which tells its own calls.
       */
      const follow = Effect.suspend(() => {
        if (following) return Effect.void
        following = true
        return Effect.gen(function* () {
          yield* releaseLater
          for (let wait = NOTICE_MS; ; wait = Math.min(wait * 2, LOOK_MS)) {
            const waits = Handles.shellWaits(yield* current, Option.none()).length > 0
            if (!waits && (wait === LOOK_MS || !(yield* overlapped))) return
            yield* Effect.sleep(Duration.millis(wait))
            if (wait < LOOK_MS) yield* retireDead(Option.none())
            const over = yield* Effect.filter(Handles.shellWaits(yield* current, Option.none()), ({ shell }) => Effect.map(runs(shell), (still) => !still))
            if (over.length > 0) yield* releaseLater
          }
        }).pipe(Effect.ensuring(Effect.sync(() => (following = false))))
      })

      const forget = (session: string) =>
        Effect.gen(function* () {
          for (const [id, kept] of values) if (kept.session === session) values.delete(id)
          bytesHeld.delete(session)
          for (const [id, kept] of records) if (kept.session === session) records.delete(id)
          yield* transact(Handles.Forget.make({ session }))
          // Last: a send from the session's own timer forgets it, and this ends that timer.
          yield* FiberMap.remove(timers, session)
        })

      /** A handle as its letter names it, with its value (this instance's, else the one its row holds, `stored`) and its call's record when this instance keeps it. */
      const withValue = (told: Handles.Told, stored: Option.Option<Schema.Json>): Handles.Told => {
        const valued = Option.getOrElse(
          Option.map(Option.flatMap(Option.orElse(Option.map(Option.fromNullishOr(values.get(told.id)), (kept) => kept.value), () => stored), encodedLength), (value) => ({ ...told, value })),
          () => told,
        )
        return Option.match(Option.fromUndefinedOr(records.get(told.id)), { onNone: () => valued, onSome: (kept) => ({ ...valued, record: kept.record }) })
      }

      /** What a cell's letter carries of its value: `view` bounds it; a value within the bound stays as it is. */
      const viewed = (ending: Ending, value: Schema.Json): Schema.Json => {
        const text = Option.getOrElse(Option.orElse(Option.liftPredicate(value, Predicate.isString), () => encodedLength(value)), () => "")
        const view = Option.getOrElse(Option.fromNullishOr(ending.view), () => (whole: string) => whole)
        return Option.getOrElse(Option.liftPredicate(view(text), (shown) => shown !== text), () => value)
      }

      /** Room for `bytes` more of a session's values: those of its told cells go, oldest first, since their letters carried them. */
      const makeRoom = (state: Handles.State, session: string, bytes: number) => {
        for (const [id, kept] of values) {
          const held = bytesHeld.get(session) ?? 0
          if (held + bytes <= SESSION_BYTES) return
          if (kept.session !== session || Option.isSome(Handles.handleIn(state, id))) continue
          values.delete(id)
          bytesHeld.set(session, held - kept.bytes)
        }
      }

      /** Keep a call's value for `get`, within the bounds; a value past them reads `Unavailable`. */
      const keep = (state: Handles.State, id: string, session: string, disposition: Handles.Disposition, value: Schema.Json) => {
        const bytes = Option.getOrElse(Option.map(encodedLength(value), (text) => text.length), () => VALUE_BYTES + 1)
        makeRoom(state, session, bytes)
        const held = bytesHeld.get(session) ?? 0
        if (bytes > VALUE_BYTES || held + bytes > SESSION_BYTES) return
        const replaced = Option.getOrElse(Option.map(Option.fromUndefinedOr(values.get(id)), (kept) => kept.bytes), () => 0)
        values.set(id, { session, disposition, value, bytes })
        bytesHeld.set(session, held + bytes - replaced)
      }

      const readingOf = (handle: Handles.Handle): Handles.Reading => {
        const settled = (disposition: Handles.Disposition): Handles.Reading => ({
          state: "settled",
          disposition,
          value: Option.getOrElse(Option.orElse(Option.map(Option.fromNullishOr(values.get(handle.id)), (kept) => kept.value), () => Option.fromUndefinedOr(handle.value)), () =>
            Handles.Unavailable.make({ reason: `${handle.id}'s value is not kept: its server went, or it was past the bound` }),
          ),
        })
        switch (handle.phase._tag) {
          case "Open":
            return { state: "open", kind: handle.kind }
          case "Settled":
          case "Claimed":
          case "Delivered":
            return settled(handle.phase.disposition)
          case "Cancelled":
            return { state: "cancelled" }
          case "Handed":
            return { state: "handed", to: handle.phase.to }
        }
      }

      /** A told cell whose row is gone: its end and its value, while this instance keeps them. */
      const toldCell = (session: string, id: string): Handles.Reading =>
        Option.match(Option.filter(Option.fromUndefinedOr(values.get(id)), (kept) => kept.session === session), {
          onNone: () => ({ state: "unknown" }),
          onSome: ({ disposition, value }) => ({ state: "settled", disposition, value }),
        })

      const ofSession = (sessionID: string) => Effect.map(current, (state) => Handles.handlesOf(state, sessionID))

      // This instance's end retires its own open calls: they may have run, and are never run again.
      yield* Effect.addFinalizer(() =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((at) => transact(Handles.Retired.make({ owner: me, at }))),
          Effect.ignoreCause,
        ),
      )

      return Registry.of({
        open: (opening) =>
          Effect.gen(function* () {
            // A call opened while a turn runs is in that turn's batch (H12).
            const turn = yield* Option.match(Option.filter(Option.fromUndefinedOr(config.turn), () => opening.kind === "call"), { onNone: () => Effect.succeedNone, onSome: (read) => read(opening.sessionID) })
            const open = {
              ...Handles.Open.make({ id: opening.id, session: opening.sessionID, kind: opening.kind, owner: me, ...Struct.pick(opening, ["routine", "note", "startedAt", "line", "lines", "call", "unsaved"]) }),
              ...Option.match(turn, { onNone: () => ({}), onSome: (started) => ({ turn: started }) }),
            }
            const { events } = yield* transact(Option.match(opening.tool, { onNone: () => open, onSome: (tool) => ({ ...open, tool }) }))
            if (events.length > 0) yield* offerSeen(opening.sessionID)
            if (events.length > 0) yield* recordWaits(opening.sessionID)
            return events.length > 0
          }),
        line: (at) =>
          transact(Handles.Line.make(at)).pipe(
            Effect.map(({ after }) => Option.exists(Handles.handleIn(after, at.id), (handle) => handle.phase._tag === "Open" && handle.line === at.line)),
          ),
        settle: (ending) =>
          Effect.gen(function* () {
            const state = yield* current
            let stored = Option.none<Schema.Json>()
            for (const handle of Option.toArray(Handles.handleIn(state, ending.id)))
              for (const value of Option.toArray(ending.value)) if (ending.outcome === "succeeded" || ending.outcome === "failed" || (ending.outcome === "lost" && Handles.isCell(handle))) {
                const shown = Option.match(Option.liftPredicate(handle, Handles.isCell), { onNone: () => value, onSome: () => viewed(ending, value) })
                keep(state, handle.id, handle.session, ending.outcome, shown)
                stored = Option.filter(Option.some(shown), (each) => Handles.isCell(handle) && Option.exists(encodedLength(each), (text) => text.length <= VALUE_BYTES))
              }
            for (const handle of Option.toArray(Handles.handleIn(state, ending.id)))
              for (const record of Option.toArray(Option.flatten(Option.fromUndefinedOr(ending.record)))) records.set(handle.id, { session: handle.session, record })
            const settle = Handles.Settle.make({ id: ending.id, disposition: ending.outcome, at: yield* Clock.currentTimeMillis, ...Struct.pick(ending, ["awaited", "routine"]), ...Option.match(stored, { onNone: () => ({}), onSome: (value) => ({ value }) }) })
            yield* run(Option.match(ending.to, { onNone: () => settle, onSome: (to) => ({ ...settle, to }) }))
          }),
        get: (sessionID, id) =>
          Effect.gen(function* () {
            yield* retireDead(Option.some(sessionID))
            const found = Option.filter(Handles.handleIn(yield* current, id), (handle) => handle.session === sessionID)
            return Option.match(found, { onNone: () => toldCell(sessionID, id), onSome: readingOf })
          }),
        list: (sessionID) => retireDead(Option.some(sessionID)).pipe(Effect.andThen(ofSession(sessionID)), Effect.map((handles) => handles.filter((handle) => !Handles.kept(handle)))),
        owing: (sessionID) => Effect.map(current, (state) => Handles.owingCells(state, sessionID)),
        cellsOver: (sessionID) =>
          Effect.gen(function* () {
            for (;;) {
              const next = change
              if (Handles.owingCells(yield* current, sessionID).length === 0) return
              yield* Deferred.await(next)
            }
          }),
        cancel: (sessionID, id) =>
          Effect.gen(function* () {
            const mine = Option.exists(Handles.handleIn(yield* current, id), (handle) => handle.session === sessionID)
            if (!mine) return false
            const { events } = yield* run(Handles.Cancel.make({ id }))
            return events.length > 0
          }),
        // What its batches held settled is told as a notice: the owner's stop starts no turn (H10).
        stopped: (sessionID) =>
          Effect.gen(function* () {
            const { events } = yield* transact(Handles.Stopped.make({ session: sessionID }))
            const ids = cancelledIds(events)
            if (ids.length > 0) yield* cancelled(ids)
            yield* claimNow(sessionID, true)
            if (Handles.owedReaps(yield* current).length > 0) yield* FiberSet.run(later, reap)
            return ids
          }),
        forget,
        unpark: (sessionID) => transact(Handles.Unpark.make({ session: sessionID })).pipe(Effect.andThen(sendOwed(Option.some(sessionID)))),
        seen: (shell) =>
          Effect.gen(function* () {
            if (yield* take(shell)) return
            unclaimed.push(shell)
            if (unclaimed.length > SEEN_KEPT) unclaimed.splice(0, unclaimed.length - SEEN_KEPT)
          }),
        waitsOn: (shell) => Effect.suspend(() => {
          waitedOn.set(shell.shell, shell)
          return recordWaits(shell.sessionID)
        }),
        answered: (shell) => Effect.suspend(() => {
          // Its end came first, and took it from the shells waited on: the cell that waited still has it on record.
          waitedOn.delete(shell.shell)
          return recordWaits(shell.sessionID)
        }),
        shellOver: (shell) =>
          Effect.gen(function* () {
            waitedOn.delete(shell)
            if (Handles.shellWaits(yield* current, Option.none()).some((each) => each.shell.shell === shell)) yield* FiberSet.run(later, releaseLater)
          }),
        reap,
        start: Effect.gen(function* () {
          yield* retireDead(Option.none())
          // What a server that went left owed a reap; its letters wait for it.
          yield* FiberSet.run(later, reap)
          if (Handles.shellWaits(yield* current, Option.none()).length > 0 || (yield* overlapped)) yield* FiberSet.run(later, follow)
          for (const session of Handles.parkedSessions(yield* current)) yield* transact(Handles.Unpark.make({ session }))
          yield* sendOwed(Option.none())
          for (const session of new Set([...Handles.unclaimedSessions(yield* current), ...Handles.pendingSessions(yield* current)])) yield* schedule(session)
        }),
        // The host's notice of a shell may start this turn before the instance's start got here: what its server's end
        // lost is told in the same turn, not after it.
        began: (sessionID) =>
          Effect.gen(function* () {
            yield* retireDead(Option.some(sessionID))
            yield* releaseShells(Option.some(sessionID))
            // A queue's head starts its turn alone: a letter behind it goes with it, as every queued result does.
            starting.set(sessionID, config.queued?.(sessionID) !== true)
            yield* claimNow(sessionID, false, Effect.succeed(true), true).pipe(Effect.ensuring(Effect.sync(() => starting.delete(sessionID))))
          }),
        rides: (sessionID) =>
          Effect.suspend(() => {
            // Steered: a background result would wait for the turn's end, and start one more.
            starting.set(sessionID, true)
            return claimNow(sessionID, false, Effect.succeed(true), true).pipe(Effect.ensuring(Effect.sync(() => starting.delete(sessionID))), Effect.asVoid)
          }),
        ended: (sessionID, at) =>
          Effect.gen(function* () {
            yield* transact(Handles.End.make({ session: sessionID, at }))
            yield* schedule(sessionID)
          }),
      })
    }),
  )

/** An event after which the handle's letter may be due: its settle, or the reap its letter waited for. */
const endsHandle = Predicate.or(Predicate.isTagged("Settled"), Predicate.isTagged("Reaped"))

/** The ids the events cancelled. */
const cancelledIds = (events: ReadonlyArray<Handles.Event>): ReadonlyArray<string> => {
  const ids: Array<string> = []
  for (const event of events) if (event._tag === "Cancelled") ids.push(event.id)
  return ids
}
