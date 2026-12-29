// A run's documents on the host's ledger (Ergo's `orchestrate` binary): a run's plan, a unit's spec, its rounds'
// requests and findings, each a document keyed by (repo, run, unit, name); a verify batch is a verification row with
// its heads and verdict, its brief the run's document named for it and its findings the one `batchFindingsName` names.
// The documents' names are run-docs.ts's. `layer` is the RunDocs over the binary (service.ts), through the LedgerCalls seam (ledger-calls.ts).
import { Array as Arr, Boolean as Bool, Effect, Layer, Option, Random, Schema } from "effect"
import { LedgerCalls } from "../ledger-calls.ts"
import { ACTOR, type LedgerRefused, numberAt, QueryAnswer, quoted, textAt } from "../ledger-store.ts"
import { type BatchSeen, type DocKey, LedgerPlace, LedgerUnavailable, RunDocs } from "../service.ts"
import { batchFindingsName, roundOf } from "../run-docs.ts"
import { acceptedVerdictAt, type DocSeen, newestVerified, ownVerdictsOf, unitDocsOf, verdictsInBatch } from "../tools.ts"

/** The commands and reads the adapter calls: a binary that lacks one of them leaves RunDocs unavailable, naming it. */
export const TOOLS = ["doc-put", "doc-get", "doc-list", "verify-record", "event-record", "query"] as const

/** The verdicts a verification row takes: anything not accepted is changes (a stuck batch's units keep theirs in its findings). */
const rowVerdict = (verdict: string): "accepted" | "changes" =>
  Option.match(Option.liftPredicate(verdict, (said): said is "accepted" => said === "accepted"), { onSome: (said) => said, onNone: (): "changes" => "changes" })

/** A fresh command id under `prefix`: each put, record and note is its own write. */
const commandOf = (prefix: string) => Effect.map(Effect.all([Random.nextInt, Random.nextInt]), (parts) => `${prefix}:${parts.map((part) => part.toString(36)).join("-")}`)

/** A ledger time (`2026-12-05T23:15:22Z`) as epoch ms; 0 when it does not read. */
const msOf = (time: string): number => Option.getOrElse(Option.liftPredicate(Date.parse(time), Number.isFinite), () => 0)

const decodeQuery = Schema.decodeUnknownEffect(QueryAnswer)
const DocGot = Schema.Struct({ body: Schema.String, revision: Schema.Struct({ at: Schema.String }) })
const decodeDoc = Schema.decodeUnknownEffect(DocGot)
const DocListed = Schema.Array(Schema.Struct({ key: Schema.Struct({ run: Schema.String, unit: Schema.String, name: Schema.String }), revisions: Schema.Array(Schema.Struct({ at: Schema.String })) }))
const decodeList = Schema.decodeUnknownEffect(DocListed)
const Strings = Schema.fromJsonString(Schema.Array(Schema.String))
const decodeStrings = Schema.decodeUnknownOption(Strings)

/** A verification row's heads (`unit=head`), each unit at its head. */
const headsOf = (heads: ReadonlyArray<string>) =>
  heads.flatMap((each) => {
    const at = each.indexOf("=")
    if (at <= 0) return []
    return [{ unit: each.slice(0, at), head: each.slice(at + 1) }]
  })

/** The columns `batchesSql` reads, in order. */
const BATCH_COLUMNS = "run, id, heads_json, round, verdict, findings_md, created_at, updated_at"

