// @reads all
// @reads-reason runs the host's orchestrate binary (ORCHESTRATE_BIN, else ~/.local/bin/orchestrate) on a scratch store
// Run ledger-one, unit 4: the one-time move of the queue files (`<dir>/<sessionID>.json`) onto the host's ledger.
// The fixture is generated here through the file store itself; no host's files are read.
//
// The shape the laws hold `./import.ts` to: `importQueues({ dir, binary, store, directory })` answers what it did:
// `sessions` and `items` written, `kept` (the sessions the ledger already held: the ledger's queue wins, so a run
// after a roll-back and forward never overwrites a newer queue) and `unreadable` (files that do not decode, by
// session, left where they are). It only ever reads `dir`: the files stay, byte for byte, so the build before the
// move still reads its queues after a roll-back.
import { describe, expect, test } from "bun:test"
import { spawnSync } from "bun"
import { createHash } from "node:crypto"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { Effect, Option } from "effect"
import { checkoutAt, LEDGER_BINARY, ledgerProject, projectRemote } from "../../../tests/ledger.ts"
import { parentEnv, scratch } from "../../../tests/scratch.ts"
import * as FileStore from "../filestore/store.ts"
import type { Snapshot } from "../queue.ts"
import { QueueStore } from "../service.ts"
import { importQueues } from "./import.ts"
import * as LedgerQueue from "./store.ts"

const PROJECT = "queue-import-law"
const SESSIONS = 12
/** How many items session `n` holds: none to four. */
const size = (n: number) => n % 5

/** Session `n`'s generated queue, every optional field somewhere among its items; one with no item has no touch times. */
const generated = (n: number): Snapshot => ({
  revision: n + 1,
  items: Array.from({ length: size(n) }, (_, at) => ({
    id: `item-${at}`,
    text: `session ${n} item ${at}`,
    state: (["running", "waiting", "scheduled", "done"] as const)[at % 4] ?? "next",
    owner: at % 2 === 0 ? ("mine" as const) : ("other" as const),
    ...(at % 2 === 1 ? { who: "wC:p6", detail: "a detail" } : {}),
    ...(at === 2 ? { at: "2026-12-06T09:00:00.000Z" } : {}),
    ...(at === 3 ? { doneAt: 1_800_000_000_000 } : {}),
  })),
  ...(size(n) > 0 ? { touched: Object.fromEntries(Array.from({ length: size(n) }, (_, at) => [`item-${at}`, 1_800_000_000_000 + at])) } : {}),
})

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

/** A scratch host: the old queue files for SESSIONS sessions, and an empty ledger with a checkout of its project. */
const fixture = async () => {
  const dir = scratch("queue-import-")
  const files = `${dir.path}/opencode-queue`
  const store = `${dir.path}/ledger.db`
  const failed = ledgerProject(store, PROJECT)
  if (Option.isSome(failed)) throw new Error(failed.value)
  const directory = checkoutAt(`${dir.path}/checkout`, projectRemote(PROJECT))
  for (let n = 0; n < SESSIONS; n++) await run(QueueStore.use((each) => each.write(`ses_${n}`, generated(n))).pipe(Effect.provide(FileStore.layer(files))))
  const digest = () => readdirSync(files).sort().map((name) => `${name} ${createHash("sha256").update(readFileSync(`${files}/${name}`)).digest("hex")}`)
  const events = (): number => {
    const ran = spawnSync([LEDGER_BINARY, "--store", store, "--all-projects", "query", "--sql", "SELECT count(*) FROM events", "--json"], { cwd: dir.path, env: { ...parentEnv, HOME: dir.path }, stdout: "pipe" })
    return JSON.parse(ran.stdout.toString()).rows[0][0].value
  }
  const moved = (binary: string = LEDGER_BINARY) => importQueues({ dir: files, binary, store, directory })
  const fromLedger = (session: string) => run(QueueStore.use((each) => each.read(session)).pipe(Effect.provide(LedgerQueue.layer({ binary: LEDGER_BINARY, store, directory }))))
  const fromFiles = (session: string) => run(QueueStore.use((each) => each.read(session)).pipe(Effect.provide(FileStore.layer(files))))
  const intoLedger = (session: string, snapshot: Snapshot) => run(QueueStore.use((each) => each.write(session, snapshot)).pipe(Effect.provide(LedgerQueue.layer({ binary: LEDGER_BINARY, store, directory }))))
  return { files, digest, events, moved, fromLedger, fromFiles, intoLedger, [Symbol.dispose]: () => dir[Symbol.dispose]() }
}

const ITEMS = Array.from({ length: SESSIONS }, (_, n) => size(n)).reduce((sum, each) => sum + each, 0)

describe("the queue files' move onto the ledger", () => {
  test("counts in are counts out: every session's queue reads from the ledger as it read from its file", async () => {
    using host = await fixture()
    expect(await run(host.moved())).toEqual({ sessions: SESSIONS, items: ITEMS, kept: 0, unreadable: [] })
    for (let n = 0; n < SESSIONS; n++) expect(await host.fromLedger(`ses_${n}`)).toEqual(generated(n))
  })

  test("a second run changes nothing: no command reaches the ledger, and it says every session was kept", async () => {
    using host = await fixture()
    await run(host.moved())
    const before = host.events()
    expect(await run(host.moved())).toEqual({ sessions: 0, items: 0, kept: SESSIONS, unreadable: [] })
    expect(host.events()).toBe(before)
  })

  test("the ledger's queue wins: a session changed there after the move is not overwritten by its file", async () => {
    using host = await fixture()
    await run(host.moved())
    await host.intoLedger("ses_1", { revision: 9, items: [] })
    await run(host.moved())
    expect(await host.fromLedger("ses_1")).toEqual({ revision: 9, items: [] })
  })

  test("the files are only read: after a move, and after one that failed, they are byte for byte what they were", async () => {
    using host = await fixture()
    const before = host.digest()
    const failed = await run(host.moved("/nonexistent/loop-probe-x/orchestrate").pipe(Effect.flip))
    expect(failed.message).not.toBe("")
    expect(host.digest()).toEqual(before)
    for (let n = 0; n < SESSIONS; n++) expect(await host.fromFiles(`ses_${n}`)).toEqual(generated(n))
    await run(host.moved())
    expect(host.digest()).toEqual(before)
  })

  test("a file that does not decode is named and left; the others still move", async () => {
    using host = await fixture()
    writeFileSync(FileStore.fileOf(host.files, "ses_broken"), "{ not json")
    const told = await run(host.moved())
    expect([told.sessions, told.unreadable]).toEqual([SESSIONS, ["ses_broken"]])
    expect(readFileSync(FileStore.fileOf(host.files, "ses_broken"), "utf8")).toBe("{ not json")
  })
})
