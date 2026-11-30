/**
 * `bun cmd/pool/signin.ts [label] [--dir <store>]`: sign the pool's Claude accounts in to its login store again, with
 * no other tool. The same command on the Mac and the workbox; each host signs in to its own store.
 *
 * With no label it lists the accounts the store holds for a new sign-in (the store's `lost` read: each whose refresh
 * token the token endpoint refused), each by the email its sign-in named, else by its label, and signs them in one
 * after another. With a label it signs that one in, needed or not. When none is needed it says so and lists every
 * account with its state.
 *
 * Each sign-in is Claude's OAuth paste-code flow (PKCE, `mods/anthropic-auth/oauth.ts`): it prints the authorize URL
 * and the account to sign in as, reads the code pasted back, trades it at the token endpoint and writes the slot
 * through the store (`signInEffect`, under the store's lock, in the store's format), so a running server reads it at
 * its next request and the label's refusal no longer stands. A grant naming another email than the one the label
 * holds writes nothing and offers the sign-in again. An empty code, Ctrl+C or the end of input skips the account.
 * Nothing prints a token, a code verifier or a refresh token; a failed trade prints the endpoint's status and words.
 *
 * `--dir` names the store, `~/.local/share/opencode-prime/pool-auth` by default (the pool's `sources` option).
 */
import * as BunTerminal from "@effect/platform-bun/BunTerminal"
import { type Cause, Clock, Console, DateTime, Effect, Layer, Option, Queue, Schema, Terminal } from "effect"
import { SecureRandom } from "effect/crypto"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import {
  authorizationUrl,
  CODE_CALLBACK_URL,
  exchangeBody,
  exchangeCallback,
  readTokenGrant,
  stateFrom,
  TOKEN_HEADERS,
  TOKEN_TIMEOUT_MS,
  TOKEN_URL,
} from "@dotfiles/opencode-anthropic-auth/oauth"
import { pkceFrom } from "@dotfiles/opencode-anthropic-auth/pkce"
import { limitDetail, type StoreAccount, StoreSource } from "@dotfiles/opencode-pool/store/store"

export const USAGE = "usage: bun cmd/pool/signin.ts [label] [--dir <store>] [--token-url <url>]"

/** Where the owner answers: a line read for a prompt (none when skipped: Ctrl+C or the end of input), and a line said. */
export interface Prompter {
  readonly ask: (prompt: string) => Effect.Effect<Option.Option<string>>
  readonly say: (line: string) => Effect.Effect<void>
}

/** The token endpoint a code is traded at: the real one live, a fake on loopback in tests. */
export interface Endpoint {
  readonly tokenURL: string
}

/** What a grant named of its account. */
const GrantAccount = Schema.Struct({
  account: Schema.optional(Schema.Struct({ uuid: Schema.optional(Schema.String), email_address: Schema.optional(Schema.String) })),
})
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const decodeAccount = Schema.decodeUnknownOption(GrantAccount)

/** A traded code: the login, and the account the grant named. */
interface Traded {
  readonly access: string
  readonly refresh: string
  readonly expires: number
  readonly accountId: Option.Option<string>
  readonly email: Option.Option<string>
}

/** A redirect is an answer, never followed; no cookie goes with a trade. */
const NO_REDIRECT: RequestInit = { redirect: "manual", credentials: "omit" }

