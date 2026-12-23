// Counts what the owner's answer letters cost the transcript's rows, and holds what the rows then read against a walk of
// the whole transcript; prints one case as JSON. answer-cost.test.ts runs it, a process per case, on the Solid build
// that re-runs computations:
//   bun --conditions=browser mods/prime/tui/answer-cost.count.ts <case> <parts or seed> <letters>
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import { argv } from "bun"
import { Array as Arr, Console, Effect, Equal, Option, Schema } from "effect"
import { ownerAnswers } from "../answer.ts"
import { EMPTY_INDEX, withLoaded, withPage } from "../ask.ts"
import { noticeRun, underAnswerRow } from "../notices.ts"
import type { Message, Part } from "../session.ts"
import { ask, counted, letter, shell, step, text, transcript, world } from "./answer-cost.fixture.ts"

const START = withPage(EMPTY_INDEX, [], Option.none())
const cost = (run: () => void) => {
  const { visits, decodes } = counted(run)
  return { visits, decodes }
}

/** What each thing the TUI does costs once the transcript is indexed, and what its rows then show. */
const passes = (parts: number, letters: number) => {
  const at = world(transcript(parts, letters))
  const shown = {
    own: at.notices().filter((each) => each.own).length,
    choices: at.notices().flatMap((each) => each.answers.map((answer) => answer.options.length)),
    learned: at.learned().prompts.length,
  }
  return {
    ...shown,
    reads: {
      measure: cost(() => at.measure()),
      notices: cost(() =>
        at.messages.forEach((message) => {
          ownerAnswers(at.messages, message)
          noticeRun(at.messages, message.id)
          underAnswerRow(at.messages, message.id)
        }),
      ),
      learn: cost(() => withLoaded(START, at.messages)),
      token: cost(() => at.token(" on")),
      message: cost(() => at.edit((messages) => messages.push({ id: "next", type: "user", time: { created: 1e9 }, text: "next" }))),
    },
    asking: cost(() => at.push("live", ask("again", "question 0?"))),
    calling: cost(() => at.push("live", shell("more"))),
  }
}

type Call = { readonly tool: string; readonly questions: ReadonlyArray<{ readonly question: string; readonly options?: ReadonlyArray<{ readonly label: string }> }> }
const Questions = Schema.decodeUnknownOption(
  Schema.Struct({ questions: Schema.Array(Schema.Struct({ question: Schema.String, options: Schema.optional(Schema.Array(Schema.Struct({ label: Schema.String }))) })) }),
)
const Answers = Schema.decodeUnknownOption(
  Schema.Struct({ answers: Schema.Array(Schema.Struct({ id: Schema.String, question: Schema.String, assume: Schema.String, answer: Schema.String, matches: Schema.Boolean })) }),
)
const callOf = (part: Part): ReadonlyArray<Call> => {
  if (part.type !== "tool") return []
  return Option.toArray(Option.map(Questions(part.state.input), ({ questions }) => ({ tool: part.name, questions })))
}

/** The answers by a walk over the whole transcript for each question: the newest call that asked it decides. */
const walked = (messages: ReadonlyArray<Message>, message: Message) => {
  if (message.type !== "synthetic") return []
  const answers = Option.match(Answers(message.metadata), { onNone: () => [], onSome: (found) => found.answers })
  const found = answers.map((each) =>
    Arr.findLast(
      messages.flatMap((every) => Arr.fromOption(Option.liftPredicate(every, (one) => one.type === "assistant"))).flatMap((every) => every.content).flatMap(callOf),
      (call) => call.questions.some((asked) => asked.question === each.question),
    ),
  )
  if (found.some((call) => Option.exists(call, (by) => by.tool === "ask_orchestrator"))) return []
  return Arr.zipWith(answers, found, (each, call) => ({
    ...each,
    options: Option.match(Option.filter(call, (by) => by.tool === "ask_user_async"), {
      onNone: () => [],
      onSome: (by) => by.questions.filter((asked) => asked.question === each.question).slice(0, 1).flatMap((asked) => asked.options ?? []),
    }),
  }))
}

