// agy's own command line in one login's home (agy's HOME): its usage (`agy usage
// --json`), its sign-in and its `/logout`. agy keeps the sign-in in a file in that home (loginEnv); nothing
// here reads, moves or prints a token. On a home with no sign-in, `agy usage
// --json` says "Please sign in to view account usage" and exits 1: the usage
// read takes that as "needs a sign-in". Print mode there prints
// "Authentication required", a URL, and a prompt for the code. The sign-in runs agy on a terminal of its own (agy reads the
// code from a terminal only), shows the URL to the owner and hands agy the
// code they paste. Each agy runs in a process group of its own, ended with its
// scope, under a time bound.
import { Array as Arr, Deferred, Duration, Effect, Fiber, FileSystem, Layer, Match, Option, Path, Queue, Ref, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { readUsage, type Window } from "../logins.ts"
import { AgyCli, ModelsRead, SignInEnd, UsageRead } from "../service.ts"
import { masked } from "./agents.ts"
import { loginEnv } from "../home.ts"

/**
 * How long a usage read may take in all. `agy usage` takes no time bound of its own (its help lists only --json and
 * --output-format; measured, agy 1.5.22), so this one is the read's bound.
 */
export const USAGE_TIMEOUT = Duration.seconds(45)
/** How long agy may take to print its sign-in URL, and to take the code once given. */
export const SIGN_IN_STEP_TIMEOUT = Duration.seconds(60)

/** What print mode (the sign-in's command) says of a home with no sign-in, as it asks for the code (agy 1.5.21). */
const SIGNED_OUT = /authentication required/i
/**
 * What `agy usage --json` says of a home with no sign-in: exit 1, nothing on stdout, and on stderr "Error: Please sign
 * in to view account usage. Launch the CLI without arguments to sign in." (measured, agy 1.5.22, an empty HOME). The
 * read meets only the subcommand, so print mode's words are left to the sign-in.
 */
const USAGE_SIGNED_OUT = /please sign in to view account usage/i
/** What `agy models` says of a home with no sign-in (measured, agy 1.5.21: "Error: Please sign in to view available
 * models." and exit 1); print mode's words are the usage read's. */
const MODELS_SIGNED_OUT = /please sign in to view available models|authentication required/i
/** The file a sign-in made here leaves in the login's home, so a server holding a worker for it reads it again at once. */
export const SIGNED_IN_MARK = ".agy-signed-in"
/** A model id as agy names its models (`gemini-4-neon-high`, `claude-opus-5-5`). */
const MODEL_ID = /\b(?:gemini|claude|gpt)-[a-z0-9][a-z0-9.@-]*/g
/** What a command line says when it does not know a flag or command it was given: an agy older than the plugin. */
const REJECTED = /unknown (flag|command|option|shorthand)|flag provided but not defined|unrecognized (option|argument|arguments)|invalid (flag|option)/i
/** What a failed usage read's own words may say, only ever mapped to a closed class (never shown): rate limiting and network trouble. */
const USAGE_RATE_LIMITED = /\b(?:429|rate[- ]?limit(?:ed)?|too many requests|quota exceeded)\b/i
const USAGE_NETWORK = /\b(?:fetch failed|network|econn[a-z]*|enotfound|etimedout|eai_again|socket hang up|connection (?:refused|reset))\b/i
/** The one line that says what went wrong: the first that starts with "Error", else the last non-empty one (ModelsRead's words). */
const errorLine = (errs: ReadonlyArray<string>) => {
  const said = errs.filter((line) => line !== "")
  return Option.orElse(Arr.findFirst(said, (line) => /^error\b/i.test(line)), () => Arr.last(said))
}
const URL_LINE = /^\s*(https:\/\/\S+)\s*$/

const Status = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ status: Schema.String })))

/** agy's command, its arguments after `args`, run with `home` as its HOME and its working directory. */
const command = (argv: ReadonlyArray<string>, home: string, args: ReadonlyArray<string>, stdin: ChildProcess.CommandInput) =>
  ChildProcess.make(argv.slice(0, 1).join(""), [...argv.slice(1), ...args], {
    cwd: home,
    env: loginEnv(home),
    extendEnv: true,
    detached: true,
    stdin,
    forceKillAfter: "3 seconds",
  })

/**
 * The shell line that ties a one-shot agy (a usage read, the models list, a sign-out) to the life of the process that
 * started it, whatever way that process ends. The child's stdin is a pipe whose only write end the server holds (its
 * spawn opens it close-on-exec, so no other child has it); the line runs agy with stdin from /dev/null and watches the
 * pipe. When the server ends, by its own teardown or by SIGKILL with no finalizer at all, the kernel closes that write
 * end, the watch reads end of file, and it ends the whole process group (agy's own children too): SIGTERM, then
 * SIGKILL 3 s later. When agy ends first, the watch is ended and agy's exit code is the line's. An agy not on the PATH
 * exits 127 and says so (MISSING_AGY); the read takes that as agy not running.
 */
