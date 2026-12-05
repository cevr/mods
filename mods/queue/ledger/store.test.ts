// @reads all
// @reads-reason runs the host's orchestrate binary (ORCHESTRATE_BIN, else ~/.local/bin/orchestrate) on a scratch store
// Run ledger-one, unit 4: each session's queue on the host's one ledger (Ergo's `orchestrate` binary), in place of a
// JSON file per session. The store under test is the real binary on a scratch store; nothing here opens the host's.
//
// The shape the laws hold `./store.ts` to:
// - `layer({ binary, store, directory })`: a QueueStore whose every call names `store` to the binary and is made as
//   the checkout at `directory` (the binary resolves the project from its origin).
// - A session's queue is the `queue` rows of that session: one row per item, key `<sessionID>:<item id>` (the
//   table's key is the host's, not the session's), priority its place in the queue, title its text, body its detail,
//   status its state, and every other field of the item, with when it was last touched, in the row's document.
// - `write` is one `queue-replace`: the revision, the rows and the closing of the rows left out move together.
//   `read` is one `queue-get`. `remove` is a replace with nothing at revision 0.
//   An item's touch time rides in its row's document; a queue none of whose items has one reads with no `touched`.
// - A row whose document is no item makes the session's queue unreadable, and says which row; the next write
//   replaces it.
// Red until the binary has queue-replace and queue-get (tests/ledger-delta.test.ts, Q) and `./store.ts` exists.
import { describe, expect, test } from "bun:test"
import { spawnSync } from "bun"
import { Effect, Option, type Scope } from "effect"
import { checkoutAt, LEDGER_BINARY, ledgerProject, projectRemote } from "../../../tests/ledger.ts"
import { parentEnv } from "../../../tests/scratch.ts"
import { storeLaws } from "../laws.ts"
import { EMPTY, type Snapshot } from "../queue.ts"
import { QueueStore } from "../service.ts"
import * as LedgerQueue from "./store.ts"

const PROJECT = "queue-law"

/** The binary on the scratch store in `dir`, under a scratch HOME: what it printed, parsed. */
const ledger = (dir: string, ...args: ReadonlyArray<string>): unknown => {
  const ran = spawnSync([LEDGER_BINARY, "--store", `${dir}/ledger.db`, ...args], { cwd: dir, env: { ...parentEnv, HOME: dir }, stdout: "pipe", stderr: "pipe" })
  if (ran.exitCode !== 0) throw new Error(ran.stderr.toString())
  return JSON.parse(ran.stdout.toString() || "null")
}

/** A scratch store with one project on it and a checkout of that project, removed after the test. */
const host = Effect.acquireRelease(
  Effect.sync(() => {
    const dir = spawnSync(["mktemp", "-d", "-t", "queue-ledger-XXXXXX"]).stdout.toString().trim()
    const failed = ledgerProject(`${dir}/ledger.db`, PROJECT)
    if (Option.isSome(failed)) throw new Error(failed.value)
    return { dir, store: `${dir}/ledger.db`, directory: checkoutAt(`${dir}/checkout`, projectRemote(PROJECT)) }
  }),
  ({ dir }) => Effect.sync(() => void spawnSync(["rm", "-rf", dir])),
)

const layerOf = (at: { readonly store: string; readonly directory: string }) => LedgerQueue.layer({ binary: LEDGER_BINARY, store: at.store, directory: at.directory })

storeLaws(
  "ledger QueueStore",
  Effect.map(host, (at) => ({
    layer: layerOf(at),
    // A row of the session whose document is no item: an owner the queue does not know.
    spoil: (sessionID) =>
      Effect.sync(
        () =>
          void ledger(at.dir, "queue-upsert", "--command-id", `spoil:${sessionID}`, "--actor", "law", "--repo", PROJECT, "--key", `${sessionID}:spoiled`, "--priority", "0", "--title", "spoiled", "--body", "", "--status", "running", "--session", sessionID, "--meta", JSON.stringify({ owner: "nobody" })),
      ),
  })),
)

const scenario = <A, E>(body: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(body))
const queue = (revision: number, ...ids: ReadonlyArray<string>): Snapshot => ({ revision, items: ids.map((id) => ({ id, text: `item ${id}`, state: "next" as const, owner: "mine" as const })), touched: Object.fromEntries(ids.map((id) => [id, 1_800_000_000_000])) })

