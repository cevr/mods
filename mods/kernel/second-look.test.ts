// Law (wait-without-polling 2): a second look ends the turn. (looks so far, new output?, running?) -> answer | end-turn.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { after, decide, LOOK_WINDOW_MS, lookOf, makeLooks, pollEndsText, POLL_ENDS, pollOf, seenOf, TURN_ENDS, turnEndsText, type Look, type Sight } from "./second-look.ts"

const sight = (over: Partial<Sight> = {}): Sight => ({ at: 10_000, turn: 1, running: true, fresh: false, ...over })
const first: Look = { at: 0, turn: 1 }
const none = Option.none<Look>()

describe("a look at a session's own running work", () => {
  test("a first look answers as today", () => {
    expect(decide(none, sight())).toBe("answer")
  })

  test("a second look with nothing new, in the same turn or within the window, ends the turn", () => {
    expect(decide(Option.some(first), sight())).toBe("end-turn")
    // The same turn, past the window.
    expect(decide(Option.some(first), sight({ at: 10 * LOOK_WINDOW_MS }))).toBe("end-turn")
    // A later turn, within the window.
    expect(decide(Option.some(first), sight({ turn: 2, at: LOOK_WINDOW_MS }))).toBe("end-turn")
  })

  test("a look in a later turn past the window, a look with new output, and a look at ended work answer", () => {
    expect(decide(Option.some(first), sight({ turn: 2, at: LOOK_WINDOW_MS + 1 }))).toBe("answer")
    expect(decide(Option.some(first), sight({ fresh: true }))).toBe("answer")
    expect(decide(Option.some(first), sight({ running: false }))).toBe("answer")
    expect(decide(Option.some(first), sight({ running: false, fresh: true }))).toBe("answer")
  })

  test("every combination: only running, nothing new, and a counted earlier look end the turn", () => {
    const priors = [none, Option.some(first), Option.some({ at: 0, turn: 0 })]
    for (const prior of priors)
      for (const running of [true, false])
        for (const fresh of [true, false])
          for (const at of [1, LOOK_WINDOW_MS + 1]) {
            const counted = Option.exists(prior, (look) => look.turn === 1 || at - look.at <= LOOK_WINDOW_MS)
            const ends = running && !fresh && counted
            expect(decide(prior, sight({ running, fresh, at })) === "end-turn", `${String(prior)} running=${running} fresh=${fresh} at=${at}`).toBe(ends)
          }
  })

  test("the look kept: the answered one; the earlier one after an end; none once the work ended", () => {
    expect(after(Option.some(first), sight({ fresh: true }), "answer")).toEqual(Option.some({ at: 10_000, turn: 1 }))
    expect(after(Option.some(first), sight(), "end-turn")).toEqual(Option.some(first))
    expect(Option.isNone(after(Option.some(first), sight({ running: false }), "answer"))).toBe(true)
  })
})

describe("what counts as a look", () => {
  test("a check or wait of one shell that reads on; not a read of an offset or lines, a kill, a run or a list", () => {
    expect(lookOf({ action: "check", id: "sh_1" })).toEqual(Option.some("sh_1"))
    expect(lookOf({ action: "wait", id: "sh_1", ms: 5_000 })).toEqual(Option.some("sh_1"))
    expect(Option.isNone(lookOf({ action: "check", id: "sh_1", offset: 0 }))).toBe(true)
    expect(Option.isNone(lookOf({ action: "wait", id: "sh_1", lines: 20 }))).toBe(true)
    expect(Option.isNone(lookOf({ action: "kill", id: "sh_1" }))).toBe(true)
    expect(Option.isNone(lookOf({ command: "bun test" }))).toBe(true)
    expect(Option.isNone(lookOf({ action: "list" }))).toBe(true)
  })

  test("the handle: running or not, new output or not", () => {
    expect(seenOf({ id: "sh_1", state: "running", output: "" })).toEqual(Option.some({ running: true, fresh: false }))
    expect(seenOf({ id: "sh_1", state: "running", output: "line\n" })).toEqual(Option.some({ running: true, fresh: true }))
    expect(seenOf({ id: "sh_1", state: "exited", output: "" })).toEqual(Option.some({ running: false, fresh: false }))
    expect(Option.isNone(seenOf({ shells: [] }))).toBe(true)
  })
})

