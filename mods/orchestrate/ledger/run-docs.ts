// A run's documents on the host's ledger (Ergo's `orchestrate` binary): a run's plan, a unit's spec, its rounds'
// requests and findings, each a document keyed by (repo, run, unit, name); a verify batch is a verification row with
// its heads and verdict, its brief the run's document named for it and its findings the one `batchFindingsName` names.
// The names are written once, here: the import of the old run folders (import-runs.ts) and the skill take them from
// this file. `layer` is the RunDocs over the binary (service.ts), through the LedgerCalls seam (ledger-calls.ts).
import { Array as Arr, Effect, Layer, Option, Schema } from "effect"
import { LedgerCalls } from "../ledger-calls.ts"
import { ACTOR, type LedgerRefused, QueryAnswer, quoted, textAt } from "../ledger-store.ts"
import { type BatchSeen, type DocKey, LedgerPlace, LedgerUnavailable, RunDocs } from "../service.ts"
import { acceptedVerdictAt, type DocSeen, newestVerified, ownVerdictsOf, unitDocsOf, verdictsInBatch } from "../tools.ts"

/** A run's plan: a run document (no unit). */
export const PLAN = "plan"

/** A unit's spec: a unit document. */
export const SPEC = "spec"

/** A unit's request of round `round`: the implementor's hand-back document. */
export const requestName = (round: number): string => `request-${round}`

/** A unit's findings of round `round`: the verifier's document on that unit. */
export const findingsName = (round: number): string => `findings-${round}`

/** A verify batch's findings: a run document named for the batch (its verification row's id). */
export const batchFindingsName = (batch: string): string => `findings-${batch}`

/** The skill version a run last saw: a run document whose body is the version. */
export const SKILL_SEEN = "skill-seen"

/** The round a document name of `kind` (`request-<N>`, `findings-<N>`) is of; none for any other name. */
export const roundOf = (name: string, kind: "request" | "findings"): number | undefined => {
  const found = new RegExp(`^${kind}-(\\d+)$`).exec(name)?.[1]
  return found === undefined ? undefined : Number(found)
}

/** The commands and reads the adapter calls: a binary that lacks one of them leaves RunDocs unavailable, naming it. */
export const TOOLS = ["doc-put", "doc-get", "doc-list", "verify-record", "event-record", "query"] as const

/** The verdicts a verification row takes: anything not accepted is changes (a stuck batch's units keep theirs in its findings). */
const rowVerdict = (verdict: string): "accepted" | "changes" => (verdict === "accepted" ? "accepted" : "changes")

/** A ledger time (`2026-12-05T23:15:22Z`) as epoch ms; 0 when it does not read. */
const msOf = (time: string): number => Option.getOrElse(Option.liftPredicate(Date.parse(time), Number.isFinite), () => 0)

const decodeQuery = Schema.decodeUnknownEffect(QueryAnswer)
const DocGot = Schema.Struct({ body: Schema.String, revision: Schema.Struct({ at: Schema.String }) })
const decodeDoc = Schema.decodeUnknownEffect(DocGot)
const DocListed = Schema.Array(Schema.Struct({ key: Schema.Struct({ unit: Schema.String, name: Schema.String }), revisions: Schema.Array(Schema.Struct({ at: Schema.String })) }))
const decodeList = Schema.decodeUnknownEffect(DocListed)
const Strings = Schema.fromJsonString(Schema.Array(Schema.String))
const decodeStrings = Schema.decodeUnknownOption(Strings)

/** A verification row's heads (`unit=head`), each unit at its head. */
const headsOf = (heads: ReadonlyArray<string>) =>
  heads.flatMap((each) => {
    const at = each.indexOf("=")
    return at > 0 ? [{ unit: each.slice(0, at), head: each.slice(at + 1) }] : []
  })

/** The columns `batchesSql` reads, in order. */
const BATCH_COLUMNS = "run, id, heads_json, round, verdict, findings_md, created_at, updated_at"