/** An SQL LIKE literal matching rows that contain `needle`, escaping SQLite LIKE wildcards with `\`. */
const likeContains = (needle: string): string => quoted(`%${needle.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`)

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
    const orNone = <A>(tool: string, args: Readonly<Record<string, Schema.Json>>, read: (answer: Schema.Json) => Effect.Effect<A, LedgerUnavailable>): Effect.Effect<Option.Option<A>, LedgerUnavailable> =>
      calls.needs(TOOLS).pipe(
        Effect.andThen(calls.call(tool, args)),
        Effect.flatMap((answer) => Effect.map(read(answer), Option.some)),
        Effect.catchTag("LedgerRefused", (refused: LedgerRefused) =>
          Bool.match(refused.refusal._tag === "NotFound", {
            onTrue: () => Effect.succeed(Option.none<A>()),
            onFalse: () => Effect.fail(new LedgerUnavailable({ reason: `the ledger refused ${tool}: ${refused.refusal._tag}` })),
          }),
        ),
      )
    const unread = (what: string) => () => new LedgerUnavailable({ reason: `the ledger's ${what} did not read` })
    const query = (sql: string) => call("query", { sql, limit: 500 }).pipe(Effect.flatMap((answer) => decodeQuery(answer).pipe(Effect.mapError(unread("query")))))
    const where = (key: DocKey) => ({ repo, run: key.run, name: key.name, ...Option.match(key.unit, { onNone: () => ({}), onSome: (unit) => ({ unit }) }) })
    const get = (key: DocKey) => orNone("doc-get", where(key), (answer) => decodeDoc(answer).pipe(Effect.mapError(unread("document"))))
    const put = (key: DocKey, body: string) => Effect.flatMap(commandOf("doc"), (commandID) => call("doc-put", { ...where(key), body, actor: ACTOR, commandID })).pipe(Effect.asVoid)

    interface BatchRow {
      readonly run: string
      readonly id: string
      readonly round: number
      readonly heads: ReadonlyArray<{ readonly unit: string; readonly head: string }>
      readonly verdict: Option.Option<string>
      readonly findingsName: Option.Option<string>
      readonly at: number
    }

    /** Verification rows matching `whereSql` without fetching document bodies. */
    const batchRows = (whereSql: string) =>
      Effect.map(query(`SELECT ${BATCH_COLUMNS} FROM verifications WHERE repo = ${quoted(repo)} AND ${whereSql} ORDER BY updated_at DESC`), (answer) =>
        answer.rows.map((row): BatchRow => {
          const verdict = textAt(row, 4)
          return {
            run: Option.getOrElse(textAt(row, 0), () => ""),
            id: Option.getOrElse(textAt(row, 1), () => ""),
            round: Option.getOrElse(numberAt(row, 3), () => 1),
            heads: headsOf(Option.getOrElse(Option.flatMap(textAt(row, 2), decodeStrings), () => [])),
            verdict,
            findingsName: textAt(row, 5),
            at: msOf(Option.getOrElse(Option.orElse(Option.filter(textAt(row, 7), () => Option.isSome(verdict)), () => textAt(row, 6)), () => "")),
          }
        }),
      )

    /** The verification rows that name `unit`, decided or not: the filter in SQL, never every batch of the repository. */
    const rowsNaming = (unit: string) =>
      Effect.map(batchRows(`(units_json LIKE ${likeContains(`"${unit}"`)} ESCAPE '\\' OR heads_json LIKE ${likeContains(`"${unit}=`)} ESCAPE '\\')`), (rows) => rows.filter((batch) => batch.heads.some((each) => each.unit === unit)))

    /** Hydrates a verification row with its brief and (when decided) findings documents in parallel. */
    const hydrateBatch = (row: BatchRow): Effect.Effect<BatchSeen, LedgerUnavailable> =>
      Effect.gen(function* () {
        const [brief, findings] = yield* Effect.all(
          [
            get({ run: row.run, unit: Option.none(), name: row.id }),
            Option.match(row.verdict, {
              onNone: () => Effect.succeedNone,
              onSome: () => Effect.map(get({ run: row.run, unit: Option.none(), name: Option.getOrElse(row.findingsName, () => batchFindingsName(row.id)) }), Option.map((doc) => doc.body)),
            }),
          ],
          { concurrency: 2 },
        )
        return {
          run: row.run,
          id: row.id,
          round: row.round,
          heads: row.heads,
          text: Option.getOrElse(Option.map(brief, (doc) => doc.body), () => ""),
          verdict: row.verdict,
          findings: Option.map(row.verdict, () => Option.getOrElse(findings, () => "")),
          at: row.at,
        } satisfies BatchSeen
      })

    /** A unit's documents of `kind`-rounds in `run` (every run when none), newest revision each, bodies read. */
    const unitDocs = (unit: string, run: Option.Option<string>, kinds: ReadonlyArray<"request" | "findings">) =>
      Effect.gen(function* () {
        const listed = yield* call("doc-list", { repo, unit, ...Option.match(run, { onNone: () => ({}), onSome: (each) => ({ run: each }) }) }).pipe(
          Effect.flatMap((answer) => decodeList(answer).pipe(Effect.mapError(unread("document list")))),
        )
        const ours = listed.filter((doc) => doc.key.unit === unit && kinds.some((kind) => Option.isSome(roundOf(doc.key.name, kind))))
        return ours
      })

    const unitOf = (run: string, unit: string) =>
      Effect.gen(function* () {
        const listed = yield* unitDocs(unit, Option.some(run), ["request", "findings"])
        // Only the newest round of each kind is read whole.
        const newest = (kind: "request" | "findings") =>
          Arr.reduce(listed, Option.none<(typeof listed)[number]>(), (found, doc) =>
            Option.match(roundOf(doc.key.name, kind), {
              onNone: () => found,
              onSome: (round) => Option.orElse(Option.filter(found, (best) => Option.getOrElse(roundOf(best.key.name, kind), () => 0) >= round), () => Option.some(doc)),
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
            commandID: yield* commandOf("verify-open"),
          }).pipe(Effect.catchTag("LedgerUnavailable", (down) => Bool.match(/InvalidTransition/.test(down.reason), { onTrue: () => Effect.void, onFalse: () => Effect.fail(down) })))
        }),
      batch: (id) => Effect.flatMap(batchRows(`id = ${quoted(id)}`), (rows) => Option.match(Arr.head(rows), { onNone: () => Effect.succeedNone, onSome: (row) => Effect.map(hydrateBatch(row), Option.some) })),
      decide: (decided) =>
        Effect.gen(function* () {
          const found = Option.filter(Arr.head(yield* batchRows(`id = ${quoted(decided.id)}`)), (batch) => batch.run === decided.run && Option.isNone(batch.verdict))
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
            commandID: yield* commandOf("verify-decide"),
          })
        }),
      verified: Effect.map(batchRows("verdict IS NOT NULL"), (all) => newestVerified(all.map((batch) => ({ run: batch.run, batch: batch.id, heads: batch.heads, at: batch.at })))),
      verdictAt: (unit, head) =>
        Effect.gen(function* () {
          // Push the unit filter into SQL and verify parsed heads before fetching any document bodies:
          // O(unit's own batches) rather than O(every historical verification in the repository).
          const candidateRows = (yield* rowsNaming(unit)).filter((batch) => Option.isSome(batch.verdict))
          if (candidateRows.length === 0) return Option.none()
          const [decided, listed] = yield* Effect.all([Effect.forEach(candidateRows, hydrateBatch, { concurrency: 8 }), unitDocs(unit, Option.none(), ["findings"])], { concurrency: 2 })
          const own = yield* Effect.forEach(
            listed,
            (doc) =>
              Effect.gen(function* () {
                const run = doc.key.run
                return Option.map(yield* get({ run, unit: Option.some(unit), name: doc.key.name }), (got) => ownVerdictsOf(run, unit, [{ name: doc.key.name, body: got.body, at: msOf(got.revision.at) }]))
              }),
            { concurrency: 8 },
          )
          return acceptedVerdictAt([...decided.flatMap(verdictsInBatch), ...Arr.getSomes(own).flat()], unit, head)
        }),
      batchesOf: (unit) => Effect.flatMap(rowsNaming(unit), (rows) => Effect.forEach(rows, hydrateBatch, { concurrency: 8 })),
      note: (run, line) => Effect.flatMap(commandOf("note"), (commandID) => call("event-record", { repo, run, kind: "note", summary: line, actor: ACTOR, commandID })).pipe(Effect.asVoid),
    })
  }),
)
