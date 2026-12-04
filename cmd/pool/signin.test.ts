// The pool's sign-in command on a scratch login store with made-up slots, against a fake token endpoint that trades
// a pasted code for a grant naming an account and rotates refresh tokens (a spent one answers 400). The owner's
// answers are scripted: each pasted code carries the state of the URL the command printed. Every token is a fake.
// @reads all
// @reads-reason computed read at mods/pool/anthropic/store/store.ts: the store reads its slot files in the test's scratch store
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer"
import * as BunServices from "@effect/platform-bun/BunServices"
import { expect } from "bun:test"
import { Deferred, Effect, FileSystem, Layer, Option, Path, Queue, Ref, Schema, Stream } from "effect"
import { SecureRandom } from "effect/crypto"
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { TestClock } from "effect/testing"
import { it } from "effect-bun-test"
import { decodeStoredOAuth, StoreCredentialError, StoreSource, storeProcess } from "@dotfiles/opencode-pool/anthropic/store/store"
import { hangGuard } from "../../tests/hang-guard.ts"
import { argsOf, type Endpoint, type Prompter, run } from "./signin.ts"

const NOW = 1_800_000_000_000
const HOUR = 3_600_000
const Platform = Layer.mergeAll(BunServices.layer, SecureRandom.layerWebCrypto, FetchHttpClient.layer)

/** The fake token endpoint: the refresh tokens it would trade, what it was sent, and the email its next grant names. */
interface Fake {
  readonly endpoint: Endpoint
  readonly live: Set<string>
  /** Every token the fake issued, and every code verifier it was sent. */
  readonly secrets: Array<string>
  readonly calls: () => number
  readonly grantEmail: { current: string }
  /** Runs as a code is traded, before the grant answers: what changes on the host meanwhile. */
  readonly beforeGrant: { current: Effect.Effect<void> }
}

/** The fake token endpoint on loopback: a form trades a refresh token (the store's refresh), JSON a pasted code. */
const fake = Effect.fn("fake")(function* () {
  const live = new Set<string>()
  const secrets: Array<string> = []
  const grantEmail = { current: "alpha@example.test" }
  const beforeGrant = { current: Effect.void }
  const counter = { calls: 0 }
  const issue = (kind: string) => {
    const made = `fake-${kind}-${counter.calls}-${secrets.length}`
    secrets.push(made)
    return made
  }
  const grant = (account: Option.Option<string>) => {
    const refresh = issue("refresh")
    live.add(refresh)
    return HttpServerResponse.jsonUnsafe({
      access_token: issue("access"),
      refresh_token: refresh,
      expires_in: 8 * 3600,
      account: Option.getOrNull(Option.map(account, (email) => ({ uuid: "uuid-1", email_address: email }))),
    })
  }
  const refused = (description: string) => HttpServerResponse.jsonUnsafe({ error: "invalid_grant", error_description: description }, { status: 400 })
  const answer = (body: string) => {
    counter.calls += 1
    const form = new URLSearchParams(body)
    if (form.get("grant_type") === "refresh_token") {
      if (!live.delete(String(form.get("refresh_token")))) return refused("Refresh token not found or invalid")
      return grant(Option.none())
    }
    const sent = decodeExchange(body)
    secrets.push(sent.code_verifier)
    if (sent.code !== "good-code") return refused("Invalid authorization code")
    // An empty grantEmail grants a login that names no account.
    return grant(Option.filter(Option.some(grantEmail.current), (email) => email !== ""))
  }
  const server = yield* BunHttpServer.make({ hostname: "127.0.0.1", port: 0 })
  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const body = yield* Effect.orElseSucceed(request.text, () => "")
      if (body.includes('"authorization_code"')) yield* beforeGrant.current
      return answer(body)
    }),
  )
  const endpoint: Endpoint = { tokenURL: `${HttpServer.formatAddress(server.address)}/v1/oauth/token` }
  return { endpoint, live, secrets, calls: () => counter.calls, grantEmail, beforeGrant } satisfies Fake
})

/** The code exchange's JSON body, as the command sends it. */
const decodeExchange = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ code: Schema.String, code_verifier: Schema.String })))

