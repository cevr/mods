/**
 * `bun cmd/pool/signin.ts [label [--email <address>]] [--dir <store>]`: sign the pool's Claude accounts in to its login store again, with
 * no other tool. The same command on the Mac and the workbox; each host signs in to its own store.
 *
 * With no label it lists the accounts the store holds for a new sign-in (the store's `lost` read: each whose refresh
 * token the token endpoint refused), each by the email its sign-in named, else by its label, and signs them in one
 * after another. With a label it signs that one in, needed or not. When none is needed it says so and lists every
 * account with its state; a store that holds no account (a new host) says to name one.
 *
 * Each login is tied to its email: a label is signed in as the account `--email` names, else the one it records,
 * and never blind (a label with neither is refused before any URL). A grant naming another account, or none, writes
 * nothing, and so does a grant for an account another label holds: one account lives under one label. The listing
 * marks a label whose email is not recorded; the store cannot learn it without a sign-in (its only reads are the
 * slot files and the token refresh, whose answer is not read for an account), so it says to sign in again with
 * `--email`.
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
import { Clock, DateTime, Effect, Match, Option, Schema } from "effect"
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
import { limitDetail, type StoreAccount, type StoreEmailRefused, StoreSource } from "@dotfiles/opencode-pool/anthropic/store/store"
import { PROVIDERS } from "@dotfiles/opencode-pool/provider/catalog"
import { signInFor } from "@dotfiles/opencode-pool/provider/domain"
import type { Flags, Line, Prompter } from "../host.ts"
import { PROVIDER } from "@dotfiles/opencode-pool/anthropic/data"

export type { Prompter } from "../host.ts"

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
    Option.match(account.email, { onNone: () => `EMAIL NOT RECORDED: sign in again with bun cmd/pool/signin.ts ${account.label} --email <address>`, onSome: () => `(${account.label})` }),
    Option.match(account.signedInAt, { onNone: () => "signed in at an unknown time", onSome: (at) => `signed in ${dateOf(at)}` }),
    `expires ${dateOf(account.expires)}`,
    Option.match(account.refused, { onNone: () => "", onSome: (since) => `REFUSED since ${dateOf(since)}: needs a sign-in` }),
  ]
    .filter((part) => part !== "")
    .join("  ")

/** Why the store wrote nothing for an account's email. */
const refusedLine = (error: StoreEmailRefused) =>
  Match.value(error.kind).pipe(
    Match.when("taken", () => `Not written: ${error.email} is already held by the label ${error.holder}; one account lives under one label. Sign in to ${error.holder} instead.`),
    Match.when("no-email", () => `Not written: the grant named no account, so it cannot be told to be ${error.email}.`),
    Match.when("named-other", () => `Not written: ${error.label} is ${error.recorded}, not ${error.email}.`),
    Match.when("unnamed", () => `Not written: ${error.label} records no email. Name its account: bun cmd/pool/signin.ts ${error.label} --email <address>`),
    Match.exhaustive,
  )

/** How one account's sign-in ended. */
type Outcome = "signed-in" | "skipped" | "failed"


/** Sign `label` in: offered again after a wrong account, a code that does not read or a failed trade, until it is written or skipped. */
const signInOne = Effect.fn("signin.one")(function* (source: StoreSource, label: string, account: Option.Option<StoreAccount>, io: Prompter, endpoint: Endpoint, named: Option.Option<string>) {
  const random = yield* SecureRandom.SecureRandom
  // A label is never signed in blind: its account is the one named, else the one it records.
  const recorded = Option.flatMap(account, (held) => held.email)
  const clash = Option.filter(Option.zipWith(recorded, named, (held, email) => ({ held, email })), ({ held, email }) => held.trim().toLowerCase() !== email.trim().toLowerCase())
  if (Option.isSome(clash)) {
    yield* io.say(`Not signed in: ${label} is ${clash.value.held}, not ${clash.value.email}. Sign ${clash.value.email} in under another label.`)
    return "failed" satisfies Outcome
  }
  const expected = Option.orElse(named, () => recorded)
  if (Option.isNone(expected)) {
    yield* io.say(`Not signed in: ${label} records no email. Name its account: bun cmd/pool/signin.ts ${label} --email <address>`)
    return "failed" satisfies Outcome
  }
  const name = expected.value
  // A code traded into a store that cannot keep it is a grant spent and lost: the store proves it can first.
  const ready = yield* source.ready.pipe(Effect.result)
  if (ready._tag === "Failure") {
    yield* io.say(`Not signed in: ${ready.failure.message}. No code was asked for; make the folder writable and run again.`)
    return "failed" satisfies Outcome
  }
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
    const written = yield* source.signInEffect(label, { ...traded.success, signedInAt, named }).pipe(Effect.result)
    if (written._tag === "Failure") {
      const error = written.failure
      if (error._tag === "StoreWrongAccount") {
        yield* io.say(`Wrong account: ${label} is ${error.expected}, but ${error.signedIn} signed in. Nothing was written; sign in as ${error.expected}.`)
        continue
      }
      if (error._tag === "StoreEmailRefused") {
        yield* io.say(refusedLine(error))
        return "failed" satisfies Outcome
      }
      yield* io.say(`Not written: ${error.message}`)
      return "failed" satisfies Outcome
    }
    yield* io.say(`Signed in ${name} (${label}).`)
    return "signed-in" satisfies Outcome
  }
})

