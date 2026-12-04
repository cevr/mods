// The agy logins' part of the owner's sign-in command (cmd/pool/signin.ts):
// `agy:<label>` signs that agy login in (made first when new); `--sign-out`
// with `agy:<label>` runs agy's /logout in that home, which stays. With no
// label, every agy login that needs a sign-in, listed first. `--agy-dir
// <logins>` and `--agy <command>` (agy's, `agy` by default: a test names the
// fake) say where the logins are and which agy runs.
import { Context, Effect, Layer, Match, Option, Ref } from "effect"
import * as FilesystemLogins from "@dotfiles/opencode-acp-agent/filesystem/logins"
import * as ProcessCli from "@dotfiles/opencode-acp-agent/process/cli"
import { AgyCli, LoginHomes, SignInEnd } from "@dotfiles/opencode-acp-agent/service"
import type { Flags, Line, Prompter } from "../host.ts"

/** An agy login's label as the command takes it: `agy:<label>`. */
export const AGY_PREFIX = "agy:"

/** agy's logins as the command reaches them: their homes, and agy's own command line in a home. */
export interface Agy {
  readonly homes: typeof LoginHomes.Service
  readonly cli: typeof AgyCli.Service
}

/** How one login's sign-in ended. */
type Outcome = "signed-in" | "skipped" | "failed"

/** An outcome, typed as one (a bare literal widens to string through Effect.as). */
const outcome = (said: Outcome): Outcome => said

/**
 * Sign the agy login `label` in, in its home (made when new): agy prints its URL, the owner pastes the code, and
 * agy takes it and keeps the sign-in in that home. Offered again after a code agy did not take, until it is signed
 * in or skipped. Nothing here reads or prints a token.
 */
const signInAgy = Effect.fn("signin.agy")(function* (agy: Agy, label: string, io: Prompter) {
  const made = yield* agy.homes.make(label).pipe(Effect.result)
  if (made._tag === "Failure") {
    yield* io.say(`The agy login ${label} could not be made: ${made.failure.message}`)
    return "failed" satisfies Outcome
  }
  for (;;) {
    const shown = yield* Ref.make(false)
    const ask = (url: string) =>
      Effect.gen(function* () {
        yield* Ref.set(shown, true)
        yield* io.say("")
        yield* io.say(`Sign in agy login ${label}: open this URL in a browser signed in to the Google account for it, approve, and paste the code it shows.`)
        yield* io.say(url)
        return yield* io.ask("Code (empty or Ctrl+C skips): ")
      })
    const end = yield* agy.cli.signIn(made.success, ask)
    if (end._tag === "Failed" && (yield* Ref.get(shown))) {
      yield* io.say(`agy did not sign in: ${end.why}. A new URL follows.`)
      continue
    }
    return yield* SignInEnd.match(end, {
      SignedIn: () => Effect.as(io.say(`Signed in agy login ${label}.`), outcome("signed-in")),
      AlreadySignedIn: () => Effect.as(io.say(`agy login ${label} is signed in already.`), outcome("signed-in")),
      Skipped: () => Effect.as(io.say(`Skipped agy:${label}.`), outcome("skipped")),
      Failed: ({ why }) => Effect.as(io.say(`The sign-in of agy login ${label} failed: ${why}`), outcome("failed")),
    })
  }
})

/** The agy logins that need a sign-in: each whose home agy finds signed out. */
const agyNeeding = (agy: Agy) =>
  Effect.gen(function* () {
    const labels = yield* agy.homes.labels.pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    return yield* Effect.filter(labels, (label) => Effect.map(agy.cli.usage(agy.homes.home(label)), (read) => read._tag === "SignedOut"))
  })

/** A flag's value in the line, if the flag is there; none for a flag with no value after it. */
const valueOf = (line: Line, flag: string): Option.Option<Option.Option<string>> =>
  Option.map(Option.liftPredicate(line.indexOf(flag), (index) => index >= 0), (index) => Option.fromNullishOr(line[index + 1]))

/** Its flags: `--agy-dir <logins>` and `--agy <command>`, each with a value. */
export const flags: Flags = {
  valued: ["--agy-dir", "--agy"],
  reads: (line) => ["--agy-dir", "--agy"].every((flag) => !Option.exists(valueOf(line, flag), Option.isNone)),
}

/** agy's logins and command as the line names them. */
const agyOf = (line: Line) =>
  Effect.gen(function* () {
    const logins = yield* Option.match(Option.flatten(valueOf(line, "--agy-dir")), { onNone: () => FilesystemLogins.defaultParent, onSome: Effect.succeed })
    const command = Option.getOrElse(Option.flatten(valueOf(line, "--agy")), () => "agy").split(" ").filter((word) => word !== "")
    const services = yield* Layer.build(Layer.merge(FilesystemLogins.layer(logins), ProcessCli.layer(command)))
    return { homes: Context.get(services, LoginHomes), cli: Context.get(services, AgyCli) } satisfies Agy
  })

/** Sign one agy login in, else every one that needs it. Its exit code: 1 when a sign-in failed, else 0. */
export const runAgy = Effect.fn("signin.runAgy")(function* (agy: Agy, label: Option.Option<string>, io: Prompter) {
  if (Option.isSome(label)) return Number((yield* signInAgy(agy, label.value, io)) === "failed")
  const needing = yield* agyNeeding(agy)
  if (needing.length === 0) {
    yield* io.say("No agy login needs a sign-in.")
    return 0
  }
  yield* io.say(`agy logins that need a sign-in (${needing.length}):`)
  for (const each of needing) yield* io.say(`  ${AGY_PREFIX}${each}`)
  const outcomes: Array<Outcome> = []
  for (const each of needing) outcomes.push(yield* signInAgy(agy, each, io))
  return Number(outcomes.includes("failed"))
})

/** Sign the agy login out: its home stays. Its exit code: 1 when there is no such login or agy did not sign out. */
export const signOutAgy = Effect.fn("signin.signOutAgy")(function* (agy: Agy, label: string, io: Prompter) {
  const known = yield* agy.homes.labels.pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  if (!known.includes(label)) {
    yield* io.say(`There is no agy login ${label}.`)
    return 1
  }
  const out = yield* agy.cli.signOut(agy.homes.home(label))
  yield* io.say(Match.value(out).pipe(Match.when(true, () => `Signed out agy login ${label}; its home stays.`), Match.orElse(() => `agy did not sign out ${label}.`)))
  return Number(!out)
})

/** The agy logins' sign-in as the owner's command runs it. */
export const signIn = {
  run: (label: Option.Option<string>, line: Line, io: Prompter) => Effect.flatMap(agyOf(line), (agy) => runAgy(agy, label, io)),
  signOut: {
    usage: `--sign-out takes an agy login: ${AGY_PREFIX}<label>.`,
    run: (label: string, line: Line, io: Prompter) => Effect.flatMap(agyOf(line), (agy) => signOutAgy(agy, label, io)),
  },
}
