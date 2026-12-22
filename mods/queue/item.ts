// One entry of the queue: what the agent says runs, waits, is scheduled,
// comes next, needs the owner, or is done; whose it is; for work in a
// subagent, that subagent's session; and where it sits in the plan: the items
// it waits on (`after`) and what follows each of its outcomes (`on`). The
// `queue` tool takes items as the agent writes them (ItemInput, all text but
// the links); `itemOf` checks one and gives the Item the queue stores, or says
// what is wrong with it.
import { Array as Arr, Effect, Option, Result, Schema } from "effect"

/** What an item is doing, in the order the sidebar groups them. */
export const STATES = ["needs-you", "running", "waiting", "scheduled", "next", "done"] as const
export const State = Schema.Literals(STATES)
export type State = typeof State.Type

/** Whose the work is: this agent's, or another session's or agent's (named by `who`). */
export const OWNERS = ["mine", "other"] as const
export const Owner = Schema.Literals(OWNERS)
export type Owner = typeof Owner.Type

/** An item's colour, set by the agent: red is the one the digest ever shows a message red for. */
export const LEVELS = ["red", "amber", "green"] as const
export const Level = Schema.Literals(LEVELS)
export type Level = typeof Level.Type

/** At most this many `after` ids and `on` outcomes on one item. */
export const MAX_LINKS = 8
/** An outcome's name and what follows it stay this short. */
export const MAX_OUTCOME = 24
export const MAX_NEXT = 80
/** At most this many answer choices on one item, as ask_user_async allows; a label stays this short. */
export const MAX_CHOICES = 4
export const MAX_LABEL = 60

/** An answer the agent offers the owner for an item: a label to pick, and what it means. */
export const Choice = Schema.Struct({ label: Schema.String, description: Schema.optionalKey(Schema.String) })
export type Choice = typeof Choice.Type

/** The owner's answer to an item, sent to the agent at `at` (epoch ms); the agent's next write of the item clears it. */
export const Answered = Schema.Struct({ answer: Schema.String, at: Schema.Number })
export type Answered = typeof Answered.Type

/** An item as the queue stores it. `doneAt` (epoch ms) is when it became done; the queue sets it. */
export const Item = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  state: State,
  owner: Owner,
  who: Schema.optionalKey(Schema.String),
  /** ISO 8601, for a scheduled or dated item. */
  at: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  /** The subagent session doing this work; the sidebar shows its live state instead of `state`. */
  session: Schema.optionalKey(Schema.String),
  /** The orchestrate unit this item is about: the digest puts that unit's rounds under it. */
  unit: Schema.optionalKey(Schema.String),
  /** Its colour, as the agent judges it; only `red` shows red in the digest. */
  level: Schema.optionalKey(Level),
  /** The ids of the items this one waits on. */
  after: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The wake it waits on, an alarm's or a monitor's id: the stale check asks whether it still pends. */
  wake: Schema.optionalKey(Schema.String),
  /** The commits it is about: the stale check asks whether they are on the default branch. */
  commits: Schema.optionalKey(Schema.Array(Schema.String)),
  /** What follows each outcome, in the order written: `{ accepted: "land" }`, an item's id or a few words. */
  on: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** The answers the owner may pick when they press the item; the Queue tab offers its own when there are none. */
  choices: Schema.optionalKey(Schema.Array(Choice)),
  /** The open owner question (ask_user_async) this item waits on: its id, or its ref `<session>:<id>`. An item stored before it was asked for may lack it. */
  ask: Schema.optionalKey(Schema.String),
  doneAt: Schema.optionalKey(Schema.Number),
  /** The owner's last answer, sent and not yet followed by a write of the item; only the queue sets it. */
  answered: Schema.optionalKey(Answered),
})
export type Item = typeof Item.Type

/**
 * An item as the agent writes it. Every field is text so that a wrong value
 * reaches `itemOf`, which names it, rather than a schema error. `text` and
 * `state` may be left out only when patching an item that exists.
 */
