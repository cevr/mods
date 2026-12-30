// The `hand_back` call and the record it leaves: a unit's round, its head and its law, each a field. The record is a
// document of the unit on the host's ledger, `hand-back-<round>`; the merge queue reads the law there and nowhere else.
//
// A hand-back line that ends an implementor's turn with no call before it leaves a record with no law, and a land
// refuses it by the field's name. A unit with no record at all was handed back before the call existed: its run has no
// line of its own for it, and says so.
import { Data, Effect, Option, Schema } from "effect"
import { toolInput } from "@dotfiles/decider/tool-input"
import { handBackName } from "./run-docs.ts"
import { type DocKey, LedgerUnavailable } from "./service.ts"
import { headMatches } from "./tools.ts"

/** The tool's name. */
export const HAND_BACK = "hand_back"

const Round = Schema.Int.check(Schema.isGreaterThan(0, { message: "round is the round handed back, 1 or more" }))
const Head = Schema.String.check(Schema.makeFilter((text: string) => headMatches(text, text), { message: "head is the commit handed back, in 7 to 40 hex digits" }))
/** One command: the run makes it one line, named by it. */
const Law = Schema.String.check(Schema.makeFilter((text: string) => text.trim() !== "" && !text.includes("\n"), { message: "law is one command on one line, the one that proves the unit" }))

export const HandBackInput = toolInput(
  Schema.Struct({
    unit: Schema.String.annotate({ description: "The unit, as your `step` names it." }),
    round: Round.annotate({ description: "The round you hand back." }),
    head: Head.annotate({ description: "The commit you hand back: your lane's `git rev-parse HEAD`." }),
    law: Law.annotate({ description: "The one command that proves the unit: red before it, green at `head`. It runs in the workspace's root as a line of the batch's run." }),
  }),
)
export type HandBackInput = typeof HandBackInput.Type

export const HAND_BACK_DESCRIPTION =
  "Hand back a unit that is ready to land: its round, its head and its law. An implementor calls it once its law is green, before its closing line; a land refuses a unit whose hand-back has no `law`. A unit that is blocked is handed back by the closing line alone."

/** What a round's hand-back said: no `law` when its line came with no call. */
export const HandBackRecord = Schema.Struct({ round: Schema.Int, head: Schema.optionalKey(Schema.String), law: Schema.optionalKey(Schema.String) })
export type HandBackRecord = typeof HandBackRecord.Type

const Json = Schema.fromJsonString(HandBackRecord)
export const encodeHandBack = Schema.encodeSync(Json)
const decode = Schema.decodeUnknownEffect(Json)

export const handBackKey = (run: string, unit: string, round: number): DocKey => ({ run, unit: Option.some(unit), name: handBackName(round) })

/** A record's body read; one that does not read is an unread ledger, never a hand-back from before the call. */
export const handBackIn = (key: DocKey, body: Option.Option<string>): Effect.Effect<Option.Option<HandBackRecord>, LedgerUnavailable> =>
  Effect.transposeOption(Option.map(body, decode)).pipe(Effect.mapError((error) => new LedgerUnavailable({ reason: `the document ${key.name} did not read: ${error.message}` })))

/** A hand-back nothing was recorded of, and why. */
export class HandBackRefused extends Data.TaggedError("HandBackRefused")<{ readonly message: string }> {}

export const handedBackAnswer = (input: HandBackInput): string => `${HAND_BACK}: ${input.unit} r${input.round} is handed back at ${input.head.slice(0, 7)}. Its law: ${input.law}. End with your closing line.`
