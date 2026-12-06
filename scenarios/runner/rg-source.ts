// `bun scenarios/runner/rg-source.ts <fork checkout>`: prints the path of the ripgrep that checkout's build embeds for this
// host (its packages/cli/script/ripgrep.ts, upstream #66856), so the pair cache keeps that file beside the build
// (scenarios/runner/pair.ts) and every server finds it on its PATH (server.ts `prepare`): with no rg on PATH the build
// copies its embedded one into the server's home, a new executable macOS would check. Asked after the compile, which
// fetched it into the checkout's cache, so the answer is that file. Empty for a checkout whose build embeds none.
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Boolean as Bool, Console, Effect, FileSystem, Option, Schema } from "effect"
import { Argument, Command } from "effect/cli"

/** The resolver's answer, as far as this reads it. */
const Found = Schema.UndefinedOr(Schema.Struct({ path: Schema.String }))
const Resolver = Schema.Struct({ resolveRipgrep: Schema.Any })

const command = Command.make("rg-source", { checkout: Argument.String("checkout") }, ({ checkout }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const script = `${checkout}/packages/cli/script/ripgrep.ts`
    const embeds = yield* fs.exists(script).pipe(Effect.orElseSucceed(() => false))
    const found = yield* Bool.match(embeds, {
      onTrue: () =>
        Effect.promise(() => import(script)).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Resolver)),
          Effect.flatMap((module) => Effect.promise(() => module.resolveRipgrep({ os: process.platform, arch: process.arch }))),
          Effect.flatMap(Schema.decodeUnknownEffect(Found)),
          Effect.map(Option.fromNullishOr),
        ),
      onFalse: () => Effect.succeed(Option.none<{ readonly path: string }>()),
    })
    yield* Console.log(Option.getOrElse(Option.map(found, (each) => each.path), () => ""))
  }),
)

if (import.meta.main) BunRuntime.runMain(Command.run(command, { version: "1.0.0" }).pipe(Effect.provide(BunServices.layer)))
