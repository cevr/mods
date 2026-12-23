/**
 * `steer`: the owner's call that steers a latched subagent start from outside OpenCode, on the host its server runs on.
 *
 *   bun ~/Developer/personal/dotfiles/opencode/cmd/wake/steer.ts withdraw <child session id>
 *   bun ~/Developer/personal/dotfiles/opencode/cmd/wake/steer.ts model <child session id> <provider/model[#variant]>
 *
 * Bite's server on hel: the same over `ssh bite-workbox`. It reaches the running service (its file under XDG_STATE_HOME),
 * reads the child's location and asks that location's wakes, again while their plugins load
 * (`@dotfiles/opencode-wake/cron/steer`). It prints one line; it exits 0 only when the start was steered.
 */
import { Config, Console, Effect, Match, Option } from "effect"
import { lineOf, Steer, steer } from "@dotfiles/opencode-wake/cron/steer"
import { live } from "@dotfiles/opencode-wake/cron/fire"

export const USAGE = "usage: steer.ts withdraw <child session id> | model <child session id> <provider/model[#variant]>"

/** The ask the arguments name; none for arguments that name none. */
export const askOf = (args: ReadonlyArray<string>): Option.Option<Steer> => {
  const [verb = "", child = "", model = "", ...rest] = args
  const named = child !== "" && rest.length === 0
  return Match.value(verb).pipe(
    Match.when("withdraw", () => Option.liftPredicate(Steer.cases.Withdraw.make({ child }), () => named && model === "")),
    Match.when("model", () => Option.liftPredicate(Steer.cases.Remodel.make({ child, model }), () => named && model !== "")),
    Match.orElse(() => Option.none()),
  )
}

/** The run: its line, printed, and its exit code. */
export const main = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>>, print: (line: string) => Effect.Effect<void>) =>
  Option.match(askOf(args), {
    onNone: () => Effect.as(print(USAGE), 2),
    onSome: (ask) =>
      steer(ask, env, live).pipe(
        Effect.flatMap((steered) => Effect.as(print(lineOf(ask, steered)), Number(steered.outcome !== "steered"))),
        Effect.catch((failure) => Effect.as(print(`not steered: ${failure.message}`), 1)),
      ),
  })

/** The variables that say where the service registered: the ones set, by name. */
const environment = Effect.map(
  Config.all(Object.fromEntries(["HOME", "XDG_STATE_HOME", "OPENCODE_SERVICE_FILE"].map((name) => [name, Config.option(Config.String(name))]))),
  (values) => Object.fromEntries(Object.entries(values).flatMap(([name, value]) => Option.toArray(Option.map(value, (each) => [name, each] as const)))),
)

if (import.meta.main)
  Effect.runFork(
    environment.pipe(
      Effect.orElseSucceed(() => ({})),
      Effect.flatMap((env) => main(Bun.argv.slice(2), env, Console.log)),
      Effect.tap((code) => Effect.sync(() => void (process.exitCode = code))),
    ),
  )
