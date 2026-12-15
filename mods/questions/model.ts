// The questions' handlers: ask, answer and dismiss through the Questions
// aggregate, read what is open, and send the answers recorded but not yet
// delivered. The answers of one submit share one message id and go as one
// message. Changes to the sheets are serialized; a delivery runs outside the
// lock, under the id recorded with its answers, so a repeated send puts one
// message in the session. Each change is announced through `Changes`. When
// the answers went to a subagent, the root session of its tree (`Family`)
// gets a notice naming it, which does not wake it, unless the root answered.
//
// A subagent's ask through `put` records its questions as put to its
// orchestrator (`to`) with the id of the letter that puts them there, then
// sends that letter and marks it sent; a send that stopped short goes again
// under the same id (with the session's next ask, and at the plugin's start),
// so the orchestrator holds one letter per ask. Only the session a question
// is put to answers it in the owner's place (`reply`); the owner may still
// answer any. A held question that closes unanswered is told to its session
// in a notice that does not wake it.
//
// A subagent's ask blocks (`putBlocking`): each question it opens gets a
// waiter, registered before its letter goes, so no answer can slip past it.
// An answer to a waited question settles its waiter, which is the asking
// call's result, and goes as no letter (the call is still in the asker's
// turn); one whose asker no longer waits (its call was cut, by a restart)
// goes as the letter, as before. A waited question that closes unanswered
// settles its waiter too, and one whose session it was put to is deleted or
// archived is released (`release`): its waiter settles at once and the
// question is withdrawn. The asker interrupted by the owner withdraws its
// held questions (`withdrawHeld`), and its orchestrator is told. Asking
// again a question still open and put to the same session waits on it again,
// with no second letter. The waiters are one registry for the process: the
// orchestrator answers through its own location's copy of the plugin.
import { Array as Arr, Clock, Context, Deferred, Effect, Layer, Match, Option, Predicate, Record, Semaphore } from "effect"
import { fold } from "@dotfiles/decider/decider"
import { type Asked, type AskInput, commandOf } from "./ask.ts"
import {
  AnswerQuestions,
  decideLetterDelivered,
  EMPTY,
  heldOf,
  LetterDelivered,
  NotHeld,
  ownersOf,
  parseRef,
  type QuestionClosed,
  type QuestionReasked,
  refOf,
  type Row,
  unsentOf,
  type AskFor,
  decideAskFor,
  decideWithdrawFor,
  type From,
  fromOf,
  ACCEPT,
  type Settled,
  InvalidQuestion,
  matches,
  type QuestionOpened,
  MAX_OPEN,
  normalize,
  type Reason,
  ownOf,
  type PluginQuestion,
  WithdrawFor,
  type AskRejection,
  Delivered,
  decideAnswers,
  decideAsk,
  decideDelivered,
  decideDismiss,
  Dismiss,
  type Event,
  type Given,
  openOf,
  type OwnerQuestion,
  type Kept,
  keptIn,
  ownerQuestionOf,
  type Question,
  questionOf,
  Questions,
  type ReplyRejection,
  type Sheet,
  type Via,
  decideReask,
  lastAskedOf,
  Reask,
  UNREAD,
  type Waiting,
} from "./question.ts"
import { rest } from "@dotfiles/decider/sabbath"
import { REASK_MS } from "@dotfiles/decider/owed"
import { DigestLog } from "@dotfiles/opencode-digest/event"
import { ancestryOf, type Link, type LinkState } from "./ancestry.ts"
import { askerOf } from "./asker.ts"
import { linesOf } from "./digest.ts"
import { type Answered, askedLetterOf, letterOf, noticeOf, reaskedOf, withdrawnOf } from "./reply.ts"
import { Changes, Courier, type DeliveryRefused, Family, type Named, QuestionStore, type QuestionsUnreadable, type SessionInfo, Waits, type WaitsUnread } from "./service.ts"

/**
 * A session as an asker's chain names it (ancestry.ts): its description and agent, and its state: finished once
 * archived or gone, running while its turn runs (the asker always, as it asks now), else waiting.
 */
const linkOf = (sessionID: string, asking: boolean, info: Option.Option<SessionInfo>): Link => {
  const state = Option.match(
    Option.filter(info, (each) => each.archived !== true),
    {
      onNone: (): LinkState => "finished",
      onSome: (each): LinkState => Option.match(Option.liftPredicate(each, (live) => asking || live.running === true), { onNone: () => "waiting", onSome: () => "running" }),
    },
  )
  return {
    sessionID,
    description: Option.getOrElse(Option.flatMap(info, (each) => Option.fromUndefinedOr(each.title)), () => ""),
    ...Option.match(Option.flatMap(info, (each) => Option.fromUndefinedOr(each.agent)), { onNone: () => ({}), onSome: (agent) => ({ agent }) }),
    state,
  }
}