export const ItemInput = Schema.Struct({
  id: Schema.String.annotate({ description: "A short stable slug you choose, e.g. 'pool-worker'. Patch and remove name items by it." }),
  text: Schema.optional(Schema.String).annotate({ description: "One line saying what it is." }),
  state: Schema.optional(Schema.String).annotate({ description: `One of: ${STATES.join(", ")}.` }),
  owner: Schema.optional(Schema.String).annotate({ description: "mine (default) or other: another session or agent's work." }),
  who: Schema.optional(Schema.String).annotate({ description: "For owner other: whose it is (a session, pane or agent)." }),
  at: Schema.optional(Schema.String).annotate({ description: "ISO 8601 date-time; required for scheduled, allowed on any dated item." }),
  detail: Schema.optional(Schema.String).annotate({ description: "A few words, e.g. a pane. Nothing reads an id or a hash from it: those go in session, wake, ask and commits." }),
  session: Schema.optional(Schema.String).annotate({
    description: "The subagent session id doing this work (from the subagent tool's result). The sidebar then shows that session's live state; do not copy its status.",
  }),
  unit: Schema.optional(Schema.String).annotate({ description: "The orchestrate unit this item is about (its name, as in its lane); '' clears." }),
  level: Schema.optional(Schema.String).annotate({ description: `How it stands: ${LEVELS.join(", ")}. Only red shows red in the digest; '' clears.` }),
  after: Schema.optional(Schema.Array(Schema.String)).annotate({ description: "Ids of the items this one waits on, e.g. ['impl-r1']. [] clears." }),
  wake: Schema.optional(Schema.String).annotate({ description: "The id of the alarm or monitor this item waits on, e.g. 'w0ab12c': the queue check tells you when it ends. '' clears." }),
  commits: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: "The commits this item is about (hashes, 7 to 40 hex digits), e.g. work to land: the queue check tells you when one stays off the default branch. [] clears.",
  }),
  on: Schema.optional(Schema.Record(Schema.String, Schema.String)).annotate({
    description: "What follows each outcome: an item id or a few words, e.g. {accepted: 'land', changes: 'fix round 2', failed: 'tell owner'}. {} clears.",
  }),
  ask: Schema.optional(Schema.String).annotate({
    description: "The id of the open ask_user_async question this item waits on, e.g. 'q3'. Required for needs-you; for waiting, give ask, after, session, wake, commits or at. '' clears.",
  }),
  choices: Schema.optional(Schema.Array(Schema.Struct({ label: Schema.String, description: Schema.optional(Schema.String) }))).annotate({
    description: `At most ${MAX_CHOICES} answers the owner can pick when they press the item; they may also type their own. [] clears.`,
  }),
})
export type ItemInput = typeof ItemInput.Type

/** An item `itemOf` cannot accept, and why. */
export class InvalidItem extends Schema.TaggedError<InvalidItem>()("InvalidItem", { id: Schema.String, reason: Schema.String }) {}

/** An item whose state is not one of STATES. */
export class UnknownState extends Schema.TaggedError<UnknownState>()("UnknownState", { id: Schema.String, state: Schema.String }) {}

/** Why a needs-you item with no ask is refused, and what to do. */
export const NEEDS_ASK = "a needs-you item names the open question it waits on: ask it (ask_user_async) and set ask to its id, e.g. 'q3'"
/** Why a waiting item that names nothing it waits on is refused, and what to do. */
export const WAITING_ON =
  "a waiting item says what it waits on: ask it (ask_user_async) and set ask to its id, or set after to the ids of the items it waits on, session to the subagent's id, wake to the id of the alarm or monitor, commits to the hashes to land, or at to an ISO time to look again (for a job or install: when it should be done); '' names nothing"

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,47}$/

/** Text on one line: runs of whitespace, newlines included, become one space. */
export const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()

const isState = (value: string): value is State => (STATES as ReadonlyArray<string>).includes(value)
const isOwner = (value: string): value is Owner => (OWNERS as ReadonlyArray<string>).includes(value)

/** An optional text field, on one line; empty counts as absent. */
const field = (value: string | undefined): string | undefined => {
  const line = value === undefined ? "" : oneLine(value)
  return line === "" ? undefined : line
}

/** A link written as one line: runs of whitespace become one space. */
const pairOf = ([outcome, next]: readonly [string, string]): readonly [string, string] => [oneLine(outcome), oneLine(next)]

/** `after` as stored: one line each, no blanks, no repeats, not the item itself. */
const afterOf = (id: string, ids: ReadonlyArray<string>): Result.Result<ReadonlyArray<string>, InvalidItem> => {
  const kept = [...new Set(ids.values().map(oneLine).filter((each) => each !== "" && each !== id))]
  if (kept.length > MAX_LINKS) return Result.fail(new InvalidItem({ id, reason: `after names at most ${MAX_LINKS} items` }))
  return Result.succeed(kept)
}