export const LEASH = [
  'command -v "$1" >/dev/null 2>&1 || { echo "agy is not on this host: $1" >&2; exit 127; }',
  "exec 3<&0",
  '"$@" </dev/null 3<&- &',
  "agy=$!",
  "( trap '' TERM; while read -r _ <&3; do :; done; kill -TERM -$$; sleep 3; kill -KILL -$$ ) >/dev/null 2>&1 &",
  "watch=$!",
  "exec 3<&-",
  'wait "$agy"',
  "code=$?",
  'kill -KILL "$watch" 2>/dev/null',
  'exit "$code"',
].join("\n")

/** What the leash says (exit 127) of an agy it cannot find. */
const MISSING_AGY = /^agy is not on this host: /m

/** `command`, tied to the server's life (LEASH): agy runs under `sh`, watching a pipe the server holds. */
const leashed = (argv: ReadonlyArray<string>, home: string, args: ReadonlyArray<string>) =>
  command(["/bin/sh", "-c", LEASH, "agy-leash", ...argv], home, args, "pipe")

const quoted = (word: string) => `'${word.replaceAll("'", "'\\''")}'`

/**
 * The shell line that runs `words` on a terminal of its own, its echo off. agy reads the sign-in code from a
 * terminal only (measured, agy 1.5.21: on a pipe it says "Run 'agy' to log in" and stops), and with the echo off
 * the code never shows in its output. `cat` feeds the terminal: BSD `script` cannot read a socket.
 */
const ptyLine = (words: ReadonlyArray<string>, bsd: boolean) => {
  const inner = `stty -echo; exec ${words.map(quoted).join(" ")}`
  if (bsd) return `cat | script -q /dev/null sh -c ${quoted(inner)}`
  return `cat | script -qec ${quoted(inner)} /dev/null`
}

/** The command a login's usage is read with (agy 1.5.22): it needs no terminal and prints what `readUsage` reads. */
export const USAGE_ARGS = ["usage", "--json"] as const

/** How many of stderr's lines a usage read keeps (the first ones), each cut to 200 characters. */
const KEPT_ERR_LINES = 40

/**
 * A usage read that gave no windows, classified from all of stderr the read kept and the exit code into a closed
 * failure class: an agy that does not know the subcommand is older than the plugin (not set up here); an exit 0 with
 * no readable windows is a malformed answer; else rate-limited, network, or a plain non-zero exit. Never 0%, and
 * never a word of agy's own output.
 */
const unread = (code: number, out: string, errs: ReadonlyArray<string>): UsageRead => {
  if (code === 127 && errs.some((line) => MISSING_AGY.test(line))) return UsageRead.cases.Unavailable.make({ failure: "unavailable" })
  const text = `${out}\n${errs.join("\n")}`
  if (code !== 0 && REJECTED.test(text)) return UsageRead.cases.Unavailable.make({ failure: "unavailable" })
  if (code === 0) return UsageRead.cases.NotRead.make({ failure: "malformed-answer" })
  if (USAGE_RATE_LIMITED.test(text)) return UsageRead.cases.NotRead.make({ failure: "rate-limited" })
  if (USAGE_NETWORK.test(text)) return UsageRead.cases.NotRead.make({ failure: "network" })
  return UsageRead.cases.NotRead.make({ failure: "exit-nonzero" })
}

/** What a finished `agy usage --json` run came to: its windows, a sign-in it needs, or a closed failure class. Never agy's own words. */
export const usageOf = (code: number, out: string, errs: ReadonlyArray<string>): UsageRead =>
  Match.value(errs.some((line) => USAGE_SIGNED_OUT.test(line))).pipe(
    Match.when(true, () => UsageRead.cases.SignedOut.make({})),
    Match.orElse(() =>
      Option.match(readUsage(out), {
        onSome: (windows: ReadonlyArray<Window>) => UsageRead.cases.Read.make({ windows }),
        onNone: () => unread(code, out, errs),
      }),
    ),
  )

/** The lines a stream of agy's output carries. */
const lines = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.splitLines)