/** Numbers below `below` from `seed`, the same for the same seed. */
const drawn = (seed: number) => {
  let state = seed * 2_654_435_761 + 1
  return (below: number) => {
    state = (Math.imul(state ^ (state >>> 15), 2_246_822_519) + 0x9e3779b9) >>> 0
    return (state >>> 8) % below
  }
}
const plain = (messages: ReadonlyArray<Message>): ReadonlyArray<Message> =>
  messages.map((message) => {
    if (message.type !== "assistant") return { ...message }
    return { ...message, content: message.content.map((part) => ({ ...part })) }
  })

/**
 * Forty changes drawn from `seed` in any order: letters, asking calls in new and old steps, history paged in above,
 * messages gone, a call whose input arrives in place, tokens. After each, what the rows read of the store against a walk
 * and against the same reads of a copy no store holds. Gives how often answers with choices showed, and what differed.
 */
const arrivals = (seed: number) => {
  const pick = drawn(seed)
  const at = world([step("live", 0, [text("Work")])])
  const words = () => `question ${pick(4)}?`
  const tool = () => Option.getOrElse(Arr.get(["ask_user_async", "ask_orchestrator", "question"], pick(4)), () => "ask_user_async")
  const differed: Array<string> = []
  let choices = 0
  const same = <A>(what: string, kept: A, fresh: A) => {
    if (!Equal.equals(kept, fresh)) differed.push(what)
  }
  Arr.range(1, 40).forEach((turn) => {
    const steps = at.messages.filter((message) => message.type === "assistant")
    const any = () => Option.getOrElse(Option.map(Arr.get(steps, pick(steps.length)), (found) => found.id), () => "")
    const kinds: ReadonlyArray<() => void> = [
      () => at.edit((messages) => messages.push(letter(`l${turn}`, turn, words()))),
      () => at.push(any(), ask(`a${turn}`, words(), tool())),
      () => at.edit((messages) => messages.push(step(`s${turn}`, turn, [text("on"), ask(`a${turn}`, words(), tool())]))),
      () => at.edit((messages) => messages.unshift(step(`h${turn}`, -turn, [ask(`a${turn}`, words(), tool())]))),
      () => at.edit((messages) => messages.splice(pick(messages.length), Number(messages.length > 6))),
      () => {
        const id = any()
        at.push(id, shell(`c${turn}`))
        at.edit((messages) =>
          messages
            .filter((message) => message.id === id)
            .flatMap((message) => {
              if (message.type !== "assistant") return []
              return message.content.slice(-1)
            })
            .forEach((part) => Object.assign(part, { name: tool(), state: { status: "running", input: { questions: [{ question: words(), options: [{ label: `late ${turn}` }] }] } } })),
        )
      },
      () => at.token(" more"),
    ]
    Option.map(Arr.get(kinds, pick(kinds.length)), (change) => change())
    const now = plain(at.messages)
    at.messages.forEach((message, index) => {
      const answers = ownerAnswers(at.messages, message)
      choices += answers.filter((each) => each.options.length > 0).length
      same(`${turn} answers`, answers, Option.match(Arr.get(now, index), { onNone: () => [], onSome: (copy) => walked(now, copy) }))
      same(`${turn} run`, noticeRun(at.messages, message.id).map((each) => each.id), noticeRun(now, message.id).map((each) => each.id))
      same(`${turn} under`, underAnswerRow(at.messages, message.id), underAnswerRow(now, message.id))
    })
    same(`${turn} learned`, withLoaded(START, at.messages).prompts, withLoaded(START, now).prompts)
    same(`${turn} pin`, at.pin().ask, world(now).pin().ask)
  })
  return { choices, differed }
}

const printed = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))
const CASES = {
  passes: (parts: number, letters: number) => Effect.sync(() => passes(parts, letters)),
  arrivals: (seeds: number) => Effect.sync(() => Arr.range(1, seeds).map((seed) => ({ seed, ...arrivals(seed) }))),
}
const isCase = (name: string): name is keyof typeof CASES => name in CASES
const [, , name = "", size = "", letters = ""] = argv
BunRuntime.runMain(
  Option.match(Option.liftPredicate(name, isCase), {
    onNone: () => Effect.die(`no case ${name}`),
    onSome: (known) => CASES[known](Number(size), Number(letters)).pipe(Effect.flatMap(printed), Effect.flatMap(Console.log)),
  }),
)
