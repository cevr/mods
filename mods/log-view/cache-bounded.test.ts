// The log-view cache stays bounded (unit server-memory-stays-bounded): a session's whole-state records (a queue.set
// carries the session's whole queue, a question record with a sheet its whole sheet) leave the cache once a later
// one of the same session's store stands after them in the fold's order, so the cache a scan writes does not grow
// with how often a long-lived root rewrote its queue. The live server's cache had kept 1,338 queue.set and 200
// sheet-carrying question records of one root (46 MB of a 48 MB value), loaded, decoded, re-encoded and written by
// every retention ask of the orchestrate index (a minute's pass asks once per kept tree).
//
// The law: N queue.set writes and N question writes of one session, scanned as they come, leave a cache of the same
// bytes at N = 200 and N = 400, and its stores are still foldStores over the whole log.
import { describe } from "bun:test"
import { Effect } from "effect"
import { expect, it } from "effect-bun-test"
import { cacheBytes, expected, headOf, makeForkLog, makeStore, observed, queueRecord, scanObserved } from "./lv3-laws.ts"

const SESSION = "ses_bounded_root"

/** A question record carrying the session's whole sheet, as mods/questions writes it (stores-fold.ts questionStep). */
const askRecord = (seq: number, tick: number) => ({
  ...headOf("ask-" + seq, seq, SESSION, tick),
  t: "question.ask",
  asked: [{ id: "q" + seq, question: "Go on?", assume: "go on as planned", askedAt: headOf("", 0, SESSION, tick).at }],
  sheet: { rev: seq, next: seq + 1, rows: [{ id: "q" + seq, sessionID: SESSION, question: "Go on?", assume: "go on as planned", askedAt: tick * 1000 }] },
})

describe("the log-view cache is flat in the rewrites of a session's whole-state stores", () => {
  it.live("N queue sets and question sheets leave the same cache bytes at N = 200 and N = 400, the stores the log's fold", () =>
    Effect.gen(function* () {
      const log = makeForkLog()
      log.open(SESSION)
      const { entries, store } = makeStore()
      const sizes = new Map<number, number>()
      for (let n = 1; n <= 400; n += 1) {
        log.call(SESSION, "queue", [queueRecord(headOf("set-" + n, 2 * n, SESSION, 2 * n), n, ["running", "done"])])
        log.call(SESSION, "questions", [askRecord(2 * n + 1, 2 * n + 1)])
        if (n % 50 === 0) {
          expect({ n, scan: yield* scanObserved(store, log.reader) }).toEqual({ n, scan: { ok: true } })
          sizes.set(n, cacheBytes(entries).length)
        }
      }
      expect({ ...(yield* observed(store)) }).toEqual({ ...expected(log) })
      expect({ at400: sizes.get(400) }).toEqual({ at400: sizes.get(200) })
    }),
  )
})