/** `on` as stored, in the order written: each outcome and what follows it on one line, both short. */
const onOf = (id: string, on: Readonly<Record<string, string>>): Result.Result<Readonly<Record<string, string>>, InvalidItem> => {
  const outcomes = Object.entries(on)
    .values()
    .map(pairOf)
    .filter(([outcome, next]) => outcome !== "" && next !== "")
    .toArray()
  if (outcomes.length > MAX_LINKS) return Result.fail(new InvalidItem({ id, reason: `on names at most ${MAX_LINKS} outcomes` }))
  const long = Arr.findFirst(outcomes, ([outcome, next]) => [...outcome].length > MAX_OUTCOME || [...next].length > MAX_NEXT)
  if (Option.isSome(long))
    return Result.fail(new InvalidItem({ id, reason: `on "${long.value[0]}": keep an outcome to ${MAX_OUTCOME} characters and what follows to ${MAX_NEXT}` }))
  return Result.succeed(Object.fromEntries(outcomes))
}

/**
 * The choices of the item `input` describes over `previous`: as written, each
 * label and description on one line, else as they were; none is left out, so
 * `[]` clears them. At most MAX_CHOICES, each with a short label of its own.
 */
export const choicesOf = (
  id: string,
  input: Pick<ItemInput, "choices">,
  previous: Option.Option<{ readonly choices?: ReadonlyArray<Choice> }>,
): Result.Result<Option.Option<ReadonlyArray<Choice>>, InvalidItem> =>
  Option.match(Option.fromNullishOr(input.choices), {
    onNone: () => Result.succeed(Option.flatMapNullishOr(previous, (item) => item.choices)),
    onSome: (written) => Result.map(checkedChoices(id, written.map(choiceOf)), (choices) => Option.liftPredicate(choices, Arr.isReadonlyArrayNonEmpty)),
  })

/** A choice as stored: its label and description on one line, a blank description left out. */
const choiceOf = (choice: { readonly label: string; readonly description?: string }): Choice =>
  Option.match(Option.fromNullishOr(field(choice.description)), {
    onNone: () => ({ label: oneLine(choice.label) }),
    onSome: (description) => ({ label: oneLine(choice.label), description }),
  })

/** Choices within the limits: at most MAX_CHOICES, each with a short label of its own. */
const checkedChoices = (id: string, choices: ReadonlyArray<Choice>): Result.Result<ReadonlyArray<Choice>, InvalidItem> => {
  const invalid = (reason: string) => Result.fail(new InvalidItem({ id, reason }))
  if (choices.length > MAX_CHOICES) return invalid(`choices holds at most ${MAX_CHOICES}`)
  if (choices.some((choice) => choice.label === "")) return invalid("a choice has no label")
  const long = Arr.findFirst(choices, (choice) => [...choice.label].length > MAX_LABEL)
  if (Option.isSome(long)) return invalid(`choice "${long.value.label}": keep a label to ${MAX_LABEL} characters`)
  const labels = choices.map((choice) => choice.label.toLowerCase())
  if (labels.some((label, at) => labels.indexOf(label) !== at)) return invalid("two choices share a label")
  return Result.succeed(choices)
}

/** An item's place in the digest: the unit it is about, and its colour. */
export interface Tags {
  readonly unit?: string
  readonly level?: Level
}

const isLevel = Schema.is(Level)

/** A tag as written ('' clears), else as it was. */
const tagOf = (written: Option.Option<string>, before: Option.Option<string>): Option.Option<string> =>
  Option.match(written, { onNone: () => before, onSome: (text) => Option.liftPredicate(oneLine(text), (line) => line !== "") })

/**
 * The unit and level of the item `input` describes over `previous`: as written, else as they were; an empty one
 * is left out, so '' clears it. A level is one of LEVELS.
 */
export const tagsOf = (id: string, input: Pick<ItemInput, "unit" | "level">, previous: Option.Option<Tags>): Result.Result<Tags, InvalidItem> => {
  const unit = tagOf(Option.fromNullishOr(input.unit), Option.flatMapNullishOr(previous, (item) => item.unit))
  const level = tagOf(Option.fromNullishOr(input.level), Option.flatMapNullishOr(previous, (item) => item.level))
  if (Option.exists(level, (each) => !isLevel(each))) return Result.fail(new InvalidItem({ id, reason: `level must be one of ${LEVELS.join(", ")}` }))
  return Result.succeed({
    ...Option.match(unit, { onNone: () => ({}), onSome: (each) => ({ unit: each }) }),
    ...Option.match(Option.filter(level, isLevel), { onNone: () => ({}), onSome: (each) => ({ level: each }) }),
  })
}

