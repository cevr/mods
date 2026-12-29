// The host's processes as the handle registry reaps them (registry.ts `Processes`): a pid found again by its start
// time (`ps -o lstart=`, as a job's runner is) and its process group, and a signal to a group. The registry signals
// only a group it confirmed: alive, led by the recorded pid, started when recorded.
import { Effect, Option } from "effect"
import type { Left, Processes } from "../registry.ts"
import { processStart, ranOf } from "./supervise.ts"

/** The process group of `pid` as `ps -o pgid=` prints it; none when `ps` could not say. */
const groupOf = (pid: number): Option.Option<number> =>
  ranOf(["/bin/ps", "-o", "pgid=", "-p", String(pid)], { LC_ALL: "C" }).pipe(
    Option.filter((ran) => ran.exitCode === 0),
    Option.map((ran) => Number(ran.stdout.toString().trim())),
    Option.filter((group) => Number.isInteger(group) && group > 0),
  )

/** Whether a process of `group` is there, a zombie being none; `unknown` when `ps` could not list them. */
const leftIn = (group: number): Left =>
  Option.match(
    Option.filter(ranOf(["/bin/ps", "-A", "-o", "pgid=,stat="], { LC_ALL: "C" }), (ran) => ran.exitCode === 0),
    {
      onNone: () => "unknown",
      onSome: (ran) => {
        const lives = ran.stdout.toString().split("\n").some((line) => {
          const [pgid, stat = "Z"] = line.trim().split(/\s+/)
          return Number(pgid) === group && !stat.startsWith("Z")
        })
        if (lives) return "running"
        return "gone"
      },
    },
  )

export const processes: Processes = {
  find: (pid) => Effect.sync(() => Option.flatMap(processStart(pid), (start) => Option.map(groupOf(pid), (group) => ({ start, group })))),
  left: (group) => Effect.sync(() => leftIn(group)),
  // Never the whole session (0), init (1) or every process (-1): only a group a confirmed leader's pid names.
  signal: (group, signal) => Effect.when(Effect.ignore(Effect.try(() => process.kill(-group, signal))), Effect.succeed(group > 1)).pipe(Effect.asVoid),
}