export class QuestionsModel extends Context.Service<
  QuestionsModel,
  {
    /** The calling session asks the owner and withdraws; what changed. */
    readonly ask: (sessionID: string, input: AskInput) => Effect.Effect<Asked, AskRejection | QuestionsUnreadable>
    /**
     * The calling session (a subagent) asks and withdraws, its questions put to `to` (its orchestrator), which gets
     * one letter for the call carrying `nudge`; what changed. The letter goes after the questions are recorded; one
     * that does not go is sent again with the session's next ask, and when the plugin starts.
     */
    readonly put: (sessionID: string, input: AskInput, to: string, nudge: string) => Effect.Effect<Asked, AskRejection | QuestionsUnreadable>
    /**
     * As `put`, but the call waits until every question it asked is answered, closed or released, and answers how
     * each ended. `recorded` runs once what changed is stored, before the wait.
     */
    readonly putBlocking: (
      sessionID: string,
      input: AskInput,
      to: string,
      nudge: string,
      recorded: (asked: Asked) => Effect.Effect<void>,
    ) => Effect.Effect<Asked & { readonly settled: ReadonlyArray<Settled> }, AskRejection | QuestionsUnreadable>
    /** The session `to` is gone or ended: every open question put to it is released to its asker and withdrawn. */
    readonly release: (to: string) => Effect.Effect<void>
    /** The owner interrupted `sessionID`: its open questions put to a session are withdrawn, each told to that session. */
    readonly withdrawHeld: (sessionID: string) => Effect.Effect<void>
    /** The owner's open questions of `sessionIDs`, oldest first. A sheet that cannot be read shows none. */
    readonly open: (sessionIDs: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<Question>>
    /** The open questions of `sessionIDs` put to a session, oldest first, each naming it. */
    readonly held: (sessionIDs: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<Question>>
    /**
     * Whether `sessionID` still waits on a question it put to a session: one open, or answered and its answer not yet
     * delivered. A sheet that cannot be read waits on none.
     */
    readonly waitsOn: (sessionID: string) => Effect.Effect<boolean>
    /**
     * The session `by` answers questions put to it, each by its ref (`<asking session>:<id>`); each asker's answers go
     * as one message, as the owner's would. A ref not open or not put to `by` refuses the call, and nothing is
     * recorded. The refs answered.
     */
    readonly reply: (
      by: string,
      answers: ReadonlyArray<{ readonly id: string; readonly text: string }>,
    ) => Effect.Effect<ReadonlyArray<string>, ReplyRejection | QuestionsUnreadable | DeliveryRefused>
    /**
     * Record the answers given in one submit under one message id, then deliver
     * them as that one message; the questions close once it is delivered. The
     * questions `dismissed` in the submit ride in that message, or close at once
     * with no message when nothing was answered. What was answered, what was
     * dismissed, and the ids left out because they were no longer open.
     */
    readonly answer: (
      sessionID: string,
      answers: ReadonlyArray<Given>,
      dismissed?: ReadonlyArray<string>,
      /** The session answering in the owner's place: only questions put to it; none, the owner. */
      by?: Option.Option<string>,
      /** Where the owner answered: the tray (the /answer form) or the digest page. */
      via?: Via,
    ) => Effect.Effect<
      { readonly answered: ReadonlyArray<string>; readonly dismissed: ReadonlyArray<string>; readonly skipped: ReadonlyArray<string> },
      ReplyRejection | QuestionsUnreadable | DeliveryRefused
    >
    readonly dismiss: (sessionID: string, id: string) => Effect.Effect<void, ReplyRejection | QuestionsUnreadable>
    /**
     * Send every question letter and every answer recorded in a stored sheet and not yet delivered (a restart's
     * leftovers); how many went. A sheet whose session is gone is removed.
     */
    readonly resend: Effect.Effect<number>
    readonly forget: (sessionID: string) => Effect.Effect<void>
    /** Another plugin asks one question in `sessionID` under its key, once per key; the question as it stands. */
    readonly askFor: (command: AskFor) => Effect.Effect<void, InvalidQuestion | QuestionsUnreadable>
    /** The questions `plugin` asked, open and answered, oldest first. A sheet that cannot be read shows none. */
    readonly asked: (plugin: string) => Effect.Effect<ReadonlyArray<PluginQuestion>>
    /** The plugin's question under `key` goes, open or answered, from every session that has it. */
    readonly withdrawFor: (from: From) => Effect.Effect<void>
    /** The owner question `id` of `sessionID`: answered (its kept answer), open, or unknown; a sheet that cannot be read, unknown. */
    readonly answered: (sessionID: string, id: string) => Effect.Effect<OwnerQuestion>
    /** The owner questions of `sessionID` he answered, as kept (oldest first); a sheet that cannot be read, none. */
    readonly kept: (sessionID: string) => Effect.Effect<ReadonlyArray<Kept>>
    /**
     * The due pass at the clock: every open owner question work waits on, last put to the owner REASK_MS ago or more,
     * is put to him again (the tray and the digest show it afresh) and its asker gets one line; never during the rest.
     * The questions put again. A source of what waits that does not answer fails the pass, which puts nothing again.
     */
    readonly reask: Effect.Effect<ReadonlyArray<Question>, WaitsUnread>
  }
>()("dotfiles-opencode/questions/QuestionsModel") {}

/** How a waited question ended, as its waiter learns it. */
export type Settlement =
  | { readonly state: "answered"; readonly answer: string; readonly matches: boolean }
  | { readonly state: "closed" | "released"; readonly reason: string }


/** One blocking call's wait on one question. */
interface Waiter {
  readonly sessionID: string
  readonly id: string
  readonly to: string
  readonly question: string
  readonly assume: string
  readonly settled: Deferred.Deferred<Settlement>
}

/** Every wait of the process, across the plugin's copies: an answer given in any location reaches the call that waits. */
const waiters = new Set<Waiter>()

/** The waits on `sessionID`'s question `id`. */
const waitersOf = (sessionID: string, id: string): ReadonlyArray<Waiter> => [...waiters].filter((waiter) => waiter.sessionID === sessionID && waiter.id === id)

/** Settle every wait on `sessionID`'s question `id`; a settled one keeps its first settlement. */
const settle = (sessionID: string, id: string, settlement: Settlement) =>
  Effect.forEach(waitersOf(sessionID, id), (waiter) => Deferred.succeed(waiter.settled, settlement), { discard: true })

/** Settle every wait of `sessionID`'s questions: they are gone with its sheet. */
const settleAll = (sessionID: string, settlement: Settlement) =>
  Effect.forEach([...waiters].filter((waiter) => waiter.sessionID === sessionID), (waiter) => Deferred.succeed(waiter.settled, settlement), { discard: true })

/** Why a question went with its asker's sheet: the asker was archived or deleted. */
export const GONE = "your session was archived or deleted, so your question is gone and nobody can answer it"

/** How an answered or dismissed question of a delivery settles its waiter. */
const settlementOf = (entry: Answered): Settlement =>
  Match.value(entry).pipe(
    Match.when({ dismissed: true }, (): Settlement => ({ state: "closed", reason: CLOSED_REASON.dismissed })),
    Match.orElse((given): Settlement => ({ state: "answered", answer: given.answer, matches: matches(given.answer, given.question) })),
  )

/** Why a released question had no answer. */
export const RELEASED = "the session you asked is gone or its run is over"

/** The reason a question closed unanswered, as its waiter reads it. */
const CLOSED_REASON: Record<Reason, string> = {
  withdrawn: "withdrawn",
  superseded: "replaced by the same question asked again",
  dropped: `dropped: more than ${MAX_OPEN} open`,
  dismissed: "dismissed: your assumption stands",
  delivered: "closed",
}

/** How many writes in a row may land on a sheet another writer changed before a change gives up: far past two servers' race. */
export const MAX_CONFLICTS = 50

export const layer = Layer.effect(
  QuestionsModel,
  Effect.gen(function* () {
    const store = yield* QuestionStore
    const courier = yield* Courier
    const changes = yield* Changes
    const family = yield* Family
    const lock = yield* Semaphore.make(1)
    const digest = yield* DigestLog
    const waits = yield* Effect.serviceOption(Waits)

    /** The session and the sessions above it, itself first. A parent the host lost ends the walk there. */
    const lineageOf = Effect.fn("QuestionsModel.lineageOf")(function* (sessionID: string) {
      const lineage = [sessionID]
      let parent = Option.flatMap(Option.fromUndefinedOr(yield* family.info(sessionID)), (info) => Option.fromUndefinedOr(info.parentID))
      while (Option.isSome(parent) && !lineage.includes(parent.value)) {
        lineage.push(parent.value)
        parent = Option.flatMap(Option.fromUndefinedOr(yield* family.info(parent.value)), (info) => Option.fromUndefinedOr(info.parentID))
      }
      return lineage
    })

    /** What waits on the questions, from the queues of `sessionIDs` and the record; a host with no source, nothing. */
    const namedFor = (sessionIDs: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<Named>, WaitsUnread> =>
      Option.match(waits, { onNone: () => Effect.succeed([]), onSome: (source) => source.named(sessionIDs) })

    /** What waits on each of `sessionID`'s questions, by id, of `named`. */
    const waitingIn = (sessionID: string, named: ReadonlyArray<Named>): Waiting =>
      Record.map(
        Arr.groupBy(
          named.flatMap((each) => Option.toArray(Option.filter(parseRef(each.ask), (ref) => ref.sessionID === sessionID)).map((ref) => ({ id: ref.id, thing: each.thing }))),
          (each) => each.id,
        ),
        (each) => Arr.dedupe(each.map((entry) => entry.thing)),
      )

    /**
     * What waits on `sessionID`'s questions now, read from the queues of its tree and the record. A source that does not
     * answer holds every question owed (`UNREAD`): a close waits for the next call, never closes wrongly.
     */
    const waitingOf = Effect.fn("QuestionsModel.waitingOf")(function* (sessionID: string) {
      return yield* namedFor(yield* lineageOf(sessionID)).pipe(
        Effect.map((named) => waitingIn(sessionID, named)),
        Effect.catchTag("WaitsUnread", (unread) =>
          Effect.as(Effect.logDebug("questions: a source of what waits did not answer; every question of the session is held owed", { sessionID, source: unread.source }), {
            [UNREAD]: [`${unread.source} did not answer`],
          }),
        ),
      )
    })

    /**
     * The owner's questions that opened, were answered or closed, one digest line each, under the root of the
     * asking session's tree. The digest never fails or holds up the change; a lost parent files it under the session.
     */
    const tellDigest = (sessionID: string, before: Sheet, after: Sheet, events: ReadonlyArray<Event>, now: number) =>
      Effect.gen(function* () {
        const probe = linesOf(sessionID, sessionID, before, after, events, now)
        if (probe.length === 0) return
        const root = Option.getOrElse(Option.fromUndefinedOr(yield* rootOf(sessionID)), () => sessionID)
        yield* Effect.forEach(linesOf(root, sessionID, before, after, events, now), digest.append, { discard: true })
      }).pipe(Effect.ignoreCause)

    /**
     * Decide on the session's sheet and store what it records, only over the sheet decided on; the events. Another
     * writer (this plugin's copy for another directory, or another server on the host) that stored first makes the
     * write land on nothing: decide again on what it stored, so of two answers to one question the second finds it
     * answered. The lock only spares this copy's own writers the retry.
     */
    const apply = <J,>(sessionID: string, decide: (sheet: Sheet, now: number) => Effect.Effect<ReadonlyArray<Event>, J>) => {
      const attempt = (tries: number): Effect.Effect<ReadonlyArray<Event>, J | QuestionsUnreadable> =>
        Effect.gen(function* () {
          const sheet = yield* store.read(sessionID)
          const now = yield* Clock.currentTimeMillis
          const events = yield* decide(sheet, now)
          if (events.length === 0) return events
          const after = fold(Questions, events, sheet)
          if (!(yield* store.writeIf(sessionID, after, Option.fromUndefinedOr(sheet.rev)))) {
            if (tries >= MAX_CONFLICTS) return yield* Effect.die(new Error(`questions: ${sessionID}'s sheet changed under ${MAX_CONFLICTS} writes in a row`))
            return yield* attempt(tries + 1)
          }
          yield* changes.changed(sessionID)
          yield* tellDigest(sessionID, sheet, after, events, now)
          // A waited question that closed unanswered ends its wait: the asker goes on its assumption.
          yield* Effect.forEach(
            events.filter((event): event is QuestionClosed => event._tag === "QuestionClosed" && event.reason !== "delivered"),
            (event) => settle(sessionID, event.id, { state: "closed", reason: CLOSED_REASON[event.reason] }),
            { discard: true },
          )
          return events
        })
      return lock.withPermits(1)(attempt(1))
    }

    /** The root of the session's tree, walking parents up; undefined for a root. A parent the host lost ends the walk there. */
    const rootOf = Effect.fn("QuestionsModel.rootOf")(function* (sessionID: string) {
      const seen = new Set([sessionID])
      let parent = (yield* family.info(sessionID))?.parentID
      let root: string | undefined
      while (parent !== undefined && !seen.has(parent)) {
        seen.add(parent)
        root = parent
        parent = (yield* family.info(parent))?.parentID
      }
      return root
    })

    /**
     * A subagent's answers went to it: tell the root of its tree, which does
     * not wake for it. Best effort: the answer already reached the one that asked.
     */
    const notifyRoot = (sessionID: string, batch: ReadonlyArray<Answered>, by: Option.Option<string>) =>
      Effect.gen(function* () {
        const root = yield* rootOf(sessionID)
        // The root that answered knows already.
        if (root === undefined || Option.contains(by, root)) return
        const asker = yield* family.info(sessionID)
        const notice = noticeOf({ sessionID, name: askerOf(asker ?? { id: sessionID }) }, batch)
        yield* courier.notify(root, yield* courier.newDelivery, notice)
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("questions: the root session was not told of a subagent's answer", { sessionID, cause })))

    /**
     * Deliver every batch of answers the session's sheet holds, oldest first,
     * each as one message under its recorded id, then close what it answered,
     * and tell the root of a subagent's tree; how many messages went.
     */
    const flush = Effect.fn("QuestionsModel.flush")(function* (sessionID: string, by: Option.Option<string> = Option.none()) {
      const sheet = yield* store.read(sessionID)
      const batches = new Map<string, Array<Answered>>()
      // A plugin's answers wait on their rows for it; only the agent's own go as a message.
      for (const row of ownOf(sheet.rows)) {
        if (row.answered === undefined) continue
        const batch = batches.get(row.answered.delivery) ?? []
        batch.push({ question: questionOf(row), answer: row.answered.answer, ...(row.answered.dismissed === true ? { dismissed: true } : {}) })
        batches.set(row.answered.delivery, batch)
      }
      // Delivery ids ascend, so the older submit goes first.
      for (const delivery of [...batches.keys()].toSorted()) {
        const batch = batches.get(delivery) ?? []
        // A batch whose every question a call waits on is that call's result: no letter. Else the letter goes.
        if (!batch.every((entry) => waitersOf(sessionID, entry.question.id).length > 0)) yield* courier.deliver(sessionID, delivery, letterOf(batch))
        yield* Effect.forEach(batch, (entry) => settle(sessionID, entry.question.id, settlementOf(entry)), { discard: true })
        const closed = yield* apply(sessionID, (current) => decideDelivered(current, Delivered.make({ delivery })))
        // Told once: a delivery seen before closes nothing.
        if (closed.length > 0) yield* notifyRoot(sessionID, batch, by)
      }
      return batches.size
    })

    /** Who the session is, as a letter names it. */
    const askerNamed = Effect.fn("QuestionsModel.askerNamed")(function* (sessionID: string) {
      const info = yield* family.info(sessionID)
      return { sessionID, name: askerOf(info ?? { id: sessionID }) }
    })

    /**
     * Put every question of the session's sheet whose letter has not gone to the session it is put to: one letter per
     * ask, under the id recorded with it, then mark it sent; how many went. A session that is gone takes nothing: its
     * letter is marked sent, and the question stays held, going with its asker.
     */
    const sendLetters = Effect.fn("QuestionsModel.sendLetters")(function* (sessionID: string) {
      const unsent = unsentOf((yield* store.read(sessionID)).rows)
      const deliveries = [...new Set(unsent.map((row) => row.letter?.delivery ?? ""))].toSorted()
      const asker = yield* askerNamed(sessionID)
      for (const delivery of deliveries) {
        const rows = unsent.filter((row) => row.letter?.delivery === delivery)
        const [first] = rows
        const to = first?.to ?? ""
        yield* courier
          .deliver(to, delivery, askedLetterOf(asker, rows, first?.letter?.nudge ?? ""))
          .pipe(Effect.catchIf((refused) => refused.gone, () => Effect.logWarning("questions: the session a question is put to is gone", { sessionID, to })))
        yield* apply(sessionID, (current) => decideLetterDelivered(current, LetterDelivered.make({ delivery })))
      }
      return deliveries.length
    })

    /** The sessions the closed questions were put to, told in one line each, which does not wake them. Best effort. */
    const tellClosed = Effect.fn("QuestionsModel.tellClosed")(function* (sessionID: string, events: ReadonlyArray<Event>) {
      const closed = events.flatMap((event) => Arr.filter([event], (candidate): candidate is QuestionClosed => candidate._tag === "QuestionClosed"))
      const told = closed.flatMap((event) => Option.toArray(Option.map(Option.fromNullishOr(event.to), (to) => ({ to, event }))))
      if (told.length === 0) return
      const asker = yield* askerNamed(sessionID)
      for (const { to, event } of told)
        yield* courier
          .notify(to, yield* courier.newDelivery, withdrawnOf(asker, refOf({ sessionID, id: event.id }), event.reason))
          .pipe(Effect.catchCause((cause) => Effect.logWarning("questions: a session was not told a question put to it closed", { sessionID, to, cause })))
    })

    /**
     * Where the session stands in its tree, root first (ancestry.ts): each session up its parents, read once each; one the
     * host lost ends the walk and reads finished. The asker is asking now, so its turn runs whatever its record said.
     */
    const ancestryAt = Effect.fn("QuestionsModel.ancestryAt")(function* (sessionID: string) {
      const links: Array<Link> = []
      const seen = new Set<string>()
      let next = Option.some(sessionID)
      while (Option.isSome(next) && !seen.has(next.value)) {
        const at = next.value
        seen.add(at)
        const info = Option.fromUndefinedOr(yield* family.info(at))
        links.push(linkOf(at, at === sessionID, info))
        next = Option.flatMap(info, (each) => Option.fromUndefinedOr(each.parentID))
      }
      return ancestryOf(links.toReversed())
    })

    /** Ask in the session, its questions put to `route`'s session when it has one; what changed. */
    const askVia = Effect.fn("QuestionsModel.askVia")(function* (
      sessionID: string,
      input: AskInput,
      route: Option.Option<{ readonly to: string; readonly nudge: string }>,
      opening: (opened: ReadonlyArray<Question>) => Effect.Effect<void> = () => Effect.void,
    ) {
      if (Option.isSome(route)) yield* noOptions(input)
      const minted = yield* Option.match(route, {
        onNone: () => Effect.succeedNone,
        onSome: ({ to, nudge }) =>
          Effect.zipWith(courier.newDelivery, ancestryAt(sessionID), (letter, ancestry) => Option.some({ to, nudge, letter, ancestry })),
      })
      const waiting = yield* waitingOf(sessionID)
      const events = yield* apply(sessionID, (sheet, now) => decideAsk(sheet, { ...commandOf(sessionID, input), ...Option.getOrElse(Option.map(minted, (made) => ({ route: made })), () => ({})), waiting }, now))
      yield* tellClosed(sessionID, events)
      yield* opening(events.filter((event): event is QuestionOpened => event._tag === "QuestionOpened").map((event) => event.question))
      if (Option.isSome(route))
        yield* sendLetters(sessionID).pipe(Effect.catchCause((cause) => Effect.logWarning("questions: a question letter was not sent; it goes again later", { sessionID, cause })))
      return {
        opened: events.flatMap((event) => (event._tag === "QuestionOpened" ? [event.question] : [])),
        closed: events.flatMap((event) => (event._tag === "QuestionClosed" ? [{ id: event.id, reason: event.reason }] : [])),
      }
    })

    /** The open rows of `sessionIDs` that `pick` keeps, as questions, oldest first. */
    const reading = Effect.fn("QuestionsModel.reading")(function* (sessionIDs: ReadonlyArray<string>, pick: (rows: ReadonlyArray<Row>) => ReadonlyArray<Row>) {
      // Reading sends nothing: a recorded answer goes when it is given, again with the session's next answer, and at the plugin's start.
      // Only the sessions that have a sheet are read: the tray asks for a whole family, hundreds of subagents
      // of which a few asked, every two seconds and on every change.
      const asked = new Set(yield* store.sessions)
      const sheets = yield* Effect.forEach(
        sessionIDs.filter((sessionID) => asked.has(sessionID)),
        (sessionID) => store.read(sessionID).pipe(Effect.map(Option.some), Effect.orElseSucceed(Option.none<Sheet>)),
      )
      return sheets
        .flatMap((sheet) => Option.toArray(sheet).flatMap((found) => pick(openOf(found.rows)).map(questionOf)))
        .toSorted((left, right) => left.askedAt - right.askedAt)
    })

    /** The refs of the open questions put to `by`, in every sheet. */
    const heldBy = Effect.fn("QuestionsModel.heldBy")(function* (by: string) {
      const sheets = yield* Effect.forEach(yield* store.sessions, (sessionID) => store.read(sessionID).pipe(Effect.orElseSucceed(() => EMPTY)))
      return sheets.flatMap((sheet) => openOf(sheet.rows).flatMap((row) => Arr.filter([refOf(row)], () => row.to === by)))
    })

    const answer = Effect.fn("QuestionsModel.answer")(function* (
      sessionID: string,
      answers: ReadonlyArray<Given>,
      dismissed: ReadonlyArray<string> = [],
      by: Option.Option<string> = Option.none(),
      via?: Via,
    ) {
      const delivery = yield* courier.newDelivery
      const command = AnswerQuestions.make({
        answers,
        dismissed,
        delivery,
        ...Option.getOrElse(Option.map(by, (session) => ({ by: session })), () => ({})),
        ...Option.getOrElse(Option.map(Option.fromUndefinedOr(via), (where) => ({ via: where })), () => ({})),
        // An answer closes a question whatever waits on it; a dismissal reads what does.
        waiting: yield* waitingOf(sessionID),
      })
      const events = yield* apply(sessionID, (sheet, now) => decideAnswers(sheet, command, now))
      const answered = events.flatMap((event) => (event._tag === "QuestionAnswered" && event.dismissed !== true ? [event.id] : []))
      const gone = events.flatMap((event) =>
        (event._tag === "QuestionAnswered" && event.dismissed === true) || (event._tag === "QuestionClosed" && event.reason === "dismissed") ? [event.id] : [],
      )
      // A submit that only dismissed sends nothing: the assumptions already stand.
      if (answered.length > 0) yield* flush(sessionID, by)
      const asked = [...answers.map((given) => given.id.trim()), ...dismissed.map((id) => id.trim())]
      const skipped = [...new Set(asked)].filter((id) => !answered.includes(id) && !gone.includes(id))
      return { answered, dismissed: gone, skipped }
    })

    /** Whether `row` is the owner's own open question, last put to him REASK_MS ago or more at `now`. */
    const pastDue = (now: number) => (row: Row) => Predicate.isUndefined(row.answered) && lastAskedOf(row) + REASK_MS <= now

    const reask = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      // Never during the rest: a question due in it is put again once, at the first pass after it.
      if (rest(now).on) return []
      const sheets = yield* Effect.forEach(yield* store.sessions, (sessionID) =>
        store.read(sessionID).pipe(
          Effect.map((sheet) => ({ sessionID, sheet })),
          Effect.orElseSucceed(() => ({ sessionID, sheet: EMPTY })),
        ),
      )
      // Only a sheet with a question past due reads the sources: most passes read nothing but the sheets.
      const due = sheets.filter(({ sheet }) => ownersOf(ownOf(sheet.rows)).some(pastDue(now))).map(({ sessionID }) => sessionID)
      if (due.length === 0) return []
      const lineages = Arr.dedupe((yield* Effect.forEach(due, lineageOf)).flat())
      const named = yield* namedFor(lineages)
      const reasked = yield* Effect.forEach(due, (sessionID) =>
        apply(sessionID, (sheet, at) => decideReask(sheet, Reask.make({ waiting: waitingIn(sessionID, named), resting: rest(at).on }), at)).pipe(
          Effect.flatMap((events) => tellReasked(sessionID, events)),
          Effect.catchCause((cause) => Effect.as(Effect.logWarning("questions: a due question was not put again", { sessionID, cause }), [])),
        ),
      )
      return reasked.flat()
    })

    /** The asker of each question put again told in one line, which does not wake it; the questions. Best effort. */
    const tellReasked = Effect.fn("QuestionsModel.tellReasked")(function* (sessionID: string, events: ReadonlyArray<Event>) {
      const ids = events.flatMap((event) => Arr.filter([event], (each): each is QuestionReasked => each._tag === "QuestionReasked")).map((event) => event.id)
      if (ids.length === 0) return []
      const rows = openOf((yield* store.read(sessionID)).rows).filter((row) => ids.includes(row.id))
      for (const row of rows)
        yield* courier
          .notify(sessionID, yield* courier.newDelivery, reaskedOf(questionOf(row)))
          .pipe(Effect.catchCause((cause) => Effect.logWarning("questions: the asker was not told its question was put again", { sessionID, cause })))
      return rows.map(questionOf)
    })

    /** The calling session's questions to its orchestrator, refused when one passes options: they take none. */
    const noOptions = (input: AskInput) =>
      Option.match(
        Arr.findFirstIndex(Option.getOrElse(Option.fromUndefinedOr(input.questions), () => []), (question) => Predicate.isNotUndefined(question.options)),
        {
          onNone: () => Effect.void,
          onSome: (index) => Effect.fail(new InvalidQuestion({ index: index + 1, reason: "a question to your orchestrator takes no options: ask in your own words and propose your answer in assume" })),
        },
      )

    /** Withdraw `ids` of `sessionID`, telling the sessions they were put to. Best effort. */
    const withdrawn = (sessionID: string, ids: ReadonlyArray<string>, why: string) =>
      Effect.gen(function* () {
        if (ids.length === 0) return
        const waiting = yield* waitingOf(sessionID)
        const events = yield* apply(sessionID, (sheet, now) => decideAsk(sheet, { ...commandOf(sessionID, { withdraw: [...ids], why }), waiting }, now))
        yield* tellClosed(sessionID, events)
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("questions: held questions were not withdrawn", { sessionID, cause })))

    /** The open rows put to a session, of every sheet, with their sheet's session. */
    const heldRows = Effect.gen(function* () {
      const sheets = yield* Effect.forEach(yield* store.sessions, (sessionID) => store.read(sessionID).pipe(Effect.orElseSucceed(() => EMPTY)))
      return sheets.flatMap((sheet) => heldOf(openOf(sheet.rows)))
    })

    const putBlocking = Effect.fn("QuestionsModel.putBlocking")(function* (
      sessionID: string,
      input: AskInput,
      to: string,
      nudge: string,
      recorded: (asked: Asked) => Effect.Effect<void>,
    ) {
      yield* noOptions(input)
      const mine: Array<Waiter> = []
      const wait = (question: Question) =>
        Effect.map(Deferred.make<Settlement>(), (settled) => {
          const waiter = { sessionID, id: question.id, to, question: question.question, assume: question.assume, settled }
          mine.push(waiter)
          waiters.add(waiter)
        })
      const waitAll = (questions: ReadonlyArray<Question>) => Effect.forEach(questions, wait, { discard: true })
      const open = heldOf(openOf((yield* store.read(sessionID)).rows)).filter((row) => row.to === to)
      const asked = input.questions ?? []
      const same = asked.flatMap((question) => open.filter((row) => normalize(row.question) === normalize(question.question)))
      // The same open questions asked again (the call was cut by a restart): wait on them again, no second letter.
      const rejoin = asked.length > 0 && (input.withdraw ?? []).length === 0 && same.length === asked.length
      const run = Effect.gen(function* () {
        const result: Asked = yield* Option.match(Option.liftPredicate(same.map(questionOf), () => rejoin), {
          onSome: (opened) => Effect.as(waitAll(opened), { opened, closed: [] }),
          onNone: () => askVia(sessionID, input, Option.some({ to, nudge }), waitAll),
        })
        yield* recorded(result).pipe(Effect.ignoreCause)
        // Put to a session that is gone or archived (its run is over): nobody can answer.
        const asked = yield* family.info(to)
        if (Predicate.isUndefined(asked) || asked.archived === true) yield* release(to)
        const settled = yield* Effect.forEach(mine, (waiter) =>
          Effect.map(Deferred.await(waiter.settled), (settlement): Settled => ({ id: waiter.id, question: waiter.question, assume: waiter.assume, ...settlement })),
        )
        return { ...result, settled }
      })
      return yield* run.pipe(Effect.ensuring(Effect.sync(() => mine.forEach((waiter) => waiters.delete(waiter)))))
    })

    const release = Effect.fn("QuestionsModel.release")(function* (to: string) {
      const rows = (yield* heldRows).filter((row) => row.to === to)
      yield* Effect.forEach(rows, (row) => settle(row.sessionID, row.id, { state: "released", reason: RELEASED }), { discard: true })
      const bySession = Arr.groupBy(rows, (row) => row.sessionID)
      yield* Effect.forEach(Object.entries(bySession), ([sessionID, held]) => withdrawn(sessionID, held.map((row) => row.id), RELEASED), { discard: true })
    })

    const withdrawHeld = Effect.fn("QuestionsModel.withdrawHeld")(function* (sessionID: string) {
      const rows = heldOf(openOf((yield* store.read(sessionID).pipe(Effect.orElseSucceed(() => EMPTY))).rows))
      yield* withdrawn(sessionID, rows.map((row) => row.id), "the owner interrupted the asker")
    })

    return {
      putBlocking,
      release: (to) => release(to).pipe(Effect.catchCause((cause) => Effect.logWarning("questions: questions put to a gone session were not released", { to, cause }))),
      withdrawHeld,
      ask: (sessionID, input) => askVia(sessionID, input, Option.none()),
      put: (sessionID, input, to, nudge) => askVia(sessionID, input, Option.some({ to, nudge })),
      open: (sessionIDs) => reading(sessionIDs, ownersOf),
      held: (sessionIDs) => reading(sessionIDs, heldOf),
      waitsOn: (sessionID) =>
        store.read(sessionID).pipe(
          Effect.map((sheet) => heldOf(sheet.rows).length > 0),
          Effect.orElseSucceed(() => false),
        ),
      reply: Effect.fn("QuestionsModel.reply")(function* (by: string, answers: ReadonlyArray<{ readonly id: string; readonly text: string }>) {
        const held = yield* heldBy(by)
        const refs = answers.map((given) => given.id.trim())
        const unknown = refs.filter((ref) => !held.includes(ref))
        if (unknown.length > 0 || refs.length === 0) return yield* new NotHeld({ ids: unknown, held })
        const rows = (yield* heldRows).filter((row) => row.to === by)
        // The answer `accept` takes the assumption the asker proposed as the answer.
        const textOf = (ref: { readonly sessionID: string; readonly id: string }, text: string) =>
          Option.match(Option.liftPredicate(text, (given) => normalize(given) === ACCEPT), {
            onNone: () => text,
            onSome: () => Option.getOrElse(Option.map(Arr.findFirst(rows, (row) => row.sessionID === ref.sessionID && row.id === ref.id), (row) => row.assume), () => text),
          })
        const parsed = answers.flatMap((given) => Option.toArray(Option.map(parseRef(given.id.trim()), (ref) => ({ ...ref, answer: textOf(ref, given.text) }))))
        // One answer call per asking session, in the order the refs were given.
        const byAsker = Arr.groupBy(parsed, (given) => given.sessionID)
        for (const [asker, given] of Object.entries(byAsker))
          yield* answer(asker, Arr.map(given, ({ id, answer: text }) => ({ id, answer: text })), [], Option.some(by))
        return refs
      }),
      answer,
      dismiss: Effect.fn("QuestionsModel.dismiss")(function* (sessionID: string, id: string) {
        const waiting = yield* waitingOf(sessionID)
        yield* apply(sessionID, (sheet) => decideDismiss(sheet, Dismiss.make({ id, waiting })))
      }),
      reask,
      resend: Effect.gen(function* () {
        const sessions = yield* store.sessions
        const letters = yield* Effect.forEach(sessions, (sessionID) =>
          sendLetters(sessionID).pipe(Effect.catchCause((cause) => Effect.logWarning("questions: a question letter was not sent", { sessionID, cause }).pipe(Effect.as(0)))),
        )
        const sent = yield* Effect.forEach(sessions, (sessionID) =>
          flush(sessionID).pipe(
            // A session deleted while no server ran has nobody to read its answers: its sheet goes.
            Effect.catchTag("DeliveryRefused", (refused) =>
              refused.gone ? lock.withPermits(1)(store.remove(sessionID)).pipe(Effect.as(0)) : Effect.fail(refused),
            ),
            Effect.catchCause((cause) => Effect.logWarning("questions: a recorded answer was not sent", { sessionID, cause }).pipe(Effect.as(0))),
          ),
        )
        return [...letters, ...sent].reduce((sum, count) => sum + count, 0)
      }),
      // A question that goes ends the call that waits on it, with why: no handle of it is left waiting on nothing.
      forget: (sessionID) =>
        lock.withPermits(1)(store.remove(sessionID)).pipe(
          Effect.andThen(settleAll(sessionID, { state: "closed", reason: GONE })),
          Effect.andThen(changes.changed(sessionID)),
        ),
      askFor: (command) => apply(command.sessionID, (sheet, now) => decideAskFor(sheet, command, now)).pipe(Effect.asVoid),
      asked: Effect.fn("QuestionsModel.asked")(function* (plugin: string) {
        const sessions = yield* store.sessions
        const sheets = yield* Effect.forEach(sessions, (sessionID) => store.read(sessionID).pipe(Effect.orElseSucceed(() => undefined)))
        return sheets
          .flatMap((sheet) => (sheet === undefined ? [] : fromOf(sheet.rows, plugin)))
          .toSorted((left, right) => left.askedAt - right.askedAt)
          .map(
            (row): PluginQuestion => ({
              sessionID: row.sessionID,
              id: row.id,
              key: row.from?.key ?? "",
              ...(row.answered === undefined ? {} : { answer: row.answered.answer }),
            }),
          )
      }),
      withdrawFor: Effect.fn("QuestionsModel.withdrawFor")(function* (from: From) {
        for (const sessionID of yield* store.sessions)
          yield* apply(sessionID, (sheet) => decideWithdrawFor(sheet, WithdrawFor.make({ from }))).pipe(Effect.ignore)
      }),
      answered: (sessionID, id) =>
        store.read(sessionID).pipe(
          Effect.map((sheet) => ownerQuestionOf(sheet, id)),
          Effect.orElseSucceed((): OwnerQuestion => ({ state: "unknown", id })),
        ),
      kept: (sessionID) =>
        store.read(sessionID).pipe(
          Effect.map(keptIn),
          Effect.orElseSucceed((): ReadonlyArray<Kept> => []),
        ),
    }
  }),
)

/** How long after it was last put an owed question is due again, and the rest it is never put in: as the due pass reads them. */
export { REASK_MS, rest }
