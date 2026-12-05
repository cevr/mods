// @reads all
// @reads-reason runs the host's orchestrate binary (ORCHESTRATE_BIN, else ~/.local/bin/orchestrate) on a scratch store
// Run ledger-one, unit 2: what the orchestrate binary still owes the plugins, one law per item. Each law runs the
// binary the scenarios use on a scratch store under a scratch HOME (a call naming no store would open, and migrate,
// the host's own). They are red on the schema 11 binary; the Ergo root makes them green and changes nothing else:
//   ORCHESTRATE_BIN=<new binary> bun test tests/ledger-delta.test.ts
// Q: a session's queue replaced whole in one step (mods/queue QueueStore: "the old queue or the new one, never a mix").
// C: a commitment's document, owner and state moved after it was added (mods/orchestrate order, defer, release, reopen).
// W: a landing recorded without the caller choosing its number (two lands that pick one number lose a record today).
import { describe, expect, test } from "bun:test"
import { spawnSync } from "bun"
import { LEDGER_BINARY } from "./ledger.ts"
import { parentEnv, scratch } from "./scratch.ts"

interface Ran {
  readonly code: number
  readonly out: string
  readonly err: string
}

/** A scratch store with project `mods` on it, and the binary run on it under a scratch HOME. */
const host = () => {
  const dir = scratch("ledger-delta-")
  const run = (...args: ReadonlyArray<string>): Ran => {
    const ran = spawnSync([LEDGER_BINARY, "--store", `${dir.path}/ledger.db`, ...args], { cwd: dir.path, env: { ...parentEnv, HOME: dir.path }, stdout: "pipe", stderr: "pipe" })
    return { code: ran.exitCode, out: ran.stdout.toString(), err: ran.stderr.toString() }
  }
  expect(run("project-set", "--command-id", "project", "--actor", "law", "--key", "mods").code).toBe(0)
  return { run, [Symbol.dispose]: () => dir[Symbol.dispose]() }
}

const json = (ran: Ran): any => {
  expect(ran.err).toBe("")
  expect(ran.code).toBe(0)
  return JSON.parse(ran.out)
}

const item = (key: string, priority: number, status: string) => ({ key, priority, title: key, body: "", status, meta: JSON.stringify({ owner: "mine" }) })
const replace = (id: string, session: string, revision: number, items: ReadonlyArray<unknown>) =>
  ["queue-replace", "--command-id", id, "--actor", "law", "--repo", "mods", "--session", session, "--revision", String(revision), "--items-json", JSON.stringify(items), "--close", "superseded", "--reason", "left the queue"]

describe("Q: queue-replace and queue-get", () => {
  test("a session with no queue reads as revision 0 with no items", () => {
    using ledger = host()
    expect(json(ledger.run("queue-get", "--session", "ses_none"))).toEqual({ session: "ses_none", revision: 0, items: [] })
  })

  test("a replace sets the session's revision and items in one step, and closes the rows it leaves out with the kind and reason given", () => {
    using ledger = host()
    json(ledger.run(...replace("q1", "ses_a", 1, [item("ses_a:pool", 0, "running"), item("ses_a:token", 1, "scheduled")])))
    json(ledger.run(...replace("q2", "ses_a", 2, [item("ses_a:token", 0, "done")])))
    const got = json(ledger.run("queue-get", "--session", "ses_a"))
    expect(got.revision).toBe(2)
    expect(got.items.map((each: { key: string; status: string }) => [each.key, each.status])).toEqual([["ses_a:token", "done"]])
    const closes = json(ledger.run("--all-projects", "query", "--sql", "SELECT key, close_kind, reason FROM closes WHERE kind = 'queue'", "--json"))
    expect(closes.rows.map((row: ReadonlyArray<{ value: string }>) => row.map((cell) => cell.value))).toEqual([["ses_a:pool", "superseded", "left the queue"]])
  })

  test("an empty replace keeps the revision it names, and another session's queue is not touched", () => {
    using ledger = host()
    json(ledger.run(...replace("q1", "ses_a", 4, [item("ses_a:pool", 0, "running")])))
    json(ledger.run(...replace("q2", "ses_b", 1, [item("ses_b:pool", 0, "next")])))
    json(ledger.run(...replace("q3", "ses_a", 5, [])))
    expect(json(ledger.run("queue-get", "--session", "ses_a"))).toEqual({ session: "ses_a", revision: 5, items: [] })
    expect(json(ledger.run("queue-get", "--session", "ses_b")).items).toHaveLength(1)
  })

  test("a replace with one item it refuses writes nothing", () => {
    using ledger = host()
    json(ledger.run(...replace("q1", "ses_a", 1, [item("ses_a:pool", 0, "running")])))
    const refused = ledger.run(...replace("q2", "ses_a", 2, [item("ses_a:token", 0, "next"), { ...item("ses_a:bad", 1, "next"), meta: "{ not json" }]))
    expect(refused.code).toBe(1)
    const got = json(ledger.run("queue-get", "--session", "ses_a"))
    expect([got.revision, got.items.map((each: { key: string }) => each.key)]).toEqual([1, ["ses_a:pool"]])
  })

  test("every row a replace opens has an owner and a review time: nothing is left over", () => {
    using ledger = host()
    json(ledger.run(...replace("q1", "ses_a", 1, [item("ses_a:pool", 0, "running")])))
    expect(json(ledger.run("leftover", "--repo", "mods"))).toEqual([])
  })
})