/** The RunDocs over the host's ledger, for the repository `LedgerPlace` names. */
export const layer = Layer.effect(
  RunDocs,
  Effect.gen(function* () {
    const calls = yield* LedgerCalls
    const { repo } = yield* LedgerPlace
    /** One call: a refusal is a fault of this adapter's, so the ledger is not to be read as answering it. */
    const call = (tool: string, args: Readonly<Record<string, Schema.Json>>) =>
      calls.needs(TOOLS).pipe(
        Effect.andThen(calls.call(tool, args)),
        Effect.catchTag("LedgerRefused", (refused: LedgerRefused) => Effect.fail(new LedgerUnavailable({ reason: `the ledger refused ${tool}: ${refused.refusal._tag}` }))),
      )
    /** A refusal that says no such row: none. */
    const orNone = <A>(tool: string, args: Readonly<Record<string, Schema.Json>>, read: (answer: Schema.Json) => Effect.Effect<A, LedgerUnavailable>) =>
      calls.needs(TOOLS).pipe(
        Effect.andThen(calls.call(tool, args)),
        Effect.flatMap((answer) => Effect.map(read(answer), Option.some)),
        Effect.catchTag("LedgerRefused", (refused: LedgerRefused) =>
          refused.refusal._tag === "NotFound" ? Effect.succeedNone : Effect.fail(new LedgerUnavailable({ reason: `the ledger refused ${tool}: ${refused.refusal._tag}` })),
        ),
      )
    const unread = (what: string) => () => new LedgerUnavailable({ reason: `the ledger's ${what} did not read` })
    const query = (sql: string) => call("query", { sql, limit: 500 }).pipe(Effect.flatMap((answer) => decodeQuery(answer).pipe(Effect.mapError(unread("query")))))
    const where = (key: DocKey) => ({ repo, run: key.run, name: key.name, ...Option.match(key.unit, { onNone: () => ({}), onSome: (unit) => ({ unit }) }) })
    const get = (key: DocKey) => orNone("doc-get", where(key), (answer) => decodeDoc(answer).pipe(Effect.mapError(unread("document"))))
    const put = (key: DocKey, body: string) => call("doc-put", { ...where(key), body, actor: ACTOR, commandID: `doc:${crypto.randomUUID()}` }).pipe(Effect.asVoid)

    /** The batches of the repository: `id`'s alone when given, else every one with a verdict. */
    const batches = (id: Option.Option<string>) =>
      Effect.gen(function* () {
        const filter = Option.match(id, { onNone: () => "verdict IS NOT NULL", onSome: (one) => `id = ${quoted(one)}` })
        const answer = yield* query(`SELECT ${BATCH_COLUMNS} FROM verifications WHERE repo = ${quoted(repo)} AND ${filter} ORDER BY updated_at DESC`)
        return yield* Effect.forEach(answer.rows, (row) =>
          Effect.gen(function* () {
            const run = Option.getOrElse(textAt(row, 0), () => "")
            const batch = Option.getOrElse(textAt(row, 1), () => "")
            const verdict = textAt(row, 4)
            const brief = yield* get({ run, unit: Option.none(), name: batch })
            const findings = Option.isSome(verdict) ? Option.map(yield* get({ run, unit: Option.none(), name: Option.getOrElse(textAt(row, 5), () => batchFindingsName(batch)) }), (doc) => doc.body) : Option.none<string>()
            return {
              run,
              id: batch,
              round: Number(Option.getOrElse(Option.map(Option.flatMap(Arr.get(row, 3), (cell) => (cell._tag === "CellInt" ? Option.some(cell.value) : Option.none())), Number), () => 1)),
              heads: headsOf(Option.getOrElse(Option.flatMap(textAt(row, 2), decodeStrings), () => [])),
              text: Option.getOrElse(Option.map(brief, (doc) => doc.body), () => ""),
              verdict,
              findings: Option.isSome(verdict) ? Option.some(Option.getOrElse(findings, () => "")) : Option.none(),
              at: msOf(Option.getOrElse(Option.orElse(Option.filter(textAt(row, 7), () => Option.isSome(verdict)), () => textAt(row, 6)), () => "")),
            } satisfies BatchSeen
          }),
        )
      })

    /** A unit's documents of `kind`-rounds in `run` (every run when none), newest revision each, bodies read. */
    const unitDocs = (unit: string, run: Option.Option<string>, kinds: ReadonlyArray<"request" | "findings">) =>
      Effect.gen(function* () {
        const listed = yield* call("doc-list", { repo, unit, ...Option.match(run, { onNone: () => ({}), onSome: (each) => ({ run: each }) }) }).pipe(
          Effect.flatMap((answer) => decodeList(answer).pipe(Effect.mapError(unread("document list")))),
        )
        const ours = listed.filter((doc) => doc.key.unit === unit && kinds.some((kind) => roundOf(doc.key.name, kind) !== undefined))
        return ours
      })

    const unitOf = (run: string, unit: string) =>
      Effect.gen(function* () {
        const listed = yield* unitDocs(unit, Option.some(run), ["request", "findings"])
        // Only the newest round of each kind is read whole.
        const newest = (kind: "request" | "findings") =>
          Arr.reduce(listed, Option.none<(typeof listed)[number]>(), (found, doc) =>
            Option.match(Option.fromUndefinedOr(roundOf(doc.key.name, kind)), {
              onNone: () => found,
              onSome: (round) => Option.orElse(Option.filter(found, (best) => (roundOf(best.key.name, kind) ?? 0) >= round), () => Option.some(doc)),
            }),
          )
        const docs = yield* Effect.forEach(Arr.getSomes([newest("request"), newest("findings")]), (doc) =>
          Effect.map(get({ run, unit: Option.some(unit), name: doc.key.name }), Option.map((got): DocSeen => ({ name: doc.key.name, body: got.body, at: msOf(got.revision.at) }))),
        )
        return unitDocsOf(run, unit, Arr.getSomes(docs))
      })

    return RunDocs.of({
      put,
      get: (key) => Effect.map(get(key), Option.map((doc) => doc.body)),
      unit: unitOf,
      open: (batch) =>
        Effect.gen(function* () {
          yield* put({ run: batch.run, unit: Option.none(), name: batch.id }, batch.text)
          yield* call("verify-record", {
            repo,
            run: batch.run,
            id: batch.id,
            round: batch.round,
            heads: batch.heads.map((each) => `${each.unit}=${each.head}`),
            units: batch.heads.map((each) => each.unit),
            actor: ACTOR,
            commandID: `verify-open:${crypto.randomUUID()}`,
          }).pipe(Effect.catchTag("LedgerUnavailable", (down) => (/InvalidTransition/.test(down.reason) ? Effect.void : Effect.fail(down))))
        }),
      batch: (id) => Effect.map(batches(Option.some(id)), Arr.head),
      decide: (decided) =>
        Effect.gen(function* () {
          const found = Option.filter(Arr.head(yield* batches(Option.some(decided.id))), (batch) => batch.run === decided.run && Option.isNone(batch.verdict))
          if (Option.isNone(found)) return
          const findings = batchFindingsName(decided.id)
          yield* put({ run: decided.run, unit: Option.none(), name: findings }, decided.findings)
          yield* call("verify-record", {
            repo,
            run: decided.run,
            id: decided.id,
            round: found.value.round,
            heads: found.value.heads.map((each) => `${each.unit}=${each.head}`),
            units: found.value.heads.map((each) => each.unit),
            verdict: rowVerdict(decided.verdict),
            findings,
            actor: ACTOR,
            commandID: `verify-decide:${crypto.randomUUID()}`,
          })
        }),
      verified: Effect.map(batches(Option.none()), (all) => newestVerified(all.map((batch) => ({ run: batch.run, batch: batch.id, heads: batch.heads, at: batch.at })))),
      verdictAt: (unit, head) =>
        Effect.gen(function* () {
          const decided = (yield* batches(Option.none())).filter((batch) => batch.heads.some((each) => each.unit === unit))
          const listed = yield* unitDocs(unit, Option.none(), ["findings"])
          const own = yield* Effect.forEach(listed, (doc) =>
            Effect.gen(function* () {
              const run = (doc.key as { readonly run?: string }).run ?? ""
              return Option.map(yield* get({ run, unit: Option.some(unit), name: doc.key.name }), (got) => ownVerdictsOf(run, unit, [{ name: doc.key.name, body: got.body, at: msOf(got.revision.at) }]))
            }),
          )
          return acceptedVerdictAt([...decided.flatMap(verdictsInBatch), ...Arr.getSomes(own).flat()], unit, head)
        }),
      note: (run, line) => call("event-record", { repo, run, kind: "note", summary: line, actor: ACTOR, commandID: `note:${crypto.randomUUID()}` }).pipe(Effect.asVoid),
    })
  }),
)
