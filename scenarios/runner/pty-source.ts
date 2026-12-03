// `bun scenarios/runner/pty-source.ts <fork checkout>`: prints the path of the opencode-pty helper that checkout's build
// embeds for this host (its packages/cli/script/opencode-pty.ts), so the pair cache keeps that file beside the build
// (scenarios/runner/pair.ts): a server given it (OPENCODE_PTY_BIN) runs the cached file instead of writing its
// embedded copy into its own home, a new executable macOS would check.
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Console, Effect, Match, Option, Schema } from "effect"
import { Argument, Command } from "effect/cli"

/** The resolver's answer, as far as this reads it. */
const Found = Schema.UndefinedOr(Schema.Struct({ source: Schema.String }))
const Resolver = Schema.Struct({ resolveOpencodePty: Schema.Any })

/** The target the fork's build makes for this host: glibc on Linux, as its build defaults. */
const target = Match.value(process.platform).pipe(
  Match.when("linux", () => ({ platform: "linux", arch: process.arch, libc: "glibc" })),
  Match.orElse((platform) => ({ platform, arch: process.arch })),
)

const command = Command.make("pty-source", { checkout: Argument.String("checkout") }, ({ checkout }) =>
  Effect.gen(function* () {
    const module = yield* Effect.promise(() => import(`${checkout}/packages/cli/script/opencode-pty.ts`)).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Resolver)))
    const found = yield* Effect.promise(() => module.resolveOpencodePty(target)).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Found)))
    yield* Console.log(Option.getOrElse(Option.map(Option.fromNullishOr(found), (each) => each.source), () => ""))
  }),
)

if (import.meta.main) BunRuntime.runMain(Command.run(command, { version: "1.0.0" }).pipe(Effect.provide(BunServices.layer)))
