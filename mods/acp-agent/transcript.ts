// What agy does in a turn, written into its child session's transcript as it happens, the way a native subagent's
// step writes its own: its thinking (reasoning), its tool calls (tool parts) and its reply (text), in the order agy
// streams them over ACP. agy's one tool is our code cell, so its call shows as the kernel call it is: the code as its
// input, the cell's answer as its output, and the kernel's own metadata (the calls the cell made inside the host),
// so the kernel's view draws it as it draws any subagent's cell. Any other call agy reports is kept as a generic
// call, never dropped. On a host without the transcript seam (no `reasoning`, no `tool`), only the text is written.
import { Effect, Option, Ref, Schema } from "effect"
import { isOurCall, Said } from "./acp.ts"

/** The kernel tool's name: agy's cell call shows as the kernel call it is, in the kernel's own view. */
export const CELL_TOOL = "kernel"

/** A call written into the transcript, as the host's seam takes it (ExternalAgentToolCall). */
export interface ToolCall {
  readonly callID: string
  readonly tool: string
  readonly input: Readonly<Record<string, Schema.Json>>
  readonly title?: string
}

/** A written call's handle, as the host's seam gives it (ExternalAgentToolHandle); a closed call's methods do nothing. */
export interface ToolHandle {
  readonly update: (input: { readonly title?: string; readonly metadata?: Readonly<Record<string, Schema.Json>>; readonly output?: string }) => Effect.Effect<void>
  readonly complete: (input: { readonly output: string; readonly title?: string; readonly metadata?: Readonly<Record<string, Schema.Json>> }) => Effect.Effect<void>
  readonly fail: (message: string) => Effect.Effect<void>
}

/** Where a turn's transcript goes: its text always; its thinking and its calls when the host takes them. */
export interface Writer {
  readonly text: (delta: string) => Effect.Effect<void>
  readonly reasoning: Option.Option<(delta: string) => Effect.Effect<void>>
  readonly tool: Option.Option<(call: ToolCall) => Effect.Effect<ToolHandle>>
  /** Where agy's usage while the turn runs goes (the step's live figures). */
  readonly usage: (said: Extract<Said, { _tag: "Usage" }>) => Effect.Effect<void>
}

/** What a cell answered: whether it ran, its words, and the kernel call's metadata. */
export interface CellRan {
  readonly ok: boolean
  readonly text: string
  readonly metadata?: Readonly<Record<string, Schema.Json>>
}

/** One turn's transcript. */
export interface Transcript {
  /** What agy said, written as it comes. */
  readonly said: (said: Said) => Effect.Effect<void>
  /** A cell of this turn ran: the open cell call with its code (else the oldest open one) ends with what it answered. */
  readonly cell: (code: string, ran: CellRan) => Effect.Effect<void>
  /** agy ended mid-turn and starts again: each call still open ends errored; the new agy's calls are new parts. */
  readonly restarted: (why: string) => Effect.Effect<void>
}

interface Open {
  readonly id: string
  readonly handle: ToolHandle
  /** A cell call's code; none for any other call. */
  readonly code: Option.Option<string>
}

const decodeCode = Schema.decodeUnknownOption(Schema.String)

/** What a call agy failed without words says. */
export const FAILED_WORDS = "agy reported that this call failed."

/** A title, when there is one. */
const titled = (title: Option.Option<string>): { readonly title?: string } => Option.match(title, { onNone: () => ({}), onSome: (said) => ({ title: said }) })

/** An output so far, when there is one. */
const withOutput = (output: Option.Option<string>): { readonly output?: string } => Option.match(output, { onNone: () => ({}), onSome: (said) => ({ output: said }) })

