// Executable laws for one state-carrying call record (S2).
//
// Declares the expected Effect Schema for a call record and imports the future
// product module `./record.ts` so this file is red by missing module today.
import { describe, expect } from "bun:test"
import { Array as Arr, Effect, Match, Option, type Random, Schema } from "effect"
import { it } from "effect-bun-test"
import { below, generator } from "../../sim/runtime.ts"
import * as Seed from "../../sim/seed.ts"
import * as RecordMod from "./record.ts"

/** Who made the call: the session id and, for a subagent, its parent session id. */
export const RecordWho = Schema.Struct({
  session: Schema.String,
  parent: Schema.optionalKey(Schema.String),
})

/** What was called: the tool name and action name. */
export const RecordWhat = Schema.Struct({
  tool: Schema.String,
  action: Schema.String,
})

/**
 * Expected shape of one state-carrying call record (S2):
 * who (session, optional parent), what (tool, action), full structured input
 * and result, ISO-8601 timestamp `when`, and a deterministic stable `id`.
 */
export const CallRecord = Schema.Struct({
  id: Schema.String,
  who: RecordWho,
  what: RecordWhat,
  input: Schema.Json,
  result: Schema.Json,
  when: Schema.String,
})
export type CallRecord = typeof CallRecord.Type

/** One observed tool call before a stable record id is derived. */
export interface CallObserved {
  readonly callId: string
  readonly who: typeof RecordWho.Type
  readonly what: typeof RecordWhat.Type
  readonly input: Schema.Json
  readonly result: Schema.Json
  readonly when: string
}

/** Expected module contract of `mods/log-view/record.ts` (type-only declaration). */
export interface RecordContract {
  readonly CallRecord: Schema.Codec<CallRecord, CallRecord>
  readonly make: (call: CallObserved) => CallRecord
  readonly encode: (record: CallRecord) => string
  readonly decode: (raw: string) => Option.Option<CallRecord>
}

const recordApi: RecordContract = RecordMod

const decodeExpected = Schema.decodeUnknownOption(CallRecord)
const encodeExpectedJson = Schema.encodeSync(Schema.fromJsonString(CallRecord))

const TOOLS: ReadonlyArray<string> = ["orchestrate", "queue", "ask_user_async", "commitments", "work", "subagent"]
const ACTIONS: ReadonlyArray<string> = ["lane", "start", "hand-back", "verify", "land", "set", "upsert", "remove", "ask", "answer", "dismiss", "add", "decide"]
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789-_/:., \n"

const pickOne = <A>(random: Random.Random, items: ReadonlyArray<A>, fallback: A): A =>
  Option.getOrElse(Arr.get(items, below(random, items.length)), () => fallback)

const genString = (random: Random.Random, length: number): string =>
  Arr.makeBy(length, () => ALPHABET.charAt(below(random, ALPHABET.length))).join("")

const genJson = (random: Random.Random, depth: number): Schema.Json => {
  if (depth <= 0) {
    return Match.value(below(random, 3)).pipe(
      Match.when(0, () => genString(random, 1 + below(random, 24))),
      Match.when(1, () => below(random, 10_000) - 5_000),
      Match.orElse(() => below(random, 2) === 0),
    )
  }
  return Match.value(below(random, 4)).pipe(
    Match.when(0, () => genString(random, 1 + below(random, 32))),
    Match.when(1, () => Arr.makeBy(below(random, 5), () => genJson(random, depth - 1))),
    Match.when(2, () => {
      const pairs = Arr.makeBy(1 + below(random, 4), (i) => [`k${i}_${below(random, 50)}`, genJson(random, depth - 1)] as const)
      return Object.fromEntries(pairs)
    }),
    Match.orElse(() => below(random, 1_000)),
  )
}

