import { describe, expect, test } from "bun:test";
import { Effect, Option } from "effect";
import { it } from "effect-bun-test";
import { runnerConfigOf } from "./server.ts";

// A server that came up from cron: no session names in its environment.
const CRON = { HOME: "/home/me", PATH: "/usr/bin:/bin", XDG_STATE_HOME: "/home/me/.local/state" };
const LINGER = {
  platform: "linux",
  uid: Option.some(1000),
  present: ["/run/user/1000", "/run/user/1000/bus"],
};

describe("the environment a job runs in", () => {
  it.effect(
    "a runner in a cron environment gives its jobs, and its systemd-run, the user's session names",
    () =>
      Effect.gen(function* () {
        const config = runnerConfigOf({}, CRON, LINGER);
        expect(config.env).toEqual({
          ...CRON,
          XDG_RUNTIME_DIR: "/run/user/1000",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
        });
        // The command that starts a job (`systemd-run --user` on Linux) runs in the same environment.
        const ran = yield* config.exec(["/usr/bin/env"]);
        expect(ran.stdout.split("\n")).toEqual(
          expect.arrayContaining([
            "XDG_RUNTIME_DIR=/run/user/1000",
            "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus",
            "HOME=/home/me",
          ]),
        );
      }),
  );

  test("names the runner already has are never changed, and off Linux nothing is added", () => {
    const session = {
      ...CRON,
      XDG_RUNTIME_DIR: "/run/user/77",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/77/bus",
    };
    expect(runnerConfigOf({}, session, LINGER).env).toEqual(session);
    expect(runnerConfigOf({}, CRON, { ...LINGER, platform: "darwin" }).env).toEqual(CRON);
  });
});