export const layer = (argv: ReadonlyArray<string>) =>
  Layer.effect(
    AgyCli,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const mark = (home: string) => path.join(home, SIGNED_IN_MARK)

      const usage = (home: string): Effect.Effect<UsageRead> =>
        Effect.scoped(
          Effect.gen(function* () {
            const agy = yield* spawner.spawn(leashed(argv, home, USAGE_ARGS))
            const signedOut = yield* Deferred.make<UsageRead>()
            const errs = yield* Ref.make<ReadonlyArray<string>>([])
            const errors = yield* lines(agy.stderr).pipe(
              Stream.runForEach((line) =>
                Effect.andThen(
                  Ref.update(errs, (kept) => Arr.take(Arr.append(kept, masked(line).trim().slice(0, 200)), KEPT_ERR_LINES)),
                  Effect.when(Deferred.succeed(signedOut, UsageRead.cases.SignedOut.make({})), Effect.succeed(USAGE_SIGNED_OUT.test(line))),
                ),
              ),
              Effect.ignore,
              Effect.forkScoped,
            )
            const answered = Effect.gen(function* () {
              const out = yield* agy.stdout.pipe(Stream.decodeText(), Stream.mkString)
              const code = Number(yield* agy.exitCode)
              yield* Fiber.await(errors)
              const err = yield* Ref.get(errs)
              return usageOf(code, out, err)
            })
            return yield* Effect.raceFirst(answered, Deferred.await(signedOut))
          }),
        ).pipe(
          Effect.timeoutOrElse({ duration: USAGE_TIMEOUT, orElse: () => Effect.succeed(UsageRead.cases.NotRead.make({ failure: "timeout" })) }),
          // It did not start: no agy on this host (or none at the path the options give).
          Effect.catch(() => Effect.succeed(UsageRead.cases.Unavailable.make({ failure: "unavailable" }))),
        )


      // Whether `script` is the BSD one (the Mac's) or util-linux's (Linux), asked once.
      const bsdScript = yield* Effect.cached(
        spawner
          .exitCode(ChildProcess.make("script", ["-q", "/dev/null", "true"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", forceKillAfter: "1 second" }))
          .pipe(
            Effect.map((code) => Number(code) === 0),
            Effect.orElseSucceed(() => false),
          ),
      )

      const signIn = (home: string, ask: (url: string) => Effect.Effect<Option.Option<string>>): Effect.Effect<SignInEnd> =>
        Effect.scoped(
          Effect.gen(function* () {
            const input = yield* Queue.unbounded<string>()
            // The sign-in's command is print mode's /usage, which asks a signed-out home for the code and ends with a
            // status line (measured, agy 1.5.21); usage itself is read with the subcommand, never on a terminal.
            const words = ptyLine([...argv, "-p", "/usage", "--output-format", "json"], yield* bsdScript)
            const agy = yield* spawner.spawn(command(["sh"], home, ["-c", words], Stream.fromQueue(input).pipe(Stream.encodeText)))
            const url = yield* Deferred.make<string>()
            const status = yield* Deferred.make<string>()
            const asked = yield* Ref.make(false)
            const lastErr = yield* Ref.make("")
            const given = yield* Ref.make("")
            yield* Stream.merge(lines(agy.stdout), lines(agy.stderr)).pipe(
              Stream.runForEach((raw) =>
                Effect.gen(function* () {
                  const line = raw.replaceAll("\r", "")
                  if (SIGNED_OUT.test(line)) yield* Ref.set(asked, true)
                  const answer = Option.map(Status(line.trim()), (said) => said.status)
                  if (Option.isSome(answer)) return yield* Deferred.succeed(status, answer.value)
                  const link = Option.flatMap(Option.fromNullishOr(URL_LINE.exec(line)), (match) => Option.fromNullishOr(match[1]))
                  if (Option.isSome(link) && (yield* Ref.get(asked))) return yield* Deferred.succeed(url, link.value)
                  // Neither the URL nor the code (should the terminal show it) is ever kept as a failure's words.
                  const code = yield* Ref.get(given)
                  if (Option.isNone(link) && line.trim() !== "" && (code === "" || !line.includes(code))) yield* Ref.set(lastErr, masked(line).trim().slice(0, 200))
                }),
              ),
              Effect.ignore,
              Effect.forkScoped,
            )
            // agy has ended (its exit, or the status line it ends with): none.
            const ended = <A>() => Effect.raceFirst(Effect.asVoid(agy.exitCode), Effect.asVoid(Deferred.await(status))).pipe(Effect.ignore, Effect.as(Option.none<A>()))
            const failed = (fallback: string) =>
              Effect.map(Ref.get(lastErr), (said) => SignInEnd.cases.Failed.make({ why: Option.getOrElse(Option.liftPredicate(said, (text) => text !== ""), () => fallback) }))
            const finalStatus = Deferred.await(status).pipe(
              Effect.map(Option.some),
              Effect.raceFirst(Effect.as(Effect.ignore(agy.exitCode), Option.none<string>())),
              Effect.timeoutOrElse({ duration: SIGN_IN_STEP_TIMEOUT, orElse: () => Effect.succeed(Option.none<string>()) }),
            )
            const link = yield* Effect.raceFirst(Effect.map(Deferred.await(url), Option.some), ended<string>()).pipe(
              Effect.timeoutOrElse({ duration: SIGN_IN_STEP_TIMEOUT, orElse: () => Effect.succeed(Option.none<string>()) }),
            )
            if (Option.isNone(link)) {
              if (Option.contains(yield* finalStatus, "SUCCESS")) return SignInEnd.cases.AlreadySignedIn.make({})
              return yield* failed("agy printed no sign-in URL")
            }
            // agy waits 60 s for the code, then gives up: a code typed after that would go to nobody.
            const answer = yield* Effect.raceFirst(Effect.map(ask(link.value), Option.some), ended<Option.Option<string>>())
            if (Option.isNone(answer)) return SignInEnd.cases.Failed.make({ why: "agy stopped waiting for the code (it waits 60 s)" })
            const code = Option.filter(Option.map(answer.value, (text) => text.trim()), (text) => text !== "")
            if (Option.isNone(code)) return SignInEnd.cases.Skipped.make({})
            yield* Ref.set(given, code.value)
            yield* Queue.offer(input, `${code.value}\n`)
            if (Option.contains(yield* finalStatus, "SUCCESS")) {
              // The server that holds a worker for this login sees the mark at its next look (signedInAt).
              yield* fs.writeFileString(mark(home), "").pipe(Effect.ignore)
              return SignInEnd.cases.SignedIn.make({})
            }
            return yield* failed("agy did not take the code")
          }),
        ).pipe(Effect.catch((error) => Effect.succeed(SignInEnd.cases.Failed.make({ why: `agy did not run: ${masked(String(error))}` }))))

      const signOut = (home: string): Effect.Effect<boolean> =>
        Effect.scoped(
          Effect.gen(function* () {
            const agy = yield* spawner.spawn(leashed(argv, home, ["-p", "/logout", "--output-format", "json"]))
            yield* agy.stdout.pipe(Stream.runDrain, Effect.forkScoped)
            yield* agy.stderr.pipe(Stream.runDrain, Effect.forkScoped)
            return Number(yield* agy.exitCode) === 0
          }),
        ).pipe(
          Effect.timeoutOrElse({ duration: USAGE_TIMEOUT, orElse: () => Effect.succeed(false) }),
          Effect.orElseSucceed(() => false),
        )

      // `agy models` lists the account's models (it needs a sign-in, measured, agy 1.5.21: signed out it says so and
      // exits 1); their ids are read from its lines, whatever the table around them. A read that says nothing is one
      // line of why: agy not on this host, one too old, a sign-in it needs, or no answer in time.
      const models = (home: string): Effect.Effect<ModelsRead> =>
        Effect.scoped(
          Effect.gen(function* () {
            const agy = yield* spawner.spawn(leashed(argv, home, ["models"]))
            const errs = yield* Ref.make<ReadonlyArray<string>>([])
            const errors = yield* lines(agy.stderr).pipe(
              Stream.runForEach((line) => Ref.update(errs, (kept) => Arr.take(Arr.append(kept, masked(line).trim().slice(0, 200)), KEPT_ERR_LINES))),
              Effect.ignore,
              Effect.forkScoped,
            )
            const out = yield* agy.stdout.pipe(Stream.decodeText(), Stream.mkString)
            const code = Number(yield* agy.exitCode)
            yield* Fiber.await(errors)
            const err = yield* Ref.get(errs)
            const ids = [...new Set(out.match(MODEL_ID) ?? [])]
            if (code === 127 && err.some((line) => MISSING_AGY.test(line))) return ModelsRead.cases.Unavailable.make({ why: `agy did not run: ${err.join(" ")}` })
            if (code !== 0 && MODELS_SIGNED_OUT.test(`${out}\n${err.join("\n")}`)) return ModelsRead.cases.SignedOut.make({})
            if (code !== 0 && ids.length === 0)
              return ModelsRead.cases.Unavailable.make({
                why: Option.getOrElse(errorLine(err), () => Option.getOrElse(Option.liftPredicate(masked(out).trim().slice(0, 200), (text) => text !== ""), () => `agy models exited ${code} with nothing readable`)),
              })
            return ModelsRead.cases.Listed.make({ models: ids })
          }),
        ).pipe(
          Effect.timeoutOrElse({
            duration: USAGE_TIMEOUT,
            orElse: () => Effect.succeed(ModelsRead.cases.Unavailable.make({ why: `agy models did not answer in ${Duration.format(USAGE_TIMEOUT)}` })),
          }),
          Effect.catch((error) => Effect.succeed(ModelsRead.cases.Unavailable.make({ why: `agy did not run: ${masked(String(error))}` }))),
        )

      const signedInAt = (home: string): Effect.Effect<Option.Option<number>> =>
        fs.stat(mark(home)).pipe(
          Effect.map((info) => Option.map(info.mtime, (at) => at.getTime())),
          Effect.orElseSucceed(() => Option.none<number>()),
        )

      return AgyCli.of({ usage, signIn, signOut, models, signedInAt })
    }),
  )