/** Trade a pasted code at the endpoint; a failure is the words to print, never a token. */
const trade = Effect.fn("signin.trade")(function* (endpoint: Endpoint, code: string, state: string, verifier: string) {
  const client = yield* HttpClient.HttpClient
  const request = HttpClientRequest.post(endpoint.tokenURL).pipe(
    HttpClientRequest.setHeaders(TOKEN_HEADERS),
    HttpClientRequest.bodyText(exchangeBody({ code, state }, verifier, CODE_CALLBACK_URL), "application/json"),
  )
  const unanswered = "the token endpoint did not answer"
  const response = yield* client.execute(request).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.mapError(() => unanswered),
    Effect.timeoutOrElse({ duration: TOKEN_TIMEOUT_MS, orElse: () => Effect.fail(unanswered) }),
  )
  const text = yield* response.text.pipe(Effect.mapError(() => `the token endpoint answered ${response.status} and its body could not be read`))
  const header = (name: string) => Option.getOrNull(Option.fromNullishOr(response.headers[name]))
  if (response.status < 200 || response.status >= 300)
    return yield* Effect.fail(`the token endpoint answered ${response.status} (${limitDetail(header("server"), header("retry-after"), text)})`)
  const value = Option.getOrUndefined(decodeJson(text))
  const now = yield* Clock.currentTimeMillis
  const grant = yield* Effect.fromOption(Option.fromNullishOr(readTokenGrant(value, now))).pipe(
    Effect.mapError(() => `the token endpoint answered ${response.status} without a usable grant`),
  )
  const account = Option.flatMap(decodeAccount(value), (answer) => Option.fromNullishOr(answer.account))
  return {
    ...grant,
    accountId: Option.flatMap(account, (named) => Option.fromNullishOr(named.uuid)),
    email: Option.filter(Option.flatMap(account, (named) => Option.fromNullishOr(named.email_address)), (email) => email !== ""),
  } satisfies Traded
})

const dateOf = (epoch: number) => DateTime.formatIso(DateTime.makeUnsafe(epoch)).replace(/\.\d{3}Z$/, "Z")

/** The account's name as the owner knows it: its email, else its label. */
const nameOf = (label: string, account: Option.Option<StoreAccount>) =>
  Option.getOrElse(Option.flatMap(account, (held) => held.email), () => `${label} (its email is not recorded yet)`)

/** One account's state, in a line. */
const stateLine = (account: StoreAccount) =>
  [
    Option.getOrElse(account.email, () => account.label),
    Option.match(account.email, { onNone: () => "", onSome: () => `(${account.label})` }),
    Option.match(account.signedInAt, { onNone: () => "signed in at an unknown time", onSome: (at) => `signed in ${dateOf(at)}` }),
    `expires ${dateOf(account.expires)}`,
    Option.match(account.refused, { onNone: () => "", onSome: (since) => `REFUSED since ${dateOf(since)}: needs a sign-in` }),
  ]
    .filter((part) => part !== "")
    .join("  ")

/** How one account's sign-in ended. */
type Outcome = "signed-in" | "skipped" | "failed"

/** Sign `label` in: offered again after a wrong account, a code that does not read or a failed trade, until it is written or skipped. */
const signInOne = Effect.fn("signin.one")(function* (source: StoreSource, label: string, account: Option.Option<StoreAccount>, io: Prompter, endpoint: Endpoint) {
  const random = yield* SecureRandom.SecureRandom
  const name = nameOf(label, account)
  for (;;) {
    const pkce = pkceFrom(yield* random.randomBytes(64))
    const state = stateFrom(yield* random.randomBytes(16))
    yield* io.say("")
    yield* io.say(`Sign in as ${name}: open this URL in a browser signed in to that account, approve, and paste the code it shows.`)
    yield* io.say(authorizationUrl("max", pkce.challenge, state))
    const answer = Option.filter(yield* io.ask("Code (empty or Ctrl+C skips): "), (line) => line.trim() !== "")
    if (Option.isNone(answer)) {
      yield* io.say(`Skipped ${name}.`)
      return "skipped" satisfies Outcome
    }
    const callback = Option.fromNullishOr(exchangeCallback(answer.value, pkce.verifier, CODE_CALLBACK_URL, state))
    if (Option.isNone(callback)) {
      yield* io.say("That is not this sign-in's code (paste the whole code the page shows); try again.")
      continue
    }
    const traded = yield* trade(endpoint, callback.value.code, callback.value.state, pkce.verifier).pipe(Effect.result)
    if (traded._tag === "Failure") {
      yield* io.say(`The sign-in failed: ${traded.failure}. Try again.`)
      continue
    }
    const signedInAt = yield* Clock.currentTimeMillis
    const written = yield* source.signInEffect(label, { ...traded.success, signedInAt }).pipe(Effect.result)
    if (written._tag === "Failure") {
      const error = written.failure
      if (error._tag === "StoreWrongAccount") {
        yield* io.say(`Wrong account: ${label} is ${error.expected}, but ${error.signedIn} signed in. Nothing was written; sign in as ${error.expected}.`)
        continue
      }
      yield* io.say(`Not written: ${error.message}`)
      return "failed" satisfies Outcome
    }
    yield* Option.match(traded.success.email, {
      onNone: () => io.say(`Signed in ${label}; the grant named no email, so none is recorded.`),
      onSome: (email) => io.say(`Signed in ${email} (${label}).`),
    })
    return "signed-in" satisfies Outcome
  }
})