/** The owner: pastes each code in `codes` with the state of the URL printed last; skips once they run out. */
const owner = Effect.fn("owner")(function* (codes: ReadonlyArray<string>) {
  const said = yield* Ref.make<ReadonlyArray<string>>([])
  const left = yield* Ref.make(codes)
  const prompter: Prompter = {
    say: (line) => Ref.update(said, (lines) => [...lines, line]),
    ask: (prompt) =>
      Effect.gen(function* () {
        yield* Ref.update(said, (lines) => [...lines, prompt])
        const url = Option.fromNullishOr((yield* Ref.get(said)).findLast((line) => line.startsWith("https://")))
        const state = Option.flatMap(url, (printed) => Option.fromNullishOr(new URL(printed).searchParams.get("state")))
        const next = Option.fromNullishOr((yield* Ref.get(left))[0])
        yield* Ref.update(left, (rest) => rest.slice(1))
        return Option.zipWith(next, state, (code, sent) => `${code}#${sent}`)
      }),
  }
  return { prompter, said: Ref.get(said) }
})

/** A scratch store with alpha (its email recorded, its refresh token refused) and beta (good for hours). */
const store = Effect.fn("store")(function* (endpoint: Fake) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "pool-signin-" })
  const slots = path.join(dir, ".slots", "anthropic")
  yield* fs.makeDirectory(slots, { recursive: true })
  const slot = (label: string, email: string, expires: number) => {
    const refresh = `fake-signed-in-${label}`
    endpoint.secrets.push(refresh, `fake-access-${label}`)
    return fs.writeFileString(
      path.join(slots, label),
      `{"_tag":"Oauth","type":"oauth","access":"fake-access-${label}","refresh":"${refresh}","expires":${expires},"metadata":{"owner":"gent","email":"${email}"},"signedInAt":1}`,
    )
  }
  yield* slot("alpha", "alpha@example.test", NOW - 1000)
  yield* slot("beta", "beta@example.test", NOW + 8 * HOUR)
  endpoint.live.add("fake-signed-in-beta")
  const open = () => new StoreSource({ dir, tokenURL: endpoint.endpoint.tokenURL, now: () => NOW, process: storeProcess() })
  // The server tried alpha's refresh token: the endpoint refused it, so the store holds alpha for a sign-in.
  const refused = yield* Effect.flip(open().resolveEffect("store:alpha"))
  expect(refused instanceof StoreCredentialError && refused.kind).toBe("rejected")
  return { dir, open, file: (label: string) => fs.readFileString(path.join(slots, label)) }
})

const quiet = (lines: ReadonlyArray<string>, secrets: ReadonlyArray<string>) => {
  const all = lines.join("\n")
  for (const secret of secrets) expect(all).not.toContain(secret)
}

it.scoped.layer(Platform)("a refused account is listed by its email, signed in with a pasted code, and served to another process", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    const endpoint = yield* fake()
    const { open, file } = yield* store(endpoint)
    const { prompter, said } = yield* owner(["good-code"])
    expect(yield* run(open(), Option.none(), prompter, endpoint.endpoint)).toBe(0)
    const lines = yield* said
    expect(lines).toContain("Accounts that need a sign-in (1):")
    expect(lines).toContain("  alpha@example.test")
    expect(lines).toContain("Sign in as alpha@example.test: open this URL in a browser signed in to that account, approve, and paste the code it shows.")
    expect(lines).toContain("Signed in alpha@example.test (alpha).")

    const written = Option.getOrThrow(Option.fromNullishOr(decodeStoredOAuth(yield* file("alpha"))))
    expect(written).toMatchObject({ signedInAt: NOW, expires: NOW + 8 * HOUR, metadata: { owner: "gent", email: "alpha@example.test" }, accountId: "uuid-1" })
    expect(endpoint.live.has(written.refresh)).toBe(true)

    // Another process (the running server): nothing held for a sign-in, and the new token served with no trade.
    const server = open()
    expect(yield* server.lost).toEqual([])
    const calls = endpoint.calls()
    expect((yield* server.resolveEffect("store:alpha")).access).toBe(written.access)
    expect(endpoint.calls()).toBe(calls)
    quiet(lines, endpoint.secrets)
  }))

