// agy's own command line in one login's home (agy's HOME): its `/usage`, its
// sign-in and its `/logout`. agy keeps the sign-in in that home itself; nothing
// here reads, moves or prints a token. A home with no sign-in makes agy print
// "Authentication required", a URL, and a prompt for the code. The usage read
// takes that as "needs a sign-in" and ends agy at once (agy would otherwise
// wait a minute). The sign-in shows the URL to the owner and hands agy the
// code they paste. Each agy runs in a process group of its own, ended with its
// scope, under a time bound.
import { type Cause, Deferred, Duration, Effect, Fiber, Layer, Option, Queue, Ref, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { readUsage, type Window } from "../logins.ts"
import { AgyCli, SignInEnd, UsageRead } from "../service.ts"
import { masked } from "./agents.ts"

/** How long a usage read may take in all. */
export const USAGE_TIMEOUT = Duration.seconds(45)
/** How long agy may take to print its sign-in URL, and to take the code once given. */
export const SIGN_IN_STEP_TIMEOUT = Duration.seconds(60)

const SIGNED_OUT = /authentication required/i
const URL_LINE = /^\s*(https:\/\/\S+)\s*$/

const Status = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ status: Schema.String })))

/** agy's command, its arguments after `args`, run with `home` as its HOME and its working directory. */
const command = (argv: ReadonlyArray<string>, home: string, args: ReadonlyArray<string>, stdin: ChildProcess.CommandInput) =>
  ChildProcess.make(argv.slice(0, 1).join(""), [...argv.slice(1), ...args], {
    cwd: home,
    env: { HOME: home, AGY_CLI_DISABLE_AUTO_UPDATE: "1" },
    extendEnv: true,
    detached: true,
    stdin,
    forceKillAfter: "3 seconds",
  })

/** The lines a stream of agy's output carries. */
const lines = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.splitLines)

