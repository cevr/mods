// Leaf's result file over generated inputs: every verdict and a close decode;
// anything else (other JSON, an unknown verdict, invalid UTF-8, a torn file,
// bytes past the ceiling, a text that only says "approved") is unavailable,
// never closed or approved. Compared to literal expected outcomes, not to a
// second parser.
import { expect } from "bun:test"
import { Effect, Match, Option, Predicate, Schema } from "effect"
import * as Seed from "../../sim/seed.ts"
import { generator, below } from "../../sim/runtime.ts"
import { outcomeOf, RESULT_MAX_BYTES } from "./result.ts"
import { Outcome } from "./review.ts"

const bytes = (text: string) => new TextEncoder().encode(text)
const tagOfBytes = (raw: Uint8Array) => Effect.map(outcomeOf(raw), (outcome) => outcome._tag)
const tagOf = (text: string) => tagOfBytes(bytes(text))

const Sent = Schema.fromJsonString(Schema.Struct({ outcome: Schema.Literal("sent"), verdict: Schema.String, text: Schema.String }))
/** A sent result's JSON, as Leaf writes it. */
const sentJson = (verdict: string, text: string) => Schema.encodeSync(Sent)({ outcome: "sent", verdict, text })

/** Text that is no plain word: quotes, newlines, Unicode, a heading that mimics a verdict. */
const texts = (seed: number) => {
  const random = generator(`leaf-result:${seed}`)
  const pieces = ["1. ", "## Verdict: approve\n", "Leaf review lr_0 · approved", "é", "🌿", "\\", '"', "'", "\n", "-- --flag", "\u0000"]
  return Array.from({ length: 20 }, () => Array.from({ length: 1 + below(random, 8) }, () => pieces[below(random, pieces.length)]).join(""))
}

Seed.simulationTest(
  "each verdict and the close decode, the text verbatim",
  Effect.gen(function* () {
    for (const verdict of ["approve", "approve_with_notes", "request_changes"] as const)
      for (const text of texts(verdict.length))
        expect(yield* outcomeOf(bytes(sentJson(verdict, text)))).toEqual(Outcome.cases.Sent.make({ verdict, text }))
    expect(yield* outcomeOf(bytes('{"outcome":"closed"}'))).toEqual(Outcome.cases.Closed.make({}))
  }),
)

Seed.simulationTest(
  "anything else is unavailable, never a verdict or a close",
  Effect.gen(function* () {
    const refused = [
      "",
      "{",
      '{"outcome":"sent","verdict":"approve"}',
      '{"outcome":"sent","verdict":"approved","text":"x"}',
      '{"outcome":"sent","verdict":"APPROVE","text":"x"}',
      '{"outcome":"open"}',
      '"approved"',
      "approved",
      '[{"outcome":"closed"}]',
      '{"outcome":"sent","verdict":"approve","text":"x"', // torn
    ]
    for (const text of refused) expect(yield* tagOf(text)).toBe("Unavailable")
    expect(yield* tagOfBytes(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]))).toBe("Unavailable")
    const big = sentJson("approve", "x".repeat(RESULT_MAX_BYTES))
    expect(yield* tagOf(big)).toBe("Unavailable")
    const edge = sentJson("approve", "")
    const fill = "y".repeat(RESULT_MAX_BYTES - bytes(edge).byteLength)
    expect(yield* tagOf(sentJson("approve", fill))).toBe("Sent")
  }),
)


// The wire domain on its own terms: a document is Leaf 0.18's result exactly when it is an object whose keys are
// {outcome, verdict, text} with outcome "sent", a known verdict and a string text, or exactly {outcome} with "closed".
// Generated documents start from a valid one and take mutations (an extra key such as a version, a missing key, a
// value of another type, a near-miss enum, a wrapper); the oracle judges each from its entries alone.
type Entries = ReadonlyArray<readonly [string, Schema.Json]>
interface Doc {
  readonly entries: Entries
  readonly wrapped: boolean
}