/** A transcript writing through `writer`. */
export const make = (writer: Writer): Effect.Effect<Transcript> =>
  Effect.gen(function* () {
    const open = yield* Ref.make<ReadonlyArray<Open>>([])
    // Each agy started again in the turn numbers its calls apart: agy may reuse an id, and a repeat is the host's defect.
    const generation = yield* Ref.make(0)

    const take = (pick: (calls: ReadonlyArray<Open>) => Option.Option<Open>) =>
      Ref.modify(open, (calls): readonly [Option.Option<Open>, ReadonlyArray<Open>] => {
        const found = pick(calls)
        return [found, Option.match(found, { onNone: () => calls, onSome: (one) => calls.filter((call) => call !== one) })]
      })
    const find = (id: string) => Effect.map(Ref.get(open), (calls) => Option.fromUndefinedOr(calls.find((call) => call.id === id)))

    const begin = (call: Extract<Said, { _tag: "Call" }>, tool: (call: ToolCall) => Effect.Effect<ToolHandle>) =>
      Effect.gen(function* () {
        const code = Option.filter(decodeCode(call.input.code), () => isOurCall(call))
        const n = yield* Ref.get(generation)
        const handle = yield* tool({
          callID: Option.match(Option.liftPredicate(n, (k) => k > 0), { onNone: () => call.id, onSome: (k) => `${call.id}#${k}` }),
          tool: Option.match(code, { onSome: () => CELL_TOOL, onNone: () => `agy_${Option.getOrElse(call.kind, () => "tool")}` }),
          input: Option.match(code, { onSome: (said) => ({ code: said }), onNone: () => ({ ...call.input }) }),
          ...titled(call.title),
        })
        yield* Ref.update(open, (calls) => [...calls, { id: call.id, handle, code }])
      })

    const change = (said: Extract<Said, { _tag: "CallUpdate" }>) =>
      Effect.gen(function* () {
        const status = Option.getOrElse(said.status, () => "")
        if (status === "completed" || status === "failed") {
          const call = yield* take((calls) => Option.fromUndefinedOr(calls.find((one) => one.id === said.id)))
          const end = (one: Open) => {
            if (status === "failed") return one.handle.fail(Option.getOrElse(said.output, () => FAILED_WORDS))
            return one.handle.complete({ output: Option.getOrElse(said.output, () => ""), ...titled(said.title) })
          }
          return yield* Effect.forEach(Option.toArray(call), end, { discard: true })
        }
        const call = yield* find(said.id)
        yield* Effect.forEach(Option.toArray(call), (one) => one.handle.update({ ...titled(said.title), ...withOutput(said.output) }), { discard: true })
      })

    const said = (one: Said): Effect.Effect<void> =>
      Said.$match(one, {
        Text: ({ delta }) => writer.text(delta),
        Thought: ({ delta }) => Option.match(writer.reasoning, { onNone: () => Effect.void, onSome: (write) => write(delta) }),
        Call: (call) =>
          Option.match(writer.tool, {
            onNone: () => Effect.void,
            // A call agy reports again is the same call: its title may have changed.
            onSome: (tool) => Effect.flatMap(find(call.id), Option.match({ onNone: () => begin(call, tool), onSome: (open) => open.handle.update({ ...titled(call.title) }) })),
          }),
        CallUpdate: change,
        Usage: writer.usage,
      })

    const cell = (code: string, ran: CellRan) =>
      Effect.gen(function* () {
        const call = yield* take((calls) => Option.orElse(Option.fromUndefinedOr(calls.find((one) => Option.contains(one.code, code))), () => Option.fromUndefinedOr(calls.find((one) => Option.isSome(one.code)))))
        const end = (one: Open) => {
          if (!ran.ok) return one.handle.fail(ran.text)
          return one.handle.complete({ output: ran.text, ...Option.match(Option.fromUndefinedOr(ran.metadata), { onNone: () => ({}), onSome: (metadata) => ({ metadata: { ...metadata } }) }) })
        }
        yield* Effect.forEach(Option.toArray(call), end, { discard: true })
      })

    const restarted = (why: string) =>
      Effect.gen(function* () {
        const calls = yield* Ref.getAndSet(open, [])
        yield* Ref.update(generation, (n) => n + 1)
        yield* Effect.forEach(calls, (call) => call.handle.fail(why), { discard: true })
      })

    return { said, cell, restarted }
  })