it.scoped.layer(Platform)("a grant naming another email writes nothing and offers the sign-in again", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    const endpoint = yield* fake()
    endpoint.grantEmail.current = "someone-else@example.test"
    const { open, file } = yield* store(endpoint)
    const before = yield* file("alpha")
    const { prompter, said } = yield* owner(["good-code"])
    expect(yield* run(open(), Option.none(), prompter, endpoint.endpoint)).toBe(0)
    const lines = yield* said
    expect(lines).toContain(
      "Wrong account: alpha is alpha@example.test, but someone-else@example.test signed in. Nothing was written; sign in as alpha@example.test.",
    )
    // Offered again, then skipped once the owner pastes nothing.
    expect(lines.filter((line) => line.startsWith("Sign in as alpha@example.test"))).toHaveLength(2)
    expect(lines).toContain("Skipped alpha@example.test.")
    expect(yield* file("alpha")).toBe(before)
    quiet(lines, endpoint.secrets)
  }))

it.scoped.layer(Platform)("a label signs that account in though it needs no sign-in; a failed trade prints the endpoint's words", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    const endpoint = yield* fake()
    endpoint.grantEmail.current = "beta@example.test"
    const { open, file } = yield* store(endpoint)
    const { prompter, said } = yield* owner(["wrong-code", "good-code"])
    expect(yield* run(open(), Option.some("beta"), prompter, endpoint.endpoint)).toBe(0)
    const lines = yield* said
    expect(lines.some((line) => line.startsWith("The sign-in failed: the token endpoint answered 400") && line.includes("Invalid authorization code"))).toBe(true)
    expect(lines).toContain("Signed in beta@example.test (beta).")
    const written = Option.getOrThrow(Option.fromNullishOr(decodeStoredOAuth(yield* file("beta"))))
    expect(written.signedInAt).toBe(NOW)
    expect(endpoint.live.has(written.refresh)).toBe(true)
    quiet(lines, endpoint.secrets)
  }))

it.scoped.layer(Platform)("with nothing to sign in, it says so and lists every account's state", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    const endpoint = yield* fake()
    const { open } = yield* store(endpoint)
    const { prompter: first } = yield* owner(["good-code"])
    expect(yield* run(open(), Option.none(), first, endpoint.endpoint)).toBe(0)
    const { prompter, said } = yield* owner([])
    expect(yield* run(open(), Option.none(), prompter, endpoint.endpoint)).toBe(0)
    const lines = yield* said
    expect(lines[0]).toBe("No store account needs a sign-in.")
    expect(lines.slice(1)).toEqual([
      "  alpha@example.test  (alpha)  signed in 2027-01-15T08:00:00Z  expires 2027-01-15T16:00:00Z",
      "  beta@example.test  (beta)  signed in 1970-01-01T00:00:00Z  expires 2027-01-15T16:00:00Z",
    ])
    quiet(lines, endpoint.secrets)
  }))

it.scoped.layer(Platform)("on a store that holds no account, a bare run says to name one and exits 0", () =>
  Effect.gen(function* () {
    const endpoint = yield* fake()
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dir = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "pool-signin-empty-" }), "pool-auth")
    const { prompter, said } = yield* owner([])
    expect(yield* run(new StoreSource({ dir, tokenURL: endpoint.endpoint.tokenURL, process: storeProcess() }), Option.none(), prompter, endpoint.endpoint)).toBe(0)
    expect(yield* said).toEqual(["This store holds no account: name one, bun cmd/pool/signin.ts <label> --email <address>"])
    expect(endpoint.calls()).toBe(0)
  }))

// Logins are tied to emails: a label is never signed in blind, a grant must name the account the label is for, and
// one account lives under one label.

/** A clean store (no account yet), and its slot files. */
const cleanStore = Effect.fn("cleanStore")(function* (endpoint: Fake) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "pool-signin-clean-" }), "pool-auth")
  const open = () => new StoreSource({ dir, tokenURL: endpoint.endpoint.tokenURL, now: () => NOW, process: storeProcess() })
  const exists = (label: string) => fs.exists(path.join(dir, ".slots", "anthropic", label))
  return { dir, open, exists }
})

