// The pool's sign-in command on a scratch login store with made-up slots, against a fake token endpoint that trades
// a pasted code for a grant naming an account and rotates refresh tokens (a spent one answers 400). The owner's
// answers are scripted: each pasted code carries the state of the URL the command printed. Every token is a fake.
// @reads all
// @reads-reason computed read at mods/pool/anthropic/store/store.ts: the store reads its slot files in the test's scratch store
import { expect } from "bun:test"
import { Deferred, Effect, FileSystem, Option, Path, Queue, Ref, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { it } from "effect-bun-test"
import { decodeStoredOAuth } from "@dotfiles/opencode-pool/anthropic/store/store"
import { hangGuard } from "../../tests/hang-guard.ts"
import { fake, Platform, quiet, store } from "./anthropic/signin.fixture.ts"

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
