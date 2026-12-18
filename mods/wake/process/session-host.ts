import { Effect, FileSystem, Option } from "effect";
import { runtimePaths, type SessionHost, uidOf } from "../session-env.ts";

/**
 * This process's host for the session heal (`session-env.ts`): off Linux its platform alone; on Linux the
 * real user id from `/proc/self/status` and which of its runtime directory and bus socket exist.
 */
export const sessionHost = (
  platform: string,
): Effect.Effect<SessionHost, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    if (platform !== "linux") return { platform, uid: Option.none(), present: [] };
    const fs = yield* FileSystem.FileSystem;
    const uid = Option.flatMap(
      yield* fs.readFileString("/proc/self/status").pipe(Effect.option),
      uidOf,
    );
    const paths = Option.match(uid, { onNone: () => [], onSome: runtimePaths });
    const present = yield* Effect.filter(paths, (path) =>
      fs.exists(path).pipe(Effect.orElseSucceed(() => false)),
    );
    return { platform, uid, present };
  });
