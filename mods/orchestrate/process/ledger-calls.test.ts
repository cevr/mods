// The seam every plugin's ledger adapter codes against (ledger-calls.ts `LedgerCalls`), on the real binary and a scratch
// store: a call answers the binary's JSON parsed, a refusal is typed by the binary's kind, a tool the binary lacks
// fails `needs` (and a call of it) naming it and puts nothing else down, and a generic write (`Ledger.call`) lands
// as the binary's own command, once. Without the binary these skip by name. No call here opens the host's ledger: every
// layer names a scratch store (and tests/ledger-store-flag.driver.ts holds the seam to `--store` with the rest).
import { describe, expect, test } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Context, Effect, FileSystem, Layer, Option, Schema } from "effect"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { checkoutAt, LEDGER_BINARY, ledgerKnowsProjects, ledgerProject, projectRemote } from "../../../tests/ledger.ts"
import { LedgerCalls } from "../ledger-calls.ts"
import * as Ledger from "../ledger-store.ts"
import { LedgerStore } from "../service.ts"
import * as ProcessLedgerStore from "./ledger-store.ts"

const real = ledgerKnowsProjects(LEDGER_BINARY)
const PROJECT = "calls-law"
const ABSENT = "no-such-tool"

/** Both faces of the one ledger on a scratch store, as a checkout in `PROJECT`: the plugin's store and the seam. */
const both = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ledger-calls-" })
  const store = `${dir}/ledger.db`
  const failed = ledgerProject(store, PROJECT)
  if (Option.isSome(failed)) return yield* Effect.die(failed.value)
  const directory = checkoutAt(`${dir}/checkout`, projectRemote(PROJECT))
  const built = yield* Layer.build(
    Layer.mergeAll(
      ProcessLedgerStore.fromOptions(Option.some(store), LEDGER_BINARY, directory, Option.none(), Option.some(60_000)),
      ProcessLedgerStore.callsLayer({ binary: LEDGER_BINARY, store: Option.some(store), directory, retryMs: Option.some(60_000) }),
    ).pipe(Layer.provide(BunServices.layer)),
  )
  return { ledger: Context.get(built, LedgerStore), calls: Context.get(built, LedgerCalls) }
})

const decodeAnswer = Schema.decodeUnknownSync(Ledger.QueryAnswer)

/** What the store answers `sql` with, through the seam: each row's text cells (none where a cell holds no text). */
const rowsOf = (calls: LedgerCalls["Service"], sql: string) =>
  Effect.map(calls.call("query", { sql }), (answer) => decodeAnswer(answer).rows.map((row) => row.map((_, at) => Option.getOrNull(Ledger.textAt(row, at)))))

if (!real) test.skip(`SKIPPED the LedgerCalls laws: no orchestrate binary that knows projects at ${LEDGER_BINARY}`, () => {})

describe.skipIf(!real)("LedgerCalls on the orchestrate binary", () => {
  platformTest(
    "a call answers the binary's JSON parsed; a refusal is typed by the binary's kind",
    Effect.gen(function* () {
      const { calls } = yield* both
      const project = yield* calls.call("project-resolve", {})
      const refused = yield* calls.call("unit-state", { repo: PROJECT, run: "r", id: "nobody" }).pipe(
        Effect.as("answered"),
        Effect.catchTag("LedgerRefused", (error) => Effect.succeed(`refused ${error.refusal._tag}`)),
        Effect.catchTag("LedgerUnavailable", (error) => Effect.succeed(`unavailable ${error.reason}`)),
      )
      expect({ project, refused }).toEqual({ project: PROJECT, refused: "refused NotFound" })
    }).pipe(Effect.scoped),
    hangGuard("local-pair"),
  )

  platformTest(
    "a tool the binary lacks fails needs and a call naming it, and nothing else goes down",
    Effect.gen(function* () {
      const { ledger, calls } = yield* both
      const needed = yield* calls.needs([...Ledger.NEEDED_TOOLS, "start-record"]).pipe(Effect.exit)
      const lacks = yield* calls.needs(["start-record", ABSENT]).pipe(Effect.flip)
      const called = yield* calls.call(ABSENT, {}).pipe(Effect.flip)
      yield* ledger.write([Ledger.sessionReport("ses_calls", 1, "call", { parent: "ses_root", agent: "worker", started: "2026-12-05T10:00:00.000Z" })])
      yield* ledger.settled
      const sessions = yield* ledger.sessions(Ledger.sessionsWhere({ parent: "ses_root" }))
      expect({
        needed: needed._tag,
        lacks: [lacks._tag, lacks.reason.includes(ABSENT), lacks.reason.includes("start-record")],
        called: [called._tag, called._tag === "LedgerUnavailable" && called.reason.includes(ABSENT)],
        down: yield* ledger.down,
        sessions: sessions.map((row) => row.id),
        after: yield* calls.call("project-resolve", {}),
      }).toEqual({ needed: "Success", lacks: ["LedgerUnavailable", true, false], called: ["LedgerUnavailable", true], down: Option.none(), sessions: ["ses_calls"], after: PROJECT })
    }).pipe(Effect.scoped),
    hangGuard("local-pair"),
  )

  platformTest(
    "a generic write lands as the binary's own command, once; one of a tool the binary lacks is dropped and the next lands",
    Effect.gen(function* () {
      const { ledger, calls } = yield* both
      const start = (call: string) => Ledger.call(`start:${call}`, "start-record", { callID: call, session: "ses_calls", agent: "worker", outcome: "started" })
      yield* ledger.write([start("call_1"), start("call_1"), Ledger.call("absent:1", ABSENT, {}), start("call_2")])
      yield* ledger.settled
      expect({
        starts: yield* rowsOf(calls, "SELECT call_id, session_id, agent, outcome, recorded_by FROM starts ORDER BY call_id"),
        commands: yield* rowsOf(calls, "SELECT command_id, actor FROM commands WHERE command_id LIKE 'start:%' ORDER BY command_id"),
        down: yield* ledger.down,
      }).toEqual({
        starts: [
          ["call_1", "ses_calls", "worker", "started", Ledger.ACTOR],
          ["call_2", "ses_calls", "worker", "started", Ledger.ACTOR],
        ],
        commands: [
          ["start:call_1", Ledger.ACTOR],
          ["start:call_2", Ledger.ACTOR],
        ],
        down: Option.none(),
      })
    }).pipe(Effect.scoped),
    hangGuard("local-pair"),
  )
})