it.scoped.layer(Platform)("on a clean store, a label with no --email is refused before any sign-in, and nothing is written", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    const endpoint = yield* fake()
    const { open, exists } = yield* cleanStore(endpoint)
    const { prompter, said } = yield* owner(["good-code"])
    expect(yield* run(open(), Option.some("alpha"), prompter, endpoint.endpoint)).toBe(1)
    expect(yield* said).toEqual(["Not signed in: alpha records no email. Name its account: bun cmd/pool/signin.ts alpha --email <address>"])
    expect(endpoint.calls()).toBe(0)
    expect(yield* exists("alpha")).toBe(false)
  }))

it.scoped.layer(Platform)("on a clean store, --email signs in only that account: another one is refused and offered again; the named one is written", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    const endpoint = yield* fake()
    endpoint.grantEmail.current = "someone-else@example.test"
    const { open, exists } = yield* cleanStore(endpoint)
    const { prompter, said } = yield* owner(["good-code"])
    expect(yield* run(open(), Option.some("alpha"), prompter, endpoint.endpoint, Option.some("alpha@example.test"))).toBe(0)
    expect(yield* said).toContain("Wrong account: alpha is alpha@example.test, but someone-else@example.test signed in. Nothing was written; sign in as alpha@example.test.")
    expect(yield* exists("alpha")).toBe(false)
    endpoint.grantEmail.current = "alpha@example.test"
    const { prompter: again, said: saidAgain } = yield* owner(["good-code"])
    expect(yield* run(open(), Option.some("alpha"), again, endpoint.endpoint, Option.some("alpha@example.test"))).toBe(0)
    expect(yield* saidAgain).toContain("Signed in alpha@example.test (alpha).")
    expect((yield* open().accounts).map((account) => Option.getOrNull(account.email))).toEqual(["alpha@example.test"])
  }))

it.scoped.layer(Platform)("a grant that names no account is refused when an email was expected", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    const endpoint = yield* fake()
    endpoint.grantEmail.current = ""
    const { open, exists } = yield* cleanStore(endpoint)
    const { prompter, said } = yield* owner(["good-code"])
    expect(yield* run(open(), Option.some("alpha"), prompter, endpoint.endpoint, Option.some("alpha@example.test"))).toBe(1)
    expect(yield* said).toContain("Not written: the grant named no account, so it cannot be told to be alpha@example.test.")
    expect(yield* exists("alpha")).toBe(false)
  }))

it.scoped.layer(Platform)("an account another label holds is refused under a new label, naming the label that holds it", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    const endpoint = yield* fake()
    endpoint.grantEmail.current = "beta@example.test"
    const { open, file } = yield* store(endpoint)
    const before = yield* file("beta")
    const { prompter, said } = yield* owner(["good-code"])
    expect(yield* run(open(), Option.some("gamma"), prompter, endpoint.endpoint, Option.some("Beta@example.test"))).toBe(1)
    expect(yield* said).toContain("Not written: beta@example.test is already held by the label beta; one account lives under one label. Sign in to beta instead.")
    expect((yield* open().accounts).map((account) => account.label)).toEqual(["alpha", "beta"])
    expect(yield* file("beta")).toBe(before)
  }))

it.scoped.layer(Platform)("--email naming another account than the label records is refused before any sign-in", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    const endpoint = yield* fake()
    const { open } = yield* store(endpoint)
    const calls = endpoint.calls()
    const { prompter, said } = yield* owner(["good-code"])
    expect(yield* run(open(), Option.some("beta"), prompter, endpoint.endpoint, Option.some("alpha@example.test"))).toBe(1)
    expect(yield* said).toEqual(["Not signed in: beta is beta@example.test, not alpha@example.test. Sign alpha@example.test in under another label."])
    expect(endpoint.calls()).toBe(calls)
  }))

