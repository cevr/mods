// Groups over the plugin's storage and the wake registry's process contract
// (@dotfiles/opencode-wake/process/handle-processes): each agy group is kept
// as `group/<pid>` with the OS's start time of its leader, so a group a dead
// server left is found again only while that same process leads it. The reap
// sends TERM to such a group, then KILL after the registry's grace, as the
// registry reaps a lost call's shells.
import type { Plugin } from "@opencode/plugin/effect"
import { Duration, Effect, Layer, Option, Schema } from "effect"
import { GRACE_MS, type Processes } from "@dotfiles/opencode-wake/registry"
import { Groups } from "../service.ts"

const Kept = Schema.Struct({ start: Schema.String })
const decodeKept = Schema.decodeUnknownOption(Kept)
const PREFIX = "group/"

export const layer = (storage: Pick<Plugin.Context["storage"], "set" | "remove" | "scan">, processes: Processes) =>
  Layer.succeed(
    Groups,
    Groups.of({
      started: (pid: number) =>
        processes.find(pid).pipe(
          Effect.flatMap((found) => Effect.forEach(Option.toArray(found), (live) => storage.set(`${PREFIX}${pid}`, { start: live.start }), { discard: true })),
          Effect.ignoreCause,
        ),
      ended: (pid: number) => storage.remove(`${PREFIX}${pid}`).pipe(Effect.ignoreCause),
      reap: Effect.gen(function* () {
        const page = yield* storage.scan({ prefix: PREFIX, limit: 1000 })
        const reaped = yield* Effect.forEach(page.entries, (entry) =>
          Effect.gen(function* () {
            yield* storage.remove(entry.key)
            const pid = Number(entry.key.slice(PREFIX.length))
            const kept = decodeKept(entry.value)
            // Still the same leader: alive, leading its own group, started when it was recorded.
            const same = processes.find(pid).pipe(
              Effect.map((found) => Option.isSome(kept) && Option.isSome(found) && found.value.start === kept.value.start && found.value.group === pid && pid > 1),
            )
            if (!(yield* same)) return false
            yield* processes.signal(pid, "SIGTERM")
            yield* Effect.sleep(Duration.millis(GRACE_MS))
            if (yield* same) yield* processes.signal(pid, "SIGKILL")
            return true
          }),
        )
        return reaped.filter((done) => done).length
      }).pipe(Effect.orElseSucceed(() => 0)),
    }),
  )