describe("ledger QueueStore", () => {
  test("two sessions that name one item id keep their own, and each is a row of its session on the ledger", () =>
    scenario(
      Effect.gen(function* () {
        const at = yield* host
        const run = <A, E>(body: (store: QueueStore["Service"]) => Effect.Effect<A, E>) => QueueStore.use(body).pipe(Effect.provide(layerOf(at)))
        yield* run((store) => store.write("ses_a", queue(1, "pool")))
        yield* run((store) => store.write("ses_b", queue(3, "pool", "token")))
        expect(yield* run((store) => store.read("ses_a"))).toEqual(queue(1, "pool"))
        expect(yield* run((store) => store.read("ses_b"))).toEqual(queue(3, "pool", "token"))
        const rows = ledger(at.dir, "--all-projects", "queue-list", "--session", "ses_b") as ReadonlyArray<{ key: string; title: string; status: string; repo: string }>
        expect(rows.map((row) => [row.key, row.title, row.status, row.repo])).toEqual([["ses_b:pool", "item pool", "next", PROJECT], ["ses_b:token", "item token", "next", PROJECT]])
      }),
    ))

  test("the items come back in the order written, whatever their ids", () =>
    scenario(
      Effect.gen(function* () {
        const at = yield* host
        const run = <A, E>(body: (store: QueueStore["Service"]) => Effect.Effect<A, E>) => QueueStore.use(body).pipe(Effect.provide(layerOf(at)))
        yield* run((store) => store.write("ses_a", queue(1, "zeta", "alpha", "mid")))
        expect((yield* run((store) => store.read("ses_a"))).items.map((item) => item.id)).toEqual(["zeta", "alpha", "mid"])
      }),
    ))

  test("a queue emptied keeps its revision, so the next change is never taken for an old one", () =>
    scenario(
      Effect.gen(function* () {
        const at = yield* host
        const run = <A, E>(body: (store: QueueStore["Service"]) => Effect.Effect<A, E>) => QueueStore.use(body).pipe(Effect.provide(layerOf(at)))
        yield* run((store) => store.write("ses_a", queue(4, "pool")))
        yield* run((store) => store.write("ses_a", { revision: 5, items: [] }))
        expect(yield* run((store) => store.read("ses_a"))).toEqual({ revision: 5, items: [] })
      }),
    ))

  test("an item that leaves the queue is closed on the ledger with a reason, and nothing written is left over", () =>
    scenario(
      Effect.gen(function* () {
        const at = yield* host
        const run = <A, E>(body: (store: QueueStore["Service"]) => Effect.Effect<A, E>) => QueueStore.use(body).pipe(Effect.provide(layerOf(at)))
        yield* run((store) => store.write("ses_a", queue(1, "pool", "token")))
        yield* run((store) => store.write("ses_a", queue(2, "token")))
        const closes = ledger(at.dir, "--all-projects", "query", "--sql", "SELECT key, reason FROM closes WHERE kind = 'queue'", "--json") as { rows: ReadonlyArray<ReadonlyArray<{ value: string }>> }
        expect(closes.rows.map((row) => row[0]?.value)).toEqual(["ses_a:pool"])
        expect(closes.rows[0]?.[1]?.value).not.toBe("")
        expect(ledger(at.dir, "leftover", "--repo", PROJECT)).toEqual([])
        yield* run((store) => store.remove("ses_a"))
        expect(yield* run((store) => store.read("ses_a"))).toEqual(EMPTY)
        expect(ledger(at.dir, "--all-projects", "queue-list", "--session", "ses_a")).toEqual([])
      }),
    ))

  test("a ledger that does not answer fails the read as unreadable and the write as unwritable, each saying why", () =>
    scenario(
      Effect.gen(function* () {
        const at = yield* host
        const gone = LedgerQueue.layer({ binary: "/nonexistent/loop-probe-x/orchestrate", store: at.store, directory: at.directory })
        const read = yield* QueueStore.use((store) => store.read("ses_a")).pipe(Effect.provide(gone), Effect.flip)
        const write = yield* QueueStore.use((store) => store.write("ses_a", queue(1, "pool"))).pipe(Effect.provide(gone), Effect.flip)
        expect([read._tag, write._tag]).toEqual(["QueueUnreadable", "QueueUnwritable"])
        expect(read.message).not.toBe("")
      }),
    ))
})