/** An item's links: the items it waits on, and what follows each of its outcomes. */
export interface Links {
  readonly after?: ReadonlyArray<string>
  readonly on?: Readonly<Record<string, string>>
}

/**
 * The links of the item `input` describes over `previous` (the stored item,
 * when patching): `after` and `on` as written, else as they were; an empty
 * one is left out, so `[]` and `{}` clear them.
 */
export const linksOf = (id: string, input: Pick<ItemInput, "after" | "on">, previous: Option.Option<Links>): Result.Result<Links, InvalidItem> =>
  Result.gen(function* () {
    const after = yield* Option.match(Option.fromNullishOr(input.after), {
      onNone: () => Result.succeed(Option.getOrElse(Option.flatMapNullishOr(previous, (item) => item.after), Arr.empty)),
      onSome: (ids) => afterOf(id, ids),
    })
    const on = yield* Option.match(Option.fromNullishOr(input.on), {
      onNone: () => Result.succeed(Option.getOrElse(Option.flatMapNullishOr(previous, (item) => item.on), () => ({}))),
      onSome: (outcomes) => onOf(id, outcomes),
    })
    return {
      ...Arr.match(after, { onEmpty: () => ({}), onNonEmpty: (ids) => ({ after: ids }) }),
      ...Arr.match(Object.keys(on), { onEmpty: () => ({}), onNonEmpty: () => ({ on }) }),
    }
  })

/** What an item names outside the queue for the stale check to ask about: a wake and commits. */
export interface Watched {
  readonly wake?: string
  readonly commits?: ReadonlyArray<string>
}

const HEX = new Set("0123456789abcdef")
/** A commit's hash or its short form: 7 to 40 hex digits. */
const isHash = (text: string): boolean => text.length >= 7 && text.length <= 40 && [...text].every((digit) => HEX.has(digit))

/** `commits` as stored: hashes in lower case, no blanks, no repeats. */
const commitsOf = (id: string, written: ReadonlyArray<string>): Result.Result<ReadonlyArray<string>, InvalidItem> => {
  const tidied = Arr.dedupe(written.map((each) => oneLine(each).toLowerCase()))
  const kept = Arr.filter(tidied, (each) => each !== "")
  const wrong = Arr.findFirst(kept, (each) => !isHash(each))
  if (Option.isSome(wrong)) return Result.fail(new InvalidItem({ id, reason: `commits holds commit hashes (7 to 40 hex digits), not "${wrong.value}"` }))
  if (kept.length > MAX_LINKS) return Result.fail(new InvalidItem({ id, reason: `commits names at most ${MAX_LINKS} commits` }))
  return Result.succeed(kept)
}

/**
 * The wake and commits of the item `input` describes over `previous`: as written, else as they were; an empty one is
 * left out, so `''` and `[]` clear them. Words where an id or a hash belongs are refused: they would never match.
 */
export const watchedOf = (id: string, input: Pick<ItemInput, "wake" | "commits">, previous: Option.Option<Watched>): Result.Result<Watched, InvalidItem> =>
  Result.gen(function* () {
    const wake = tagOf(Option.fromNullishOr(input.wake), Option.flatMapNullishOr(previous, (item) => item.wake))
    if (Option.exists(wake, (each) => each.includes(" ")))
      return yield* Result.fail(new InvalidItem({ id, reason: `wake is one alarm or monitor id, e.g. 'w0ab12c', not "${Option.getOrElse(wake, () => "")}"` }))
    const commits = yield* Option.match(Option.fromNullishOr(input.commits), {
      onNone: () => Result.succeed(Option.getOrElse(Option.flatMapNullishOr(previous, (item) => item.commits), Arr.empty)),
      onSome: (written) => commitsOf(id, written),
    })
    return {
      ...Option.match(wake, { onNone: () => ({}), onSome: (each) => ({ wake: each }) }),
      ...Arr.match(commits, { onEmpty: () => ({}), onNonEmpty: (each) => ({ commits: each }) }),
    }
  })

/**
 * `item` when it says what it waits on, as a write must: a needs-you item names its ask; a waiting item names an ask, the
 * items it waits on (`after`), a subagent's `session`, a `wake`, `commits` or a time (`at`). Any other item as it is.
 */
