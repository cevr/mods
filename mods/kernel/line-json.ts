// The line-JSON worker protocol (WORKER-CONTRACT.md "The line-JSON proposal"),
// spoken by an engine other than Bun (the Luau worker): one process per
// session, one JSON object a line on stdin (host to worker) and stdout (worker
// to host). Every worker frame carries `seq` (one counter per session, from 1,
// no gaps) and `cell` (`""` for a frame of the session, not of a cell). The
// worker answers `open` with `ready` before anything else: seq 1, the
// session's first frame, so a host can bound the start (READY_MS, as W1 does
// for Bun). The host gives the clock and the random seed in `open`, so
// nothing a cell observes comes from outside the frames. Field names the note
// leaves open are chosen here: `type` names a frame's kind, and the clock and
// seed travel as `open.clock` and `open.seed`. The one definition: the
// plugin's host side (worker/line-json-workers.ts) and the contract suite
// (contract/line-json.ts) both read it.
import { Option, Schema } from "effect"
import { OmissionReason } from "./frame.ts"

/** What a cell's `attach` answers on an engine of this protocol: the protocol has no attach. */
export const ATTACH_REFUSED = "attach: images are not available on this engine (luau); nothing was attached"

const luauString = Schema.encodeSync(Schema.fromJsonString(Schema.String))

/**
 * The words the host puts before each Luau cell: they define `attach` as a local that refuses with ATTACH_REFUSED,
 * on the cell's first line, so the cell's own line numbers stay as written. A JSON string is a Luau string literal.
 * The Luau worker takes no global from the host, and its error for a missing function names none, so the refusal
 * rides with the cell; the suite's fake (contract/line-json-fake.ts) accepts exactly these words.
 */
export const ATTACH_PRELUDE = `local function attach(...) error(${luauString(ATTACH_REFUSED)}, 2) end `

/** A Luau cell as the host sends it: ATTACH_PRELUDE, then the code as written. */
export const withAttachRefused = (code: string) => `${ATTACH_PRELUDE}${code}`

export const Limits = Schema.Struct({ computeMs: Schema.Number, outputChars: Schema.Number })

/** Host to worker. */
export const HostFrame = Schema.Union([
  Schema.Struct({ type: Schema.Literal("open"), session: Schema.String, limits: Limits, clock: Schema.Number, seed: Schema.Number }),
  Schema.Struct({
    type: Schema.Literal("eval"),
    cell: Schema.String,
    code: Schema.String,
    tools: Schema.Array(Schema.Struct({ id: Schema.String, description: Schema.String })),
    limits: Limits,
  }),
  Schema.Struct({ type: Schema.Literal("result"), call: Schema.String, ok: Schema.Literal(true), value: Schema.Json }),
  Schema.Struct({ type: Schema.Literal("result"), call: Schema.String, ok: Schema.Literal(false), error: Schema.String }),
  Schema.Struct({ type: Schema.Literal("cut"), cell: Schema.String, reason: Schema.String }),
  Schema.Struct({ type: Schema.Literal("close") }),
  // Additive, sent only to a worker whose `ready` says `snapshot: true`: the session's data globals out, and back into a fresh worker.
  Schema.Struct({ type: Schema.Literal("snapshot") }),
  Schema.Struct({ type: Schema.Literal("restore"), bindings: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.Json })) }),
])
export type HostFrame = typeof HostFrame.Type

const envelope = { seq: Schema.Number, cell: Schema.String }

/** Worker to host. */
export const WorkerFrame = Schema.Union([
  /** `snapshot: true` (additive): the worker answers `snapshot` with `stored` and `restore` with `restored`. */
  Schema.Struct({ type: Schema.Literal("ready"), ...envelope, session: Schema.String, snapshot: Schema.optionalKey(Schema.Literal(true)) }),
  Schema.Struct({ type: Schema.Literal("started"), ...envelope }),
  Schema.Struct({ type: Schema.Literal("output"), ...envelope, text: Schema.String }),
  Schema.Struct({ type: Schema.Literal("call"), ...envelope, call: Schema.String, name: Schema.String, args: Schema.Json, mode: Schema.Literals(["await", "start"]) }),
  Schema.Struct({ type: Schema.Literal("settled"), ...envelope, call: Schema.String }),
  Schema.Struct({ type: Schema.Literal("yielded"), ...envelope, open: Schema.Array(Schema.String) }),
  Schema.Struct({
    type: Schema.Literal("ended"),
    ...envelope,
    status: Schema.Literals(["ok", "error"]),
    value: Schema.Json,
    /**
     * Additive: every value the cell returned, in order, nil as null (`[]` when it returned none). A worker
     * without it sends `value` alone (its first value), and the host shows that. Read on `status: "ok"` only.
     */
    values: Schema.optionalKey(Schema.Array(Schema.Json)),
    bindings: Schema.Array(Schema.String),
    lost: Schema.Array(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("cut"), ...envelope, open: Schema.Array(Schema.String), maps: Schema.Array(Schema.Json) }),
  Schema.Struct({ type: Schema.Literal("error"), ...envelope, kind: Schema.String, message: Schema.String }),
  /** The answer to `snapshot`: each data global with its value in the worker's own JSON encoding, and each other global with why it is not kept. */
  Schema.Struct({
    type: Schema.Literal("stored"),
    ...envelope,
    bindings: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.Json })),
    omitted: Schema.Array(Schema.Struct({ name: Schema.String, reason: OmissionReason })),
  }),
  /** The answer to `restore`: the globals it defined again. */
  Schema.Struct({ type: Schema.Literal("restored"), ...envelope, names: Schema.Array(Schema.String) }),
])
export type WorkerFrame = typeof WorkerFrame.Type

export const encodeHost = Schema.encodeSync(Schema.fromJsonString(HostFrame))
export const decodeHost = Schema.decodeUnknownExit(Schema.fromJsonString(HostFrame))
export const encodeWorker = Schema.encodeSync(Schema.fromJsonString(WorkerFrame))
export const decodeWorker = Schema.decodeUnknownExit(Schema.fromJsonString(WorkerFrame))
const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Json))

/** A value as the display shows it: a string as itself, anything else as JSON. */
export const shown = (value: Schema.Json): string => {
  if (Schema.is(Schema.String)(value)) return value
  return jsonText(value)
}

/** Nil as the protocol writes it: JSON's null. */
export const NIL: Schema.Json = Schema.decodeSync(Schema.fromJsonString(Schema.Json))("null")
const isNil = Schema.is(Schema.Null)

/** A returned value as the display shows it: nil as `nil`, an empty string as `""`, so neither looks like nothing. */
const shownReturned = (value: Schema.Json): string => {
  if (isNil(value)) return "nil"
  if (value === "") return '""'
  return shown(value)
}

/**
 * What a cell's `ended` shows after its output: its values separated by a tab (as print), else its one value;
 * no value shows nothing. An error's message shows as it is.
 */
export const shownEnd = (frame: { readonly status: "ok" | "error"; readonly value: Schema.Json; readonly values?: ReadonlyArray<Schema.Json> }): string => {
  if (frame.status === "error") return shown(frame.value)
  return Option.match(Option.fromUndefinedOr(frame.values), {
    onSome: (values) => values.map(shownReturned).join("\t"),
    // A worker without `values` sends null for nil and for no value alike: it shows nothing.
    onNone: () => Option.match(Option.filter(Option.some(frame.value), (value) => !isNil(value)), { onNone: () => "", onSome: shownReturned }),
  })
}