it.scoped.layer(Platform)("the listing marks a label whose email is not recorded with what to do", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    const endpoint = yield* fake()
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const { dir, open } = yield* store(endpoint)
    yield* fs.writeFileString(
      path.join(dir, ".slots", "anthropic", "gamma"),
      `{"_tag":"Oauth","type":"oauth","access":"fake-access-gamma","refresh":"fake-refresh-gamma","expires":${NOW + 8 * HOUR},"metadata":{"owner":"gent"},"signedInAt":1}`,
    )
    const { prompter: first } = yield* owner(["good-code"])
    expect(yield* run(open(), Option.none(), first, endpoint.endpoint)).toBe(0)
    const { prompter, said } = yield* owner([])
    expect(yield* run(open(), Option.none(), prompter, endpoint.endpoint)).toBe(0)
    expect(yield* said).toContain(
      "  gamma  EMAIL NOT RECORDED: sign in again with bun cmd/pool/signin.ts gamma --email <address>  signed in 1970-01-01T00:00:00Z  expires 2027-01-15T16:00:00Z",
    )
  }))

it.effect("--email takes an address and a Claude label", () =>
  Effect.sync(() => {
    expect(Option.map(argsOf(["alpha", "--email", "alpha@example.test"]), (args) => Option.getOrNull(args.email))).toEqual(Option.some("alpha@example.test"))
    expect(Option.isNone(argsOf(["--email", "alpha@example.test"]))).toBe(true)
    expect(Option.isNone(argsOf(["alpha", "--email"]))).toBe(true)
    expect(Option.isNone(argsOf(["agy:main", "--email", "alpha@example.test"]))).toBe(true)
  }))

// Never an exchange without a written slot: over every state a store's folder can be found in, a sign-in either
// writes the slot with exactly one exchange, or is refused before any URL with no exchange and exit 1. A write that
// fails after the exchange (the folder changed meanwhile) exits 1 with its reason.

/** A store state: what is on disk under a scratch `root`, and the store folder the sign-in is given. */
type StoreState = readonly [name: string, outcome: Outcome, make: (root: string) => Effect.Effect<string, unknown, FileSystem.FileSystem>]

/** What a sign-in into a state ends as, and its words. */
interface Outcome {
  readonly says: string
  readonly ends: { readonly code: number; readonly exchanges: number; readonly written: boolean }
}
const writes: Outcome = { says: "writes the slot with one exchange", ends: { code: 0, exchanges: 1, written: true } }
const refused: Outcome = { says: "is refused before any URL, with no exchange", ends: { code: 1, exchanges: 0, written: false } }

const STORE_STATES: ReadonlyArray<StoreState> = [
  ["a missing store folder", writes, (root) => Effect.succeed(`${root}/pool-auth`)],
  ["an empty store folder", writes, (root) => Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.as(fs.makeDirectory(`${root}/pool-auth`), `${root}/pool-auth`))],
  ["a store folder holding only .locks", writes, (root) => Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.as(fs.makeDirectory(`${root}/pool-auth/.locks`, { recursive: true }), `${root}/pool-auth`))],
  ["a store folder of mode 0500", refused, (root) => Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.as(fs.makeDirectory(`${root}/pool-auth`).pipe(Effect.andThen(fs.chmod(`${root}/pool-auth`, 0o500))), `${root}/pool-auth`))],
  ["a store folder of mode 0500 holding .locks", refused, (root) => Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.as(fs.makeDirectory(`${root}/pool-auth/.locks`, { recursive: true }).pipe(Effect.andThen(fs.chmod(`${root}/pool-auth`, 0o500))), `${root}/pool-auth`))],
  ["a slot folder of mode 0500", refused, (root) => Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.as(fs.makeDirectory(`${root}/pool-auth/.slots/anthropic`, { recursive: true }).pipe(Effect.andThen(fs.chmod(`${root}/pool-auth/.slots/anthropic`, 0o500))), `${root}/pool-auth`))],
  ["a file where the store folder should be", refused, (root) => Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.as(fs.writeFileString(`${root}/pool-auth`, ""), `${root}/pool-auth`))],
  ["a file where the slots folder should be", refused, (root) => Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.as(fs.makeDirectory(`${root}/pool-auth`).pipe(Effect.andThen(fs.writeFileString(`${root}/pool-auth/.slots`, ""))), `${root}/pool-auth`))],
  ["a missing parent that cannot be made", refused, (root) => Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.as(fs.makeDirectory(`${root}/locked`).pipe(Effect.andThen(fs.chmod(`${root}/locked`, 0o500))), `${root}/locked/sub/pool-auth`))],
]

