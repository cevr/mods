// What Leaf writes for a review (`leaf plan|review --result <path>`, Leaf
// 0.18): it renames a `.partial` into place, so a file at the path is whole.
// `{outcome:"sent", verdict, text}` is a verdict; `{outcome:"closed"}` is a close
// with none. Anything else (bytes past the ceiling, not JSON, another shape, a
// field it does not write, an unknown verdict) is no result at all: the review is unavailable, never
// closed and never approved. Leaf's `text` is its whole numbered review, kept
// verbatim; nothing here reads a verdict out of it.
import { Effect, Match, Schema } from "effect"
import { Outcome, Verdict } from "./review.ts"

/** The largest result file read: 256 KiB. */
export const RESULT_MAX_BYTES = 256 * 1024

const LeafResult = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("sent"), verdict: Verdict, text: Schema.String }),
  Schema.Struct({ outcome: Schema.Literal("closed") }),
])
const LeafResultJson = Schema.fromJsonString(LeafResult)
// Exact: a field Leaf 0.18 does not write (a version, an extra key) makes the file no result, never a verdict.
const decode = (text: string) => Schema.decodeUnknownEffect(LeafResultJson)(text, { onExcessProperty: "error" })

/** The outcome a result file's bytes give: a verdict, a close, or unavailable with why. */
export const outcomeOf = (bytes: Uint8Array): Effect.Effect<Outcome> =>
  Match.value(bytes.byteLength > RESULT_MAX_BYTES).pipe(
    Match.when(true, () => Effect.succeed(Outcome.cases.Unavailable.make({ reason: `Leaf's result is over ${RESULT_MAX_BYTES} bytes` }))),
    Match.orElse(() =>
      Effect.try({ try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes), catch: () => "not UTF-8" }).pipe(
        Effect.flatMap((text) => decode(text).pipe(Effect.mapError(() => "not a Leaf 0.18 result"))),
        Effect.map((result) =>
          Match.value(result).pipe(
            Match.when({ outcome: "sent" }, (sent) => Outcome.cases.Sent.make({ verdict: sent.verdict, text: sent.text })),
            Match.orElse(() => Outcome.cases.Closed.make({})),
          ),
        ),
        Effect.catch((reason) => Effect.succeed(Outcome.cases.Unavailable.make({ reason: `Leaf's result does not read: ${reason}` }))),
      ),
    ),
  )