/**
 * The command on a store: sign `label` in, else every account the store holds for a sign-in, else list them all.
 * Its exit code: 1 when the store cannot be read or a sign-in could not be written, else 0.
 */
export const run = Effect.fn("signin.run")(function* (source: StoreSource, label: Option.Option<string>, io: Prompter, endpoint: Endpoint) {
  const listed = yield* source.accounts.pipe(Effect.result)
  if (listed._tag === "Failure") {
    yield* io.say(`The login store cannot be read: ${listed.failure.message}`)
    return 1
  }
  const accounts = listed.success
  const find = (wanted: string) => Option.fromNullishOr(accounts.find((account) => account.label === wanted))
  const lost = yield* source.lost
  const targets = Option.match(label, { onNone: () => lost.map((login) => login.label), onSome: (one) => [one] })
  if (targets.length === 0) {
    yield* io.say("No store account needs a sign-in.")
    for (const account of accounts) yield* io.say(`  ${stateLine(account)}`)
    return 0
  }
  if (Option.isNone(label)) {
    yield* io.say(`Accounts that need a sign-in (${targets.length}):`)
    for (const target of targets) yield* io.say(`  ${nameOf(target, find(target))}`)
  }
  const outcomes: Array<Outcome> = []
  for (const target of targets) outcomes.push(yield* signInOne(source, target, find(target), io, endpoint))
  return Number(outcomes.includes("failed"))
})

/** The pool's login store, as its `sources` option names it. */
export const STORE_DIR = "~/.local/share/opencode-prime/pool-auth"

/** What the command runs on: the label to sign in, if one, the store, and the token endpoint. */
export interface Args {
  readonly label: Option.Option<string>
  readonly dir: string
  readonly tokenURL: string
}

/**
 * The arguments: an optional label, `--dir <store>`, and `--token-url <url>` (the token endpoint, Claude's by default:
 * a test points it at a fake on loopback); none when they do not read.
 */
export const argsOf = (args: ReadonlyArray<string>): Option.Option<Args> => {
  const at = (flag: string) => Option.liftPredicate(args.indexOf(flag), (index) => index >= 0)
  const valueOf = (flag: string, fallback: string) =>
    Option.match(at(flag), { onNone: () => Option.some(fallback), onSome: (index) => Option.fromNullishOr(args[index + 1]) })
  const taken = [...Option.toArray(at("--dir")), ...Option.toArray(at("--token-url"))].flatMap((index) => [index, index + 1])
  const rest = args.filter((_, index) => !taken.includes(index))
  if (rest.length > 1 || rest.some((arg) => arg.startsWith("-"))) return Option.none()
  return Option.zipWith(valueOf("--dir", STORE_DIR), valueOf("--token-url", TOKEN_URL), (dir, tokenURL) => ({
    label: Option.fromNullishOr(rest[0]),
    dir,
    tokenURL,
  }))
}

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
      const code = yield* run(new StoreSource({ dir: parsed.value.dir }), parsed.value.label, io, { tokenURL: parsed.value.tokenURL })
      yield* Effect.sync(() => void (process.exitCode = code))
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(TerminalLive, SecureRandom.layerWebCrypto, FetchHttpClient.layer))),
  )