export const waitOf = (item: Item): Result.Result<Item, InvalidItem> => {
  if (item.state === "needs-you" && !("ask" in item)) return Result.fail(new InvalidItem({ id: item.id, reason: NEEDS_ASK }))
  if (item.state === "waiting" && !["ask", "after", "session", "wake", "commits", "at"].some((key) => key in item)) return Result.fail(new InvalidItem({ id: item.id, reason: WAITING_ON }))
  return Result.succeed(item)
}

/** The ask of the item `input` describes over `previous`: as written, else as it was; '' clears it. */
export const askOf = (input: Pick<ItemInput, "ask">, previous: Option.Option<Item>): Option.Option<string> =>
  Option.filter(
    Option.map(
      Option.orElse(Option.fromNullishOr(input.ask), () => Option.flatMapNullishOr(previous, (item) => item.ask)),
      oneLine,
    ),
    (line) => line !== "",
  )

/**
 * The item `input` describes, over `previous` (the stored item with its id,
 * when patching): fields `input` leaves out keep their value. Becoming done
 * stamps `doneAt` with `now`; staying done keeps the first stamp.
 */
export const itemOf = (input: ItemInput, previous: Item | undefined, now: number): Effect.Effect<Item, InvalidItem | UnknownState> =>
  Effect.gen(function* () {
    const id = input.id.trim()
    if (!SLUG.test(id)) return yield* new InvalidItem({ id: input.id, reason: "id must be a short slug: letters, digits, . _ : -, at most 48" })
    const text = input.text === undefined ? previous?.text : oneLine(input.text)
    if (text === undefined || text === "") return yield* new InvalidItem({ id, reason: "text is required (one line)" })
    const stateText = input.state?.trim() ?? previous?.state
    if (stateText === undefined) return yield* new InvalidItem({ id, reason: `state is required: one of ${STATES.join(", ")}` })
    if (!isState(stateText)) return yield* new UnknownState({ id, state: stateText })
    const ownerText = input.owner?.trim() ?? previous?.owner ?? "mine"
    if (!isOwner(ownerText)) return yield* new InvalidItem({ id, reason: `owner must be mine or other, not "${ownerText}"` })
    const kept = {
      who: field(input.who ?? previous?.who),
      detail: field(input.detail ?? previous?.detail),
      session: field(input.session ?? previous?.session),
    }
    let at = field(input.at ?? previous?.at)
    if (at !== undefined) {
      const time = Date.parse(at)
      if (!Number.isFinite(time)) return yield* new InvalidItem({ id, reason: `at must be an ISO 8601 date-time, not "${at}"` })
      at = new Date(time).toISOString()
    }
    const links = yield* Effect.fromResult(linksOf(id, input, Option.fromNullishOr(previous)))
    const tags = yield* Effect.fromResult(tagsOf(id, input, Option.fromNullishOr(previous)))
    const watched = yield* Effect.fromResult(watchedOf(id, input, Option.fromNullishOr(previous)))
    const choices = yield* Effect.fromResult(choicesOf(id, input, Option.fromNullishOr(previous)))
    if (stateText === "scheduled" && at === undefined) return yield* new InvalidItem({ id, reason: "a scheduled item needs at (ISO 8601)" })
    const ask = askOf(input, Option.fromNullishOr(previous))
    const doneAt = stateText !== "done" ? undefined : previous?.state === "done" && previous.doneAt !== undefined ? previous.doneAt : now
    return yield* Effect.fromResult(waitOf({
      id,
      text,
      state: stateText,
      owner: ownerText,
      ...(kept.who === undefined ? {} : { who: kept.who }),
      ...(at === undefined ? {} : { at }),
      ...(kept.detail === undefined ? {} : { detail: kept.detail }),
      ...(kept.session === undefined ? {} : { session: kept.session }),
      ...Option.match(ask, { onNone: () => ({}), onSome: (named) => ({ ask: named }) }),
      ...tags,
      ...links,
      ...watched,
      ...Option.match(choices, { onNone: () => ({}), onSome: (kept) => ({ choices: kept }) }),
      ...(doneAt === undefined ? {} : { doneAt }),
    }))
  })

/** `item` with the owner's `answer` recorded as sent at `now`, until the agent next writes the item. */
export const answeredOf = (item: Item, answer: string, now: number): Item => ({ ...item, answered: { answer, at: now } })