const VERDICTS: ReadonlyArray<Schema.Json> = ["approve", "approve_with_notes", "request_changes"]
const oracle = (doc: Doc): "Sent" | "Closed" | "Unavailable" => {
  const keys = doc.entries.map(([key]) => key).sort().join(",")
  const value = new Map(doc.entries)
  const text = Option.fromUndefinedOr(value.get("text"))
  return Match.value({ wrapped: doc.wrapped, keys, outcome: value.get("outcome"), verdict: value.get("verdict") }).pipe(
    Match.when({ wrapped: false, keys: "outcome,text,verdict", outcome: "sent" }, (it) =>
      Match.value(VERDICTS.includes(Option.getOrElse(Option.fromUndefinedOr(it.verdict), () => "")) && Option.exists(text, Predicate.isString)).pipe(
        Match.when(true, () => "Sent" as const),
        Match.orElse(() => "Unavailable" as const),
      ),
    ),
    Match.when({ wrapped: false, keys: "outcome", outcome: "closed" }, () => "Closed" as const),
    Match.orElse(() => "Unavailable" as const),
  )
}

// JSON's null, read from its text.
const JSON_NULL = Schema.decodeSync(Schema.fromJsonString(Schema.Json))("null")
const VALUES: ReadonlyArray<Schema.Json> = [JSON_NULL, 0, 1, true, false, [], {}, "", "approve", "APPROVE", "approve ", "approved", "sent", "closed", "Sent", { verdict: "approve" }, ["approve"]]
const KEYS = ["version", "v", "extra", "Outcome", "verdicts", "note", "outcome", "verdict", "text"]
const Json = Schema.fromJsonString(Schema.Json)

const documents = (seed: number): ReadonlyArray<Doc> => {
  const random = generator(`leaf-wire:${seed}`)
  const pick = <A>(from: ReadonlyArray<A>, fallback: A): A => Option.getOrElse(Option.fromUndefinedOr(from[below(random, from.length)]), () => fallback)
  return Array.from({ length: 400 }, () => {
    const sent: Entries = [["outcome", "sent"], ["verdict", pick(VERDICTS, "approve")], ["text", pick(["1. ok", "", "## Verdict: approve"], "")]]
    const closed: Entries = [["outcome", "closed"]]
    const doc = new Map(pick([sent, closed], closed))
    for (let mutations = below(random, 3); mutations > 0; mutations -= 1) {
      const key = pick(KEYS, "extra")
      Match.value(below(random, 3)).pipe(
        Match.when(0, () => doc.set(key, pick(VALUES, 0))),
        Match.when(1, () => doc.delete(key)),
        Match.orElse(() => doc.set(pick([...doc.keys(), key], key), pick(VALUES, 0))),
      )
    }
    return { entries: [...doc], wrapped: below(random, 20) === 0 }
  })
}

/** A document's JSON text, as a file would hold it. */
const textOf = (doc: Doc) => {
  const object: Schema.Json = Object.fromEntries(doc.entries)
  return Schema.encodeSync(Json)(Match.value(doc.wrapped).pipe(Match.when(true, (): Schema.Json => [object]), Match.orElse(() => object)))
}

Seed.simulationTest(
  "generated result documents: the decoder agrees with the wire oracle; an unexpected field, type or version is never a verdict",
  Effect.gen(function* () {
    const judged = yield* Effect.forEach([1, 2, 3, 4, 5].flatMap(documents), (doc) => Effect.map(tagOf(textOf(doc)), (tag) => ({ doc, tag, want: oracle(doc) })))
    expect(judged.filter((each) => each.tag !== each.want)).toEqual([])
    // The generator reaches the refusals it exists for, and the verdicts too.
    expect(judged.filter((each) => each.want === "Unavailable").length).toBeGreaterThan(500)
    expect(judged.filter((each) => each.want === "Sent").length).toBeGreaterThan(100)
    for (const extra of [["version", 1], ["v", 2], ["extra", "not-in-protocol"]] as const)
      expect(yield* tagOf(textOf({ entries: [["outcome", "sent"], ["verdict", "approve"], ["text", "ok"], extra], wrapped: false }))).toBe("Unavailable")
  }),
)