/**
 * The command on a store: sign `label` in, else every account the store holds for a sign-in, else list them all.
 * Its exit code: 1 when the store cannot be read or a sign-in could not be written, else 0.
 */
export const run = Effect.fn("signin.run")(function* (source: StoreSource, label: Option.Option<string>, io: Prompter, endpoint: Endpoint, named: Option.Option<string> = Option.none()) {
  const listed = yield* source.accounts.pipe(Effect.result)
  if (listed._tag === "Failure") {
    yield* io.say(`The login store cannot be read: ${listed.failure.message}`)
    return 1
  }
  const accounts = listed.success
  const find = (wanted: string) => Option.fromNullishOr(accounts.find((account) => account.label === wanted))
  const lost = yield* source.lost
  const targets = Option.match(label, { onNone: () => lost.map((login) => login.label), onSome: (one) => [one] })
  if (accounts.length === 0 && Option.isNone(label)) {
    yield* io.say("This store holds no account: name one, bun cmd/pool/signin.ts <label> --email <address>")
    return 0
  }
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
  for (const target of targets) outcomes.push(yield* signInOne(source, target, find(target), io, endpoint, named))
  return Number(outcomes.includes("failed"))
})

/** The pool's login store, as its `sources` option names it. */
export const STORE_DIR = "~/.local/share/opencode-prime/pool-auth"

/** Its flags that take a value: `--dir <store>`, `--token-url <url>` (the token endpoint, Claude's by default: a test points it at a fake on loopback) and `--email <address>`. */
const VALUED = ["--dir", "--token-url", "--email"]

const at = (line: Line, flag: string) => Option.liftPredicate(line.indexOf(flag), (index) => index >= 0)
const valueOf = (line: Line, flag: string, fallback: string) =>
  Option.match(at(line, flag), { onNone: () => Option.some(fallback), onSome: (index) => Option.fromNullishOr(line[index + 1]) })

/** Whether a label is a Claude account's: a bare one, not another provider's. */
const ours = (label: string) => Option.exists(signInFor(PROVIDERS, label), (found) => found.provider === PROVIDER.id)

/** What a Claude sign-in reads of the line: its store, the token endpoint and the account `--email` names; none when they do not read. */
const fieldsOf = (line: Line, label: Option.Option<string>) => {
  // --email names a Claude label's account: it needs one, and a value.
  const email = Option.map(at(line, "--email"), (index) => Option.filter(Option.fromNullishOr(line[index + 1]), (value) => value.includes("@")))
  if (Option.isSome(email) && (Option.isNone(email.value) || !Option.exists(label, ours))) return Option.none()
  return Option.all({ dir: valueOf(line, "--dir", STORE_DIR), tokenURL: valueOf(line, "--token-url", TOKEN_URL) }).pipe(
    Option.map((read) => ({ label, email: Option.flatten(email), dir: read.dir, tokenURL: read.tokenURL })),
  )
}

/** The line as a Claude sign-in alone reads it: one label at most, its own flags and `--sign-out`; none when it does not read. */
export const argsOf = (line: Line) => {
  const taken = [...VALUED.flatMap((flag) => Option.toArray(at(line, flag))).flatMap((index) => [index, index + 1]), ...Option.toArray(at(line, "--sign-out"))]
  const rest = line.filter((_, index) => !taken.includes(index))
  if (rest.length > 1 || rest.some((arg) => arg.startsWith("-"))) return Option.none()
  return fieldsOf(line, Option.fromNullishOr(rest[0]))
}

/** Its flags, and whether the line's read with the label the command took. */
export const flags: Flags = { valued: VALUED, reads: (line, label) => Option.isSome(fieldsOf(line, label)) }

/** The Claude accounts' sign-in as the owner's command runs it, on the store `--dir` names. */
export const signIn = {
  run: (label: Option.Option<string>, line: Line, io: Prompter) =>
    Option.match(fieldsOf(line, label), {
      onNone: () => Effect.succeed(2),
      onSome: (read) => run(new StoreSource({ dir: read.dir }), label, io, { tokenURL: read.tokenURL }, read.email),
    }),
}