describe("a host's looks", () => {
  test("per session and shell; a wake starts a new turn; the window still counts across it", () => {
    const looks = makeLooks()
    const still = { running: true, fresh: false }
    looks.woke("ses_a")
    expect(looks.look("ses_a", "sh_1", still, 0).verdict).toBe("answer")
    // Another shell, and another session, are their own first looks.
    expect(looks.look("ses_a", "sh_2", still, 1).verdict).toBe("answer")
    expect(looks.look("ses_b", "sh_1", still, 1).verdict).toBe("answer")
    expect(looks.look("ses_a", "sh_1", still, 5_000).verdict).toBe("end-turn")
    looks.woke("ses_a")
    expect(looks.look("ses_a", "sh_1", still, 30_000).verdict).toBe("end-turn")
    looks.woke("ses_a")
    expect(looks.look("ses_a", "sh_1", still, LOOK_WINDOW_MS + 1).verdict).toBe("answer")
    looks.forget("ses_a")
    expect(looks.look("ses_a", "sh_2", still, LOOK_WINDOW_MS + 2).verdict).toBe("answer")
  })

  test("the answer names the shell and the look's age, after the terminal words", () => {
    expect(turnEndsText("sh_1", first, 12_000)).toStartWith(`${TURN_ENDS} (sh_1: nothing new since your look 12 s ago)`)
  })
})

describe("a sleep-then-look shell command (law: second look stops sleep polling)", () => {
  const run = (command: string, over: { readonly background?: boolean } = {}) => ({ command, ...over })

  test("sleeping N seconds and then looking (ps, tail, pgrep, cat of a log) is a poll", () => {
    expect(pollOf(run("sleep 30; tail -20 build.log"))).toEqual(Option.some({ seconds: 30 }))
    expect(pollOf(run("sleep 60 && ps aux | grep bun"))).toEqual(Option.some({ seconds: 60 }))
    expect(pollOf(run("sleep 1m; pgrep -f server"))).toEqual(Option.some({ seconds: 60 }))
    expect(pollOf(run("sleep 15\ncat /tmp/out/run.log"))).toEqual(Option.some({ seconds: 15 }))
    expect(pollOf(run("while true; do pgrep -f build || break; sleep 20; done"))).toEqual(Option.some({ seconds: 20 }))
  })

  test("a repeated sleep-then-look ends the turn with a message naming the wake tools", () => {
    const looks = makeLooks()
    looks.woke("ses_a")
    const poll = { seconds: 30 }
    expect(looks.poll("ses_a", poll, 30_000).verdict).toBe("answer")
    const second = looks.poll("ses_a", poll, 61_000)
    expect(second.verdict).toBe("end-turn")
    // A later turn that sleeps and looks again, right after the last poll, is the same loop.
    looks.woke("ses_a")
    expect(looks.poll("ses_a", poll, 95_000).verdict).toBe("end-turn")
    // Another session's first poll answers.
    expect(looks.poll("ses_b", poll, 95_000).verdict).toBe("answer")
    const text = pollEndsText(poll)
    expect(text).toStartWith(POLL_ENDS)
    for (const wake of ["monitor", "job's wait", "end your turn"]) expect(text).toContain(wake)
  })

  test("a later turn's poll past the window after the last one's sleep answers", () => {
    const looks = makeLooks()
    looks.woke("ses_a")
    expect(looks.poll("ses_a", { seconds: 30 }, 0).verdict).toBe("answer")
    looks.woke("ses_a")
    expect(looks.poll("ses_a", { seconds: 30 }, 30_000 + LOOK_WINDOW_MS + 1).verdict).toBe("answer")
  })

  test("not stopped: a sleep inside a test script file", () => {
    expect(Option.isNone(pollOf(run("bun test scenarios/wait.test.ts")))).toBe(true)
    expect(Option.isNone(pollOf(run("sh ./tests/slow.sh; tail -5 out.log")))).toBe(true)
  })

  test("not stopped: a single short backoff under 5 s", () => {
    expect(Option.isNone(pollOf(run("sleep 2; tail -5 server.log")))).toBe(true)
    expect(Option.isNone(pollOf(run("sleep 0.5 && pgrep -f vite")))).toBe(true)
  })

  test("not stopped: an explicitly detached daemon", () => {
    expect(Option.isNone(pollOf(run("nohup bun server.ts > server.log 2>&1 & sleep 10; tail server.log")))).toBe(true)
    expect(Option.isNone(pollOf(run("setsid ./daemon & sleep 8; pgrep daemon")))).toBe(true)
    expect(Option.isNone(pollOf(run("sleep 30; tail build.log", { background: true })))).toBe(true)
  })

  test("not a poll: a sleep with no look, a look with no sleep, a check of a shell", () => {
    expect(Option.isNone(pollOf(run("sleep 30")))).toBe(true)
    expect(Option.isNone(pollOf(run("tail -20 build.log")))).toBe(true)
    expect(Option.isNone(pollOf(run("echo 'sleep 30; tail x' > notes.txt")))).toBe(true)
    expect(Option.isNone(pollOf({ action: "check", id: "sh_1" }))).toBe(true)
  })
})