export const layer = (argv: ReadonlyArray<string>) =>
  Layer.effect(
    AgyCli,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

      const usage = (home: string): Effect.Effect<UsageRead> =>
        Effect.scoped(
          Effect.gen(function* () {
            const agy = yield* spawner.spawn(command(argv, home, ["-p", "/usage", "--output-format", "json", "--print-timeout", "30s"], "ignore"))
            const signedOut = yield* Deferred.make<UsageRead>()
            const lastErr = yield* Ref.make("")
            yield* lines(agy.stderr).pipe(
              Stream.runForEach((line) =>
                Effect.andThen(
                  Ref.set(lastErr, masked(line).trim().slice(0, 200)),
                  Effect.when(Deferred.succeed(signedOut, UsageRead.cases.SignedOut.make({})), Effect.succeed(SIGNED_OUT.test(line))),
                ),
              ),
              Effect.ignore,
              Effect.forkScoped,
            )
            const answered = Effect.gen(function* () {
              const out = yield* agy.stdout.pipe(Stream.decodeText(), Stream.mkString)
              yield* agy.exitCode
              return Option.match(readUsage(out), {
                onSome: (windows: ReadonlyArray<Window>) => UsageRead.cases.Read.make({ windows }),
                onNone: () =>
                  UsageRead.cases.NotRead.make({ why: Option.getOrElse(Option.liftPredicate(masked(out).trim().slice(0, 200), (text) => text !== ""), () => "agy's /usage answered nothing readable") }),
              })
            })
            return yield* Effect.raceFirst(answered, Deferred.await(signedOut))
          }),
        ).pipe(
          Effect.timeoutOrElse({ duration: USAGE_TIMEOUT, orElse: () => Effect.succeed(UsageRead.cases.NotRead.make({ why: "agy's /usage did not answer in time" })) }),
          Effect.catch((error) => Effect.succeed(UsageRead.cases.NotRead.make({ why: `agy did not run: ${masked(String(error))}` }))),
        )

      const signIn = (home: string, ask: (url: string) => Effect.Effect<Option.Option<string>>): Effect.Effect<SignInEnd> =>
        Effect.scoped(
          Effect.gen(function* () {
            const input = yield* Queue.unbounded<string, Cause.Done>()
            const agy = yield* spawner.spawn(command(argv, home, ["-p", "/usage", "--output-format", "json"], Stream.fromQueue(input).pipe(Stream.encodeText)))
            const url = yield* Deferred.make<string>()
            const asked = yield* Ref.make(false)
            const lastErr = yield* Ref.make("")
            yield* lines(agy.stderr).pipe(
              Stream.runForEach((line) =>
                Effect.gen(function* () {
                  if (SIGNED_OUT.test(line)) yield* Ref.set(asked, true)
                  const link = Option.flatMap(Option.fromNullishOr(URL_LINE.exec(line)), (match) => Option.fromNullishOr(match[1]))
                  if (Option.isSome(link) && (yield* Ref.get(asked))) return yield* Deferred.succeed(url, link.value)
                  // The URL is never kept as a failure's words: only agy's other lines are.
                  if (Option.isNone(link)) yield* Ref.set(lastErr, masked(line).trim().slice(0, 200))
                }),
              ),
              Effect.ignore,
              Effect.forkScoped,
            )
            const out = yield* agy.stdout.pipe(Stream.decodeText(), Stream.mkString, Effect.forkScoped)
            const exited = Effect.map(agy.exitCode, () => Option.none<string>())
            const link = yield* Effect.raceFirst(Effect.map(Deferred.await(url), Option.some), exited).pipe(
              Effect.timeoutOrElse({ duration: SIGN_IN_STEP_TIMEOUT, orElse: () => Effect.succeed(Option.none<string>()) }),
            )
            if (Option.isNone(link)) {
              const said = yield* Fiber.join(out).pipe(Effect.orElseSucceed(() => ""), Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeed("") }))
              const ok = Option.exists(Status(said), (answer) => answer.status === "SUCCESS")
              if (ok) return SignInEnd.cases.AlreadySignedIn.make({})
              return SignInEnd.cases.Failed.make({ why: Option.getOrElse(Option.liftPredicate(yield* Ref.get(lastErr), (text) => text !== ""), () => "agy printed no sign-in URL") })
            }
            // agy waits 60 s for the code, then gives up: a code typed after that would go to nobody.
            const gone = Effect.map(agy.exitCode, () => Option.none<Option.Option<string>>())
            const given = yield* Effect.raceFirst(Effect.map(ask(link.value), Option.some), gone)
            if (Option.isNone(given)) return SignInEnd.cases.Failed.make({ why: "agy stopped waiting for the code (it waits 60 s)" })
            const code = Option.filter(given.value, (text) => text.trim() !== "")
            if (Option.isNone(code)) return SignInEnd.cases.Skipped.make({})
            yield* Queue.offer(input, `${code.value.trim()}\n`)
            // The code is all agy is given: its input ends, so it never waits on more.
            yield* Queue.end(input)
            const said = yield* Fiber.join(out).pipe(
              Effect.orElseSucceed(() => ""),
              Effect.timeoutOrElse({ duration: SIGN_IN_STEP_TIMEOUT, orElse: () => Effect.succeed("") }),
            )
            if (Option.exists(Status(said), (answer) => answer.status === "SUCCESS")) return SignInEnd.cases.SignedIn.make({})
            return SignInEnd.cases.Failed.make({ why: Option.getOrElse(Option.liftPredicate(yield* Ref.get(lastErr), (text) => text !== ""), () => "agy did not take the code") })
          }),
        ).pipe(Effect.catch((error) => Effect.succeed(SignInEnd.cases.Failed.make({ why: `agy did not run: ${masked(String(error))}` }))))

      const signOut = (home: string): Effect.Effect<boolean> =>
        Effect.scoped(
          Effect.gen(function* () {
            const agy = yield* spawner.spawn(command(argv, home, ["-p", "/logout", "--output-format", "json"], "ignore"))
            yield* agy.stdout.pipe(Stream.runDrain, Effect.forkScoped)
            yield* agy.stderr.pipe(Stream.runDrain, Effect.forkScoped)
            return Number(yield* agy.exitCode) === 0
          }),
        ).pipe(
          Effect.timeoutOrElse({ duration: USAGE_TIMEOUT, orElse: () => Effect.succeed(false) }),
          Effect.orElseSucceed(() => false),
        )

      return AgyCli.of({ usage, signIn, signOut })
    }),
  )
