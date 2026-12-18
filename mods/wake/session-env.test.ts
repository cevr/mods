import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import {
  describeSession,
  environOf,
  sessionHeal,
  type SessionHost,
  uidOf,
  withSession,
} from "./session-env.ts";

const linux = (present: ReadonlyArray<string>): SessionHost => ({
  platform: "linux",
  uid: Option.some(1000),
  present,
});
const LINGER = linux(["/run/user/1000", "/run/user/1000/bus"]);

describe("the session environment", () => {
  test("a cron environment gets both names from the user's runtime directory", () => {
    const heal = sessionHeal({ HOME: "/home/me", PATH: "/usr/bin" }, LINGER);
    expect(heal.added).toEqual({
      XDG_RUNTIME_DIR: "/run/user/1000",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    });
    expect(heal.said).toBe(
      "session environment: added XDG_RUNTIME_DIR; added DBUS_SESSION_BUS_ADDRESS",
    );
  });

  test("a name already set is never changed", () => {
    const env = {
      XDG_RUNTIME_DIR: "/elsewhere",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/elsewhere/bus",
    };
    expect(withSession(env, LINGER)).toEqual(env);
    expect(sessionHeal(env, LINGER).said).toBe(
      "session environment: XDG_RUNTIME_DIR already set; DBUS_SESSION_BUS_ADDRESS already set",
    );
    expect(withSession({ XDG_RUNTIME_DIR: "/elsewhere" }, LINGER)).toEqual({
      XDG_RUNTIME_DIR: "/elsewhere",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    });
  });

  test("no runtime directory: nothing is added, and the line says why", () => {
    const heal = sessionHeal({}, linux([]));
    expect(heal.added).toEqual({});
    expect(heal.said).toBe(
      "session environment: XDG_RUNTIME_DIR not added: /run/user/1000 is absent; DBUS_SESSION_BUS_ADDRESS not added: /run/user/1000/bus is absent",
    );
  });

  test("a directory with no bus socket gets the directory alone", () => {
    expect(sessionHeal({}, linux(["/run/user/1000"])).added).toEqual({
      XDG_RUNTIME_DIR: "/run/user/1000",
    });
  });

  test("macOS, or no user id: nothing is added", () => {
    expect(
      sessionHeal(
        {},
        {
          platform: "darwin",
          uid: Option.some(501),
          present: ["/run/user/501", "/run/user/501/bus"],
        },
      ),
    ).toEqual({ added: {}, said: "session environment: nothing added on darwin" });
    expect(sessionHeal({}, { ...LINGER, uid: Option.none() })).toEqual({
      added: {},
      said: "session environment: nothing added: no user id",
    });
  });

  test("the user id reads from a process's status", () => {
    expect(uidOf("Name:\tbun\nUid:\t1000\t1000\t1000\t1000\nGid:\t1000\n")).toEqual(
      Option.some(1000),
    );
    expect(uidOf("Name:\tbun\n")).toEqual(Option.none());
  });

  test("a running process's environment reads ok or names what it lacks", () => {
    expect(
      describeSession(
        environOf(
          "HOME=/home/me\0XDG_RUNTIME_DIR=/run/user/1000\0DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus\0",
        ),
      ),
    ).toBe("ok");
    expect(describeSession(environOf("HOME=/home/me\0PATH=/usr/bin:/bin\0"))).toBe(
      "missing XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS",
    );
    expect(environOf("A=b=c\0")).toEqual({ A: "b=c" });
  });
});