/** Every folder under `root` made writable again, so the scratch folder can be removed. */
const unlock = (root: string): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* Effect.ignore(fs.chmod(root, 0o700))
    const entries = yield* fs.readDirectory(root, { recursive: true }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    for (const entry of entries) yield* Effect.ignore(fs.chmod(`${root}/${entry}`, 0o700))
  })

for (const [name, outcome, make] of STORE_STATES)
  it.scoped.layer(Platform)(`into ${name}, a sign-in ${outcome.says}`, () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW)
      const endpoint = yield* fake()
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "pool-signin-state-" })
      yield* Effect.addFinalizer(() => unlock(root))
      const dir = yield* make(root)
      const { prompter, said } = yield* owner(["good-code"])
      const code = yield* run(new StoreSource({ dir, tokenURL: endpoint.endpoint.tokenURL, now: () => NOW, process: storeProcess() }), Option.some("alpha"), prompter, endpoint.endpoint, Option.some("alpha@example.test"))
      const lines = yield* said
      const written = yield* fs.exists(`${dir}/.slots/anthropic/alpha`).pipe(Effect.orElseSucceed(() => false))
      // The property: never an exchange without a written slot.
      expect({ code, exchanges: endpoint.calls(), written }).toEqual(outcome.ends)
      if (outcome === refused) {
        expect(lines.some((line) => line.startsWith("https://"))).toBe(false)
        expect(lines.some((line) => line.startsWith("Not signed in: the login store") && line.includes(root))).toBe(true)
      }
    }))

it.scoped.layer(Platform)("a slot write that fails after the exchange exits 1 with its reason", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW)
    const endpoint = yield* fake()
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "pool-signin-late-" })
    yield* Effect.addFinalizer(() => unlock(root))
    const dir = `${root}/pool-auth`
    endpoint.beforeGrant.current = Effect.orDie(fs.chmod(`${dir}/.slots/anthropic`, 0o500))
    const { prompter, said } = yield* owner(["good-code"])
    expect(yield* run(new StoreSource({ dir, tokenURL: endpoint.endpoint.tokenURL, now: () => NOW, process: storeProcess() }), Option.some("alpha"), prompter, endpoint.endpoint, Option.some("alpha@example.test"))).toBe(1)
    expect(endpoint.calls()).toBe(1)
    expect((yield* said).some((line) => line.startsWith('Not written: The store account "alpha" signed in but its file could not be written (EACCES'))).toBe(true)
  }))

// The command itself, as the owner runs it: its standard input an open pipe that never ends, or a pseudo-terminal
// (`script`) on such a pipe. Each run must exit 0 on its own: a run that sits 5 s after its last line counts as hung.

/** How the command's input reaches it. */
type Wire = "pipe" | "pty"

/** How long a run may last in all, and how long it may sit silent before it counts as hung (deadlines, not timings). */
const RUN_LIMIT_MS = 30_000
const SILENT_LIMIT_MS = 5_000

