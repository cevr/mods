// The call log on the host's ledger: each line the plugin appends becomes the ledger writes it makes
// (session-reports.ts), each start's decision its start row too, queued on the LedgerStore, which never fails or waits. A new start whose child the host names
// only as it answers is remembered here, by its call, until that answer's `done` line names the child: a kernel cell's
// calls share one id, so each call keeps its waiting starts in order.
import { Effect, Layer, Option, Ref } from "effect"
import type { CallLine } from "../call-line.ts"
import { call } from "../ledger-store.ts"
import { type Started, startRecordOf, writesOf } from "../session-reports.ts"
import { CallLog, LedgerPlace, LedgerStore } from "../service.ts"

const keyOf = (line: CallLine) => `${line.sessionID}/${line.callID}`

export const layer = Layer.effect(
    CallLog,
    Effect.gen(function* () {
      const store = yield* LedgerStore
      const where = yield* LedgerPlace
      const waiting = yield* Ref.make(new Map<string, ReadonlyArray<Started>>())
      /** The oldest start waiting on this call, taken when the line is its `done`. */
      const answered = (line: CallLine) =>
        Ref.modify(waiting, (map): readonly [Option.Option<Started>, Map<string, ReadonlyArray<Started>>] => {
          if (line.kind !== "done") return [Option.none(), map]
          const queue = map.get(keyOf(line)) ?? []
          const next = new Map(map)
          if (queue.length <= 1) next.delete(keyOf(line))
          else next.set(keyOf(line), queue.slice(1))
          return [Option.fromUndefinedOr(queue[0]), next]
        })
      const append = Effect.fn("LedgerCallLog.append")(function* (line: CallLine) {
        const { writes, waits } = writesOf(where, line, yield* answered(line))
        yield* Effect.forEach(Option.toArray(waits), (start) => Ref.update(waiting, (map) => new Map(map).set(keyOf(line), [...(map.get(keyOf(line)) ?? []), start])), { discard: true })
        const start = Option.map(startRecordOf(line), (record) => call(record.id, record.tool, record.args))
        yield* store.write([...writes, ...Option.toArray(start)])
      })
      return CallLog.of({ append })
    }),
)
