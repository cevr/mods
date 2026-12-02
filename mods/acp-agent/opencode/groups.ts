// Groups over the plugin's storage and the wake registry's process contract
// (@dotfiles/opencode-wake/process/handle-processes): each agy group is kept
// as `group/<pid>` with the OS's start time of its leader, so a group a dead
// server left is found again only while that same process leads it. The reap
// sends TERM to such a group, then KILL after the registry's grace, as the
// registry reaps a lost call's shells. Each group also names the server that
// started it (its pid and start time): a reap leaves a group whose server
// still runs, this one (another instance of the plugin in it, such as the
// resident location's beside a project's) or another, so one instance's load
// never ends another's workers.
import type { Plugin } from "@opencode/plugin/effect"
import { Duration, Effect, Layer, Option, Schema } from "effect"
import { GRACE_MS, type Processes } from "@dotfiles/opencode-wake/registry"
import { Groups } from "../service.ts"

const Owner = Schema.Struct({ pid: Schema.Finite, start: Schema.String })
const Kept = Schema.Struct({ start: Schema.String, owner: Schema.optionalKey(Owner) })
const decodeKept = Schema.decodeUnknownOption(Kept)
const PREFIX = "group/"

/**
 * The groups of the server process `self` (the one the plugin runs in), kept in `storage`, which every instance of
 * the plugin on the host shares.
 */
export const layer = (storage: Pick<Plugin.Context["storage"], "set" | "remove" | "scan">, processes: Processes, self: number) =>
  Layer.succeed(
    Groups,
    Groups.of({
      started: (pid: number) =>
        Effect.all([processes.find(pid), processes.find(self)]).pipe(
          Effect.flatMap(([found, server]) =>
            Effect.forEach(
              Option.toArray(found),
              (live) => storage.set(`${PREFIX}${pid}`, { start: live.start, ...Option.match(server, { onNone: () => ({}), onSome: (it) => ({ owner: { pid: self, start: it.start } }) }) }),
              { discard: true },
            ),
          ),
          Effect.ignoreCause,
        ),
      ended: (pid: number) => storage.remove(`${PREFIX}${pid}`).pipe(Effect.ignoreCause),
      reap: Effect.gen(function* () {
        const page = yield* storage.scan({ prefix: PREFIX, limit: 1000 })
        const reaped = yield* Effect.forEach(page.entries, (entry) =>
          Effect.gen(function* () {
            const pid = Number(entry.key.slice(PREFIX.length))
            const kept = decodeKept(entry.value)
            // A server that still runs owns its groups: this one, or another that started at the time it recorded.
            const owner = Option.flatMap(kept, (one) => Option.fromUndefinedOr(one.owner))
            const owned = yield* Option.match(owner, {
              onNone: () => Effect.succeed(false),
              onSome: (one) => Effect.map(processes.find(one.pid), (found) => one.pid === self || Option.exists(found, (now) => now.start === one.start)),
            })
            if (owned) return false
            yield* storage.remove(entry.key)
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