const added = (ledger: ReturnType<typeof host>) =>
  json(ledger.run("commitment-add", "--command-id", "c1", "--actor", "root", "--repo", "mods", "--run", "r1", "--id", "FIX-01", "--kind", "follow-up", "--title", "Fix retry", "--meta", JSON.stringify({ rank: "B" })))

describe("C: a commitment moved after it was added", () => {
  test("commitment-set replaces the title and the document of an open commitment, and refuses a closed one", () => {
    using ledger = host()
    added(ledger)
    const set = json(ledger.run("commitment-set", "--command-id", "c2", "--actor", "root", "--id", "FIX-01", "--title", "Fix the retry", "--meta", JSON.stringify({ rank: "A" })))
    expect([set.title, set.meta.value]).toEqual(["Fix the retry", JSON.stringify({ rank: "A" })])
    json(ledger.run("commitment-decide", "--command-id", "c3", "--actor", "root", "--id", "FIX-01", "--note", "covered", "--close", "covered"))
    expect(ledger.run("commitment-set", "--command-id", "c4", "--actor", "root", "--id", "FIX-01", "--meta", "{}").err).toContain("InvalidTransition")
  })

  test("commitment-release gives an assigned commitment back: open, no owner, no lane, and says why", () => {
    using ledger = host()
    added(ledger)
    json(ledger.run("commitment-assign", "--command-id", "c2", "--actor", "root", "--id", "FIX-01", "--owner", "ses_w1", "--lane", "lane-a"))
    const released = json(ledger.run("commitment-release", "--command-id", "c3", "--actor", "root", "--id", "FIX-01", "--why", "the lane was dropped"))
    expect([released.status._tag, released.owner._tag, released.lane._tag]).toEqual(["CommitOpen", "None", "None"])
  })

  test("commitment-reopen opens a decided commitment again with a review time ahead, and refuses a landed one", () => {
    using ledger = host()
    added(ledger)
    json(ledger.run("commitment-decide", "--command-id", "c2", "--actor", "root", "--id", "FIX-01", "--note", "covered", "--close", "covered"))
    expect(json(ledger.run("commitment-reopen", "--command-id", "c3", "--actor", "root", "--id", "FIX-01", "--why", "the cover was reverted")).status._tag).toBe("CommitOpen")
    expect(json(ledger.run("leftover", "--repo", "mods"))).toEqual([])
    json(ledger.run("commitment-land", "--command-id", "c4", "--actor", "root", "--id", "FIX-01", "--landed-sha", "9f8e7d6"))
    expect(ledger.run("commitment-reopen", "--command-id", "c5", "--actor", "root", "--id", "FIX-01", "--why", "no").err).toContain("InvalidTransition")
  })
})

describe("W: a landing numbered by the ledger", () => {
  test("landing-record without a number takes the run's next one, so two lands never share a row", () => {
    using ledger = host()
    const land = (id: string, head: string) =>
      json(ledger.run("landing-record", "--command-id", id, "--actor", "work", "--repo", "mods", "--run", "land", "--group-id", head, "--head", head, "--summary", "one land", "--tips", head, "--base-head", "b0"))
    expect([land("l1", "abc1234").landingNumber, land("l2", "def5678").landingNumber]).toEqual([1, 2])
    expect(json(ledger.run("landing-list", "--repo", "mods", "--run", "land"))).toHaveLength(2)
  })
})