const genObserved = (random: Random.Random, index: number): CallObserved => {
  const who: typeof RecordWho.Type = Match.value(below(random, 2)).pipe(
    Match.when(1, () => ({ session: `ses_child_${index}`, parent: `ses_root_${below(random, 4)}` })),
    Match.orElse(() => ({ session: `ses_root_${index}` })),
  )
  return {
    callId: `call_${index}_${below(random, 100_000)}`,
    who,
    what: {
      tool: pickOne(random, TOOLS, "orchestrate"),
      action: pickOne(random, ACTIONS, "start"),
    },
    input: {
      units: Arr.makeBy(1 + below(random, 3), (u) => `unit-${u}`),
      nested: genJson(random, 2),
    },
    result: {
      ok: below(random, 2) === 0,
      payload: genJson(random, 2),
    },
    when: `2026-12-06T23:${String(index % 60).padStart(2, "0")}:00Z`,
  }
}

describe("CallRecord laws (S2)", () => {
  Seed.simulationTest(
    "generated records round-trip encode/decode without loss and conform to the CallRecord schema",
    Effect.sync(() => {
      const random = generator("log-view-record-roundtrip")
      const decodeProduct = Schema.decodeUnknownOption(Schema.fromJsonString(recordApi.CallRecord))
      for (let i = 0; i < 80; i += 1) {
        const observed = genObserved(random, i)
        const rec = recordApi.make(observed)
        expect(Option.isSome(decodeExpected(rec))).toBe(true)

        const encoded = recordApi.encode(rec)
        const decoded = recordApi.decode(encoded)
        expect(decoded).toEqual(Option.some(rec))

        // Product schema itself decodes what our declared schema encodes.
        expect(decodeProduct(encodeExpectedJson(rec))).toEqual(Option.some(rec))
      }
    }),
  )

  Seed.simulationTest(
    "a record is never truncated: generated 50,000-character inputs and results round-trip intact",
    Effect.sync(() => {
      const random = generator("log-view-record-50k")
      const bigInput = `HEAD_IN_${genString(random, 49_984)}_TAIL_IN`
      const bigResult = `HEAD_OUT_${genString(random, 49_981)}_TAIL_OUT`
      expect(bigInput.length).toBe(50_000)
      expect(bigResult.length).toBe(50_000)

      const observed: CallObserved = {
        callId: "call_big_50k",
        who: { session: "ses_child_big", parent: "ses_root_0" },
        what: { tool: "commitments", action: "add" },
        input: {
          text: bigInput,
          parts: [{ title: "full-payload", body: bigInput }],
        },
        result: {
          ok: true,
          summary: bigResult,
        },
        when: "2026-12-06T23:30:00Z",
      }

      const rec = recordApi.make(observed)
      const encoded = recordApi.encode(rec)
      expect(encoded.length).toBeGreaterThan(100_000)

      const decoded = recordApi.decode(encoded)
      expect(Option.isSome(decoded)).toBe(true)
      if (Option.isSome(decoded)) {
        const text = encodeExpectedJson(decoded.value)
        expect(decoded.value).toEqual(rec)
        expect(text).toBe(encodeExpectedJson(rec))
        expect(text).toContain("HEAD_IN_")
        expect(text).toContain("_TAIL_IN")
        expect(text).toContain("HEAD_OUT_")
        expect(text).toContain("_TAIL_OUT")
      }
    }),
  )

  it.effect("two records of one call are equal with an idempotent stable id, while distinct calls differ", () =>
    Effect.sync(() => {
      const observed: CallObserved = {
        callId: "call_same_1",
        who: { session: "ses_root_1" },
        what: { tool: "orchestrate", action: "verify" },
        input: { units: ["unit-alpha", "unit-beta"], round: 1 },
        result: { batch: "batch-1", ok: true },
        when: "2026-12-06T23:31:00Z",
      }

      const first = recordApi.make(observed)
      const second = recordApi.make({
        ...observed,
        who: { session: observed.who.session },
        what: { tool: observed.what.tool, action: observed.what.action },
      })

      expect(first.id.length).toBeGreaterThan(0)
      expect(first.id).toBe(second.id)
      expect(first).toEqual(second)
      expect(recordApi.encode(first)).toBe(recordApi.encode(second))

      const otherCall = recordApi.make({ ...observed, callId: "call_same_2" })
      const otherSession = recordApi.make({ ...observed, who: { session: "ses_root_2" } })
      expect(otherCall.id).not.toBe(first.id)
      expect(otherSession.id).not.toBe(first.id)
    }),
  )
})
