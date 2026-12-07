// agy's own command line in a login's home, on the fake agy (scenarios/fake-agy.ts), which keeps its sign-in in
// its HOME as agy does and asks a signed-out home for the code the way agy does.
import { describe, expect } from "bun:test"
import { Context, Effect, FileSystem, Layer, Option, Path, Ref } from "effect"
import { platformTest } from "../../../sim-tui/effect-test.ts"
import { hangGuard } from "../../../tests/hang-guard.ts"
import { readFakeAgyLog } from "../../../scenarios/fake-agy-log.ts"
import { AgyCli, ModelsRead, SignInEnd } from "../service.ts"
import * as ProcessCli from "./cli.ts"

describe("agy's command line in a login's home", () => {
  platformTest(
    "every agy it starts (usage, sign-in, models, sign-out) keeps the login's sign-in in a file in its home, never in a keychain",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "agy-login-" })
      const log = path.join(home, "..", `${path.basename(home)}-fake-agy.log`)
      yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(log, { force: true })))
      const fake = yield* path.fromFileUrl(new URL("../../../scenarios/fake-agy.ts", import.meta.url))
      const cli = Context.get(yield* Layer.build(ProcessCli.layer(["env", `FAKE_AGY_LOG=${log}`, "bun", fake])), AgyCli)

      expect((yield* cli.usage(home))._tag).toBe("SignedOut")
      expect(yield* cli.models(home)).toEqual(ModelsRead.cases.SignedOut.make({}))
      expect(Option.isNone(yield* cli.signedInAt(home))).toBe(true)
      expect(yield* cli.signIn(home, () => Effect.succeed(Option.some("good-code")))).toEqual(SignInEnd.cases.SignedIn.make({}))
      // The sign-in leaves its mark, which a server holding a worker for the login looks at (no agy runs for it).
      expect(Option.isSome(yield* cli.signedInAt(home))).toBe(true)
      expect(yield* cli.models(home)).toEqual(ModelsRead.cases.Listed.make({ models: ["gemini-fake", "gemini-4-neon-high", "gemini-4-hydrogen-high"] }))
      expect(yield* cli.signOut(home)).toBe(true)
      const starts = readFakeAgyLog(yield* fs.readFileString(log))
      expect(starts.length).toBeGreaterThanOrEqual(5)
      expect(starts.map((start) => start.tokens)).toEqual(starts.map(() => "file"))
    }),
    hangGuard("process-fixture"),
  )

  platformTest(
    "a home with no sign-in reads as needing one; the code pasted signs it in, /usage then reads, and /logout signs it out",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "agy-login-" })
      const fake = yield* path.fromFileUrl(new URL("../../../scenarios/fake-agy.ts", import.meta.url))
      const cli = Context.get(yield* Layer.build(ProcessCli.layer(["bun", fake])), AgyCli)
      const shown = yield* Ref.make<ReadonlyArray<string>>([])
      const paste = (code: string) => (url: string) => Effect.as(Ref.update(shown, (all) => [...all, url]), Option.some(code))

      expect((yield* cli.usage(home))._tag).toBe("SignedOut")
      expect(yield* cli.signIn(home, paste("wrong-code"))).toEqual(SignInEnd.cases.Failed.make({ why: "error: authentication failed or timed out" }))
      expect(yield* cli.signIn(home, paste("good-code"))).toEqual(SignInEnd.cases.SignedIn.make({}))
      expect(yield* Ref.get(shown)).toEqual(["https://accounts.example.invalid/o/oauth2/auth?state=fake-state", "https://accounts.example.invalid/o/oauth2/auth?state=fake-state"])
      const read = yield* cli.usage(home)
      expect(read._tag === "Read" && read.windows.map((window) => window.span)).toEqual(["weekly", "5h", "weekly"])
      expect(yield* cli.signIn(home, paste("good-code"))).toEqual(SignInEnd.cases.AlreadySignedIn.make({}))
      expect(yield* cli.signOut(home)).toBe(true)
      expect((yield* cli.usage(home))._tag).toBe("SignedOut")
    }),
    hangGuard("process-fixture"),
  )

  platformTest(
    "a login's usage is read with `agy usage --json` (an agy whose print mode will not answer /usage); an agy without the subcommand is not read: not set up, with why",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "agy-login-" })
      // Signed in: the fake keeps its sign-in as a marker in the home's gemini dir.
      yield* fs.makeDirectory(path.join(home, ".gemini", "antigravity-cli"), { recursive: true })
      yield* fs.writeFileString(path.join(home, ".gemini", "antigravity-cli", "fake-agy-signed-in"), "")
      const fake = yield* path.fromFileUrl(new URL("../../../scenarios/fake-agy.ts", import.meta.url))
      const cli = Context.get(yield* Layer.build(ProcessCli.layer(["env", "FAKE_AGY_NO_PRINT_USAGE=1", "bun", fake])), AgyCli)
      const read = yield* cli.usage(home)
      expect(read._tag === "Read" && read.windows.map((window) => [window.group, window.span, Math.round(window.used * 100)])).toEqual([
        ["Gemini Models", "weekly", 3],
        ["Gemini Models", "5h", 8],
        ["Claude and GPT models", "weekly", 100],
      ])
      const old = Context.get(yield* Layer.build(ProcessCli.layer(["env", "FAKE_AGY_OLD=1", "bun", fake])), AgyCli)
      const unread = yield* old.usage(home)
      // Not read, with why: an agy that old is not set up for the plugin (its words say so), never a 0% reading.
      expect(unread._tag).toBe("Unavailable")
      expect(unread._tag === "Unavailable" && unread.why).toContain("agy usage --json")
    }),
    hangGuard("process-fixture"),
  )

  platformTest(
    "a rejection or a sign-out that is not stderr's last line (a hint line after it, or before it) still reads as not set up, or as needing a sign-in",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "agy-login-" })
      const fake = yield* path.fromFileUrl(new URL("../../../scenarios/fake-agy.ts", import.meta.url))
      const read = (env: ReadonlyArray<string>) => Effect.flatMap(Layer.build(ProcessCli.layer(["env", ...env, "bun", fake])), (built) => Context.get(built, AgyCli).usage(home))
      for (const hint of ["after", "before"]) {
        const old = yield* read(["FAKE_AGY_OLD=1", `FAKE_AGY_HINT=${hint}`])
        expect(old._tag === "Unavailable" && old.why).toContain("update agy (1.5.22 or later has it): Error: unknown flag: --json")
        expect((yield* read(["FAKE_AGY_NO_PRINT_USAGE=1", `FAKE_AGY_HINT=${hint}`]))._tag).toBe("SignedOut")
      }
    }),
    hangGuard("process-fixture"),
  )

  platformTest(
    "a signed-out login's `agy usage --json` (exit 1, nothing on stdout, \"Please sign in to view account usage\") reads as needing a sign-in",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "agy-login-" })
      const fake = yield* path.fromFileUrl(new URL("../../../scenarios/fake-agy.ts", import.meta.url))
      const cli = Context.get(yield* Layer.build(ProcessCli.layer(["env", "FAKE_AGY_NO_PRINT_USAGE=1", "bun", fake])), AgyCli)
      expect((yield* cli.usage(home))._tag).toBe("SignedOut")
    }),
    hangGuard("process-fixture"),
  )

  platformTest(
    "when agy stops waiting for the code, the sign-in ends failed at once rather than waiting on the owner",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "agy-login-" })
      const fake = yield* path.fromFileUrl(new URL("../../../scenarios/fake-agy.ts", import.meta.url))
      const cli = Context.get(yield* Layer.build(ProcessCli.layer(["env", "FAKE_AGY_CODE_WAIT_MS=300", "bun", fake])), AgyCli)
      expect(yield* cli.signIn(home, () => Effect.never)).toEqual(SignInEnd.cases.Failed.make({ why: "agy stopped waiting for the code (it waits 60 s)" }))
    }),
    hangGuard("process-fixture"),
  )
})