const quoted = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`

/**
 * The command line for `args` on `wire`. On a pty it runs under `script` (the BSD form on the Mac, util-linux's
 * elsewhere), fed by `cat` (BSD `script` cannot read the socket a spawned process's input is), and prints
 * `EXIT <code>` from inside the pty once the command has exited: `cat` waits on the open input for good.
 */
const commandLine = Effect.fn("commandLine")(function* (wire: Wire, args: ReadonlyArray<string>) {
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const file = yield* path.fromFileUrl(new URL("./signin.ts", import.meta.url))
  const direct = ["bun", file, ...args]
  if (wire === "pipe") return direct
  const inner = `${direct.map(quoted).join(" ")}; echo EXIT $?`
  const bsd = yield* spawner.exitCode(ChildProcess.make("script", ["-q", "/dev/null", "true"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", forceKillAfter: "1 second" }))
  const pty = Option.match(Option.liftPredicate(Number(bsd), (code) => code === 0), {
    onNone: () => `script -qec ${quoted(inner)} /dev/null`,
    onSome: () => `script -q /dev/null sh -c ${quoted(inner)}`,
  })
  return ["sh", "-c", `cat | ${pty}`]
})

/**
 * Run the command on `wire` with `args`; `answer` is what to type after a printed line, if anything. Its lines, its exit
 * code: -1 when it outran RUN_LIMIT_MS or sat SILENT_LIMIT_MS without a line and without exiting.
 */
const runCommand = Effect.fn("runCommand")(function* (wire: Wire, args: ReadonlyArray<string>, answer: (line: string) => Option.Option<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const [bin = "bun", ...rest] = yield* commandLine(wire, args)
  const typed = yield* Queue.unbounded<string>()
  const input = Stream.fromQueue(typed).pipe(Stream.encodeText)
  const handle = yield* spawner.spawn(ChildProcess.make(bin, rest, { stdin: input, stderr: "ignore", forceKillAfter: "1 second" }))
  const lines = yield* Ref.make<ReadonlyArray<string>>([])
  const seen = yield* Ref.make(0)
  const exited = yield* Deferred.make<number>()
  yield* handle.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((raw) =>
      Effect.gen(function* () {
        const line = raw.replaceAll("\r", "")
        const code = Option.map(Option.fromNullishOr(/^EXIT (\d+)$/.exec(line)), (match) => Number(match[1]))
        if (Option.isSome(code)) return yield* Deferred.succeed(exited, code.value)
        yield* Ref.update(lines, (all) => [...all, line])
        yield* Ref.update(seen, (count) => count + 1)
        yield* Option.match(answer(line), { onNone: () => Effect.void, onSome: (text) => Queue.offer(typed, text) })
      }),
    ),
    Effect.forkScoped,
  )
  // Hung: a whole SILENT_LIMIT_MS passed with no new line and no exit.
  const hung = (before: number): Effect.Effect<number> =>
    Effect.flatMap(Effect.andThen(Effect.sleep(SILENT_LIMIT_MS), Ref.get(seen)), (now) =>
      Option.match(Option.liftPredicate(now, (count) => count > before), { onNone: () => Effect.succeed(-1), onSome: hung }))
  const code = yield* Effect.raceFirst(Deferred.await(exited), Effect.map(handle.exitCode, Number)).pipe(
    Effect.raceFirst(hung(0)),
    Effect.timeoutOrElse({ duration: RUN_LIMIT_MS, orElse: () => Effect.succeed(-1) }),
  )
  return { lines: yield* Ref.get(lines), code }
})

/** The state of the authorize URL in `line`, when it is one. */
const stateIn = (line: string) =>
  Option.flatMap(Option.liftPredicate(line, (text) => text.startsWith("https://")), (url) => Option.fromNullishOr(new URL(url).searchParams.get("state")))

/**
 * agy as the command reaches it in a test: the fake agy (scenarios/fake-agy.ts, which keeps its sign-in as a marker in
 * its HOME and asks a signed-out one for the code as agy does), and a scratch parent for the logins' homes.
 */
const agyIn = Effect.fn("agyIn")(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const logins = yield* fs.makeTempDirectoryScoped({ prefix: "pool-signin-agy-" })
  const fakeAgy = yield* path.fromFileUrl(new URL("../../scenarios/fake-agy.ts", import.meta.url))
  const signedIn = (label: string) => fs.exists(path.join(logins, label, ".gemini", "antigravity-cli", "fake-agy-signed-in"))
  return { logins, args: ["--agy-dir", logins, "--agy", `bun ${fakeAgy}`], signedIn, home: (label: string) => path.join(logins, label) }
})

/** The answer to agy's sign-in URL: `code`, typed after the line that prints it. */
const agyCode = (code: string) => (line: string) => Option.map(Option.liftPredicate(line, (text) => text.startsWith("https://accounts.example.invalid/")), () => `${code}\n`)

for (const wire of ["pipe", "pty"] satisfies ReadonlyArray<Wire>) {
  it.scopedLive.layer(Platform)(`on an open ${wire}, on a store with no account, it says to name one and exits 0 at once`, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "pool-signin-" })
      const agy = yield* agyIn()
      const ran = yield* runCommand(wire, ["--dir", dir, ...agy.args], () => Option.none())
      expect(ran.lines).toContain("This store holds no account: name one, bun cmd/pool/signin.ts <label> --email <address>")
      expect(ran.lines).toContain("No agy login needs a sign-in.")
      expect(ran.code).toBe(0)
    }), hangGuard("process-fixture"))

  it.scopedLive.layer(Platform)(`on an open ${wire}, agy:<label> makes the login's home, shows agy's URL and hands agy the pasted code`, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const agy = yield* agyIn()
      const ran = yield* runCommand(wire, ["agy:main", ...agy.args], agyCode("good-code"))
      expect(ran.lines).toContain("https://accounts.example.invalid/o/oauth2/auth?state=fake-state")
      expect(ran.lines).toContain("Signed in agy login main.")
      expect(ran.code).toBe(0)
      expect(yield* agy.signedIn("main")).toBe(true)
      expect(((yield* fs.stat(agy.home("main"))).mode & 0o777).toString(8)).toBe("700")
    }), hangGuard("process-fixture"))

  it.scopedLive.layer(Platform)(`on an open ${wire}, a bare run lists the agy logins that need a sign-in beside the store's and signs them in`, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "pool-signin-" })
      const agy = yield* agyIn()
      yield* fs.makeDirectory(agy.home("work"), { mode: 0o700 })
      const ran = yield* runCommand(wire, ["--dir", dir, ...agy.args], agyCode("good-code"))
      expect(ran.lines).toContain("This store holds no account: name one, bun cmd/pool/signin.ts <label> --email <address>")
      expect(ran.lines).toContain("agy logins that need a sign-in (1):")
      expect(ran.lines).toContain("  agy:work")
      expect(ran.lines).toContain("Signed in agy login work.")
      expect(ran.code).toBe(0)
      expect(yield* agy.signedIn("work")).toBe(true)
    }), hangGuard("process-fixture"))

  it.scopedLive.layer(Platform)(`on an open ${wire}, --sign-out agy:<label> runs agy's /logout and leaves the home`, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const agy = yield* agyIn()
      yield* fs.makeDirectory(agy.home("main"), { mode: 0o700 })
      yield* fs.makeDirectory(`${agy.home("main")}/.gemini/antigravity-cli`, { recursive: true })
      yield* fs.writeFileString(`${agy.home("main")}/.gemini/antigravity-cli/fake-agy-signed-in`, "")
      const ran = yield* runCommand(wire, ["--sign-out", "agy:main", ...agy.args], () => Option.none())
      expect(ran.lines).toContain("Signed out agy login main; its home stays.")
      expect(ran.code).toBe(0)
      expect(yield* agy.signedIn("main")).toBe(false)
      expect(yield* fs.exists(agy.home("main"))).toBe(true)
    }), hangGuard("process-fixture"))

  it.scopedLive.layer(Platform)(`on an open ${wire}, a pasted code signs the refused account in and it exits 0 at once`, () =>
    Effect.gen(function* () {
      const endpoint = yield* fake()
      const { dir, file } = yield* store(endpoint)
      const agy = yield* agyIn()
      const ran = yield* runCommand(wire, ["--dir", dir, "--token-url", endpoint.endpoint.tokenURL, ...agy.args], (line) =>
        Option.map(stateIn(line), (state) => `good-code#${state}\n`),
      )
      expect(ran.lines).toContain("Signed in alpha@example.test (alpha).")
      expect(ran.code).toBe(0)
      const written = Option.getOrThrow(Option.fromNullishOr(decodeStoredOAuth(yield* file("alpha"))))
      expect(endpoint.live.has(written.refresh)).toBe(true)
      quiet(ran.lines, endpoint.secrets)
    }), hangGuard("process-fixture"))
}

it.scopedLive.layer(Platform)("on a pty, Ctrl+C skips the account and it exits 0 at once", () =>
  Effect.gen(function* () {
    const endpoint = yield* fake()
    const { dir } = yield* store(endpoint)
    const ran = yield* runCommand("pty", ["beta", "--dir", dir, "--token-url", endpoint.endpoint.tokenURL], (line) =>
      Option.map(stateIn(line), () => "\u0003"),
    )
    expect(ran.lines.some((line) => line.endsWith("Skipped beta@example.test."))).toBe(true)
    expect(ran.code).toBe(0)
  }), hangGuard("process-fixture"))
