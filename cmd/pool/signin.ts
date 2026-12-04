/**
 * `bun cmd/pool/signin.ts [label] [flags]`: the owner's one sign-in command for the pool's accounts, the same on
 * the Mac and the workbox; each host signs in to its own stores. Whose a label is comes from the providers' data
 * (`signInFor`: a label with a provider's prefix is that provider's, a bare one the provider whose labels are bare),
 * and each provider's flow is its host side's `signIn` (hosts.ts), in its own folder.
 *
 * With a label it signs that account in, needed or not. With none it signs in every account of every provider that
 * needs a sign-in, provider after provider, each listed first. `--sign-out` with a label of a provider whose
 * accounts can be signed out signs it out. Each provider reads its own flags; a line none of them reads is the usage
 * line, exit 2. Its exit code: 1 when something could not be read, written, signed in or signed out, else 0.
 */
import * as BunServices from "@effect/platform-bun/BunServices"
import * as BunTerminal from "@effect/platform-bun/BunTerminal"
import { Cause, Console, Effect, Layer, Option, Queue, Terminal } from "effect"
import { SecureRandom } from "effect/crypto"
import { FetchHttpClient } from "effect/http"
import { PROVIDERS } from "@dotfiles/opencode-pool/provider/catalog"
import { signInFor } from "@dotfiles/opencode-pool/provider/domain"
import type { Flags, Line, Prompter } from "./host.ts"
import { HOSTS } from "./hosts.ts"

export type { Prompter } from "./host.ts"

export const USAGE = "usage: bun cmd/pool/signin.ts [label [--email <address>]] [--dir <store>] [--token-url <url>]"

/** What the command runs on: the label to sign in, if one, whether to sign it out, and the whole line each provider reads its flags from. */
export interface Args {
  readonly label: Option.Option<string>
  readonly signOut: boolean
  readonly line: Line
}

/** Every provider's sign-in flags, in the list's order. */
const FLAGS = HOSTS.flatMap((side): ReadonlyArray<Flags> => {
  if ("signIn" in side && "flags" in side.signIn) return Option.toArray(Option.fromUndefinedOr(side.signIn.flags))
  return []
})

/** Every provider's flags that take a value. */
const VALUED = FLAGS.flatMap((flags) => flags.valued)

/** The arguments: an optional label, `--sign-out`, and each provider's flags; none when they do not read. */
export const argsOf = (line: Line): Option.Option<Args> => {
  const at = (flag: string) => Option.liftPredicate(line.indexOf(flag), (index) => index >= 0)
  const taken = [...VALUED.flatMap((flag) => Option.toArray(at(flag))).flatMap((index) => [index, index + 1]), ...Option.toArray(at("--sign-out"))]
  const rest = line.filter((_, index) => !taken.includes(index))
  if (rest.length > 1 || rest.some((arg) => arg.startsWith("-"))) return Option.none()
  const label = Option.fromNullishOr(rest[0])
  if (!FLAGS.every((flags) => flags.reads(line, label))) return Option.none()
  return Option.some({ label, signOut: Option.isSome(at("--sign-out")), line })
}

/** A sign-out: of the label's provider when its accounts can be signed out, else what the first such provider says of it, exit 2. */
const signOut = Effect.fn("signin.signOut")(function* (found: Option.Option<{ readonly provider: string; readonly label: string }>, line: Line, io: Prompter) {
  const usages: Array<string> = []
  for (const side of HOSTS)
    if ("signIn" in side && "signOut" in side.signIn) {
      const mine = Option.filter(found, (whose) => whose.provider === side.provider.id)
      if (Option.isSome(mine)) return yield* side.signIn.signOut.run(mine.value.label, line, io)
      usages.push(side.signIn.signOut.usage)
    }
  for (const usage of usages.slice(0, 1)) yield* io.say(usage)
  return 2
})

/** The command: one label's sign-in (or sign-out) by the provider it is, else every provider's sign-ins in order. */
export const runAll = Effect.fn("signin.runAll")(function* (args: Args, io: Prompter) {
  const found = Option.flatMap(args.label, (label) => signInFor(PROVIDERS, label))
  if (args.signOut) return yield* signOut(found, args.line, io)
  for (const whose of Option.toArray(found))
    for (const side of HOSTS) if ("signIn" in side && side.provider.id === whose.provider) return yield* side.signIn.run(Option.some(whose.label), args.line, io)
  let code = 0
  for (const side of HOSTS) if ("signIn" in side) code = Math.max(code, yield* side.signIn.run(Option.none(), args.line, io))
  return code
})

/**
 * One answer typed at the terminal, a `*` shown for each character (a pasted code is never printed); none on Ctrl+C or
 * the end of input. Read from the terminal's key input: on a terminal it is in raw mode, so Ctrl+C is a key, not a
 * signal, and the command goes on to the next account.
 */
const answerFrom = (terminal: Terminal.Terminal, keys: Queue.Dequeue<Terminal.UserInput, Cause.Done>) => {
  const show = (text: string) => Effect.ignore(terminal.display(text))
  const typed = (sofar: string): Effect.Effect<Option.Option<string>> =>
    Queue.take(keys).pipe(
      Effect.option,
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.as(show("\n"), Option.none<string>()),
          onSome: ({ input, key }) => {
            if (key.ctrl && key.name === "c") return Effect.as(show("^C\n"), Option.none<string>())
            if (key.name === "return" || key.name === "enter") return Effect.as(show("\n"), Option.some(sofar))
            if (key.name === "backspace") return Effect.andThen(show(Option.match(Option.liftPredicate(sofar, (text) => text !== ""), { onNone: () => "", onSome: () => "\b \b" })), typed(sofar.slice(0, -1)))
            const text = Option.getOrElse(Option.filter(input, () => !key.ctrl && !key.meta), () => "")
            return Effect.andThen(show("*".repeat(text.length)), typed(sofar + text))
          },
        }),
      ),
    )
  return typed("")
}

/**
 * The terminal as the command's prompter. Its key input is read once for the whole run, so keys that arrive together
 * (a piped answer) are kept for the prompts after; the run's scope closes it, and with it standard input, so the
 * process exits once the last account is done, however its input stays open.
 */
const terminal = Effect.gen(function* () {
  const term = yield* Terminal.Terminal
  const keys = yield* term.readInput
  return {
    ask: (prompt: string) => Effect.andThen(Effect.ignore(term.display(prompt)), answerFrom(term, keys)),
    say: (line: string) => Console.log(line),
  } satisfies Prompter
})

/** The terminal of this process: its key input ends on Ctrl+D only, so Ctrl+C skips one account and the next is asked. */
const TerminalLive = Layer.effect(Terminal.Terminal, BunTerminal.make((input) => input.key.ctrl && input.key.name === "d"))

if (import.meta.main)
  Effect.runFork(
    Effect.gen(function* () {
      const parsed = argsOf(Bun.argv.slice(2))
      if (Option.isNone(parsed)) {
        yield* Console.error(USAGE)
        return yield* Effect.sync(() => void (process.exitCode = 2))
      }
      const io = yield* terminal
      const code = yield* runAll(parsed.value, io)
      yield* Effect.sync(() => void (process.exitCode = code))
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(TerminalLive, SecureRandom.layerWebCrypto, FetchHttpClient.layer, BunServices.layer)),
      // Nothing ends silently: whatever stopped the command is said, and it exits 1.
      Effect.catchCause((cause) => Console.error(`signin stopped: ${Cause.pretty(cause)}`).pipe(Effect.andThen(Effect.sync(() => void (process.exitCode = 1))))),
    ),
  )
