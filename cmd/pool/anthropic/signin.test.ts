// The pool's sign-in command on a scratch login store with made-up slots, against a fake token endpoint that trades
// a pasted code for a grant naming an account and rotates refresh tokens (a spent one answers 400). The owner's
// answers are scripted: each pasted code carries the state of the URL the command printed. Every token is a fake.
// @reads all
// @reads-reason computed read at mods/pool/anthropic/store/store.ts: the store reads its slot files in the test's scratch store
import { expect } from "bun:test"
import { Effect, FileSystem, Option, Path, Ref } from "effect"
import { TestClock } from "effect/testing"
import { it } from "effect-bun-test"
import { decodeStoredOAuth, StoreSource, storeProcess } from "@dotfiles/opencode-pool/anthropic/store/store"
import { argsOf, type Prompter, run } from "./signin.ts"
import { type Fake, fake, HOUR, NOW, Platform, quiet, store } from "./signin.fixture.ts"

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
