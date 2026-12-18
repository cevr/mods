import { Array as Arr, Option, Record as Rec } from "effect";

/**
 * The user's session environment on Linux: the two names a process needs to reach the user's systemd
 * manager (`systemd-run --user`, `busctl --user`). A login session sets them; a process cron
 * started has neither, and everything it starts inherits that, so one OpenCode service that came up
 * from cron (the wakes' OS job starts it when none runs) and restarts itself on every install (the
 * update's hand-off) stays without them for good, and every job it starts with them. With linger on,
 * `/run/user/<uid>` and its bus socket exist with no login, so the names can be given back from
 * what is there: `XDG_RUNTIME_DIR` when the directory exists, `DBUS_SESSION_BUS_ADDRESS` when its
 * `bus` socket does. A name already set is never changed; off Linux nothing is added.
 */
export const SESSION_NAMES = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"] as const;

/** An environment as a process holds it: a name is set or absent. */
export type Env = Readonly<Partial<Record<string, string>>>;

/** What the heal reads of the host: its platform, the user's id (on Linux), and which of `runtimePaths` exist. */
export interface SessionHost {
  readonly platform: string;
  readonly uid: Option.Option<number>;
  readonly present: ReadonlyArray<string>;
}

/** The names to add to an environment, and the log line that says which were added, or why not. */
export interface SessionHeal {
  readonly added: Readonly<Record<string, string>>;
  readonly said: string;
}

/** Each session name, the path that must exist for it, and its value then: the user's runtime directory, and its bus socket. */
const wantedOf = (uid: number) => [
  { name: SESSION_NAMES[0], path: `/run/user/${uid}`, value: `/run/user/${uid}` },
  { name: SESSION_NAMES[1], path: `/run/user/${uid}/bus`, value: `unix:path=/run/user/${uid}/bus` },
];

/** The user's runtime directory and its bus socket. */
export const runtimePaths = (uid: number): ReadonlyArray<string> =>
  wantedOf(uid).map((wanted) => wanted.path);

/** The real user id in a `/proc/<pid>/status` text (its `Uid:` line); none when it has none. */
export const uidOf = (status: string): Option.Option<number> =>
  Option.flatMap(
    Arr.findFirst(status.split("\n"), (line) => line.startsWith("Uid:")),
    (line) =>
      Option.liftPredicate(
        Number(line.slice("Uid:".length).trim().split(/\s+/)[0]),
        Number.isInteger,
      ),
  );

/** One name's part of the heal: added with its value, or left out and why. */
const healOne = (env: Env, host: SessionHost, wanted: ReturnType<typeof wantedOf>[number]) => {
  if (Rec.has(env, wanted.name))
    return { name: wanted.name, added: Option.none<string>(), said: `${wanted.name} already set` };
  if (!host.present.includes(wanted.path))
    return {
      name: wanted.name,
      added: Option.none<string>(),
      said: `${wanted.name} not added: ${wanted.path} is absent`,
    };
  return { name: wanted.name, added: Option.some(wanted.value), said: `added ${wanted.name}` };
};

/** The names `env` lacks for the user's session, from what the host has, and the line that says so. */
export const sessionHeal = (env: Env, host: SessionHost): SessionHeal => {
  if (host.platform !== "linux")
    return { added: {}, said: `session environment: nothing added on ${host.platform}` };
  return Option.match(host.uid, {
    onNone: () => ({ added: {}, said: "session environment: nothing added: no user id" }),
    onSome: (uid) => {
      const each = wantedOf(uid).map((wanted) => healOne(env, host, wanted));
      return {
        added: Object.fromEntries(
          each.flatMap((one) =>
            Option.toArray(Option.map(one.added, (value) => [one.name, value] as const)),
          ),
        ),
        said: `session environment: ${each.map((one) => one.said).join("; ")}`,
      };
    },
  });
};

/** `env` with the session's names it lacks (`sessionHeal`). */
export const withSession = (env: Env, host: SessionHost) => ({
  ...env,
  ...sessionHeal(env, host).added,
});

/** A process's environment from its `/proc/<pid>/environ` text: NUL-separated `NAME=value` entries. */
export const environOf = (text: string): Record<string, string> =>
  Object.fromEntries(
    text
      .split("\0")
      .filter((entry) => entry.includes("="))
      .map(
        (entry) =>
          [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)] as const,
      ),
  );

/** How a running process's environment stands: `ok`, or the session names it lacks. */
export const describeSession = (env: Env): string => {
  const missing = SESSION_NAMES.filter((name) =>
    Option.isNone(Option.filter(Rec.get(env, name), (value) => value !== "")),
  );
  if (missing.length === 0) return "ok";
  return `missing ${missing.join(", ")}`;
};
