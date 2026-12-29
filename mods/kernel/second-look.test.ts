// Law (wait-without-polling 2): a second look ends the turn. (looks so far, new output?, running?) -> answer | end-turn.
import { describe, expect, test } from "bun:test"
import { Array as Arr, Option, type Schema } from "effect"
import {
  after,
  decide,
  FILE_WAIT_REFUSED,
  fileWaitOf,
  LOOK_WINDOW_MS,
  lookOf,
  LOOKS_IN_A_ROW,
  kindOf,
  LOOK_POLL_REFUSED,
  LOOP_REFUSED,
  makeLooks,
  PID_WATCH_REFUSED,
  pollEndsText,
  POLL_ENDS,
  pollOf,
  POLL_REFUSED,
  rowEndsText,
  seenOf,
  SLEEP_REFUSED,
  TURN_ENDS,
  type RunKind,
  turnEndsText,
  type Look,
  type Sight,
} from "./second-look.ts"

const sight = (over: Partial<Sight> = {}): Sight => ({ at: 10_000, turn: 1, running: true, fresh: false, ...over })
const first: Look = { at: 0, turn: 1, row: 1 }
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
    const priors = [none, Option.some(first), Option.some({ at: 0, turn: 0, row: 1 })]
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
    expect(after(Option.some(first), sight({ fresh: true }), "answer")).toEqual(Option.some({ at: 10_000, turn: 1, row: 2 }))
    expect(after(none, sight({ fresh: true }), "answer")).toEqual(Option.some({ at: 10_000, turn: 1, row: 1 }))
    // A look past the window in a later turn starts a new row.
    expect(after(Option.some(first), sight({ fresh: true, turn: 2, at: LOOK_WINDOW_MS + 1 }), "answer")).toEqual(Option.some({ at: LOOK_WINDOW_MS + 1, turn: 2, row: 1 }))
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

describe("a split sleep poll (law: second look catches split sleeps)", () => {
  /** One generated shell call, or a wake that starts a new turn. */
  type Step =
    | { readonly kind: "sleep"; readonly seconds: number }
    | { readonly kind: "short"; readonly seconds: number }
    | { readonly kind: "look" | "real" | "backoff" | "wake" }
  const LOOKS = ["wc -l out.log", "tail -20 build.log", "ps aux", "pgrep -f server", "ls dist", "cat run.log"]
  const REALS = ["bun run build", "git status", "make test"]
  const BACKOFFS = ["sleep 10; bun run build", "until curl -sf localhost:3000; do sleep 2; done", "bun test && sleep 8 && git status"]
  /** A small seeded generator, so a failing sequence is the same on every run. */
  const random = (seed: number) => () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648)
  const stepOf = (next: () => number): Step => {
    const pick = next()
    if (pick < 0.3) return { kind: "sleep", seconds: 5 + Math.floor(next() * 300) }
    if (pick < 0.4) return { kind: "short", seconds: Math.floor(next() * 49) / 10 }
    if (pick < 0.65) return { kind: "look" }
    if (pick < 0.75) return { kind: "real" }
    if (pick < 0.9) return { kind: "backoff" }
    return { kind: "wake" }
  }
  const inputOf = (step: Step, next: () => number) => {
    const one = (list: ReadonlyArray<string>) => list[Math.floor(next() * list.length)]!
    if (step.kind === "sleep" || step.kind === "short") return { command: `sleep ${step.seconds}` }
    if (step.kind === "look") return { command: one(LOOKS) }
    if (step.kind === "real") return { command: one(REALS) }
    return { command: one(BACKOFFS) }
  }
  const windowOf = (seconds: number) => Math.max(LOOK_WINDOW_MS, 2 * seconds * 1_000)

  test("every bare sleep of 5 s or more then a look in the same turn, and every repeated bare sleep, is caught; nothing else is", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const next = random(seed)
      const looks = makeLooks()
      looks.woke("ses_a")
      let turn = 1
      let at = 0
      // The model: the last shell call when it was a bare sleep of 5 s or more.
      let slept = Option.none<{ readonly seconds: number; readonly at: number; readonly turn: number }>()
      for (let index = 0; index < 40; index++) {
        const step = stepOf(next)
        if (step.kind === "wake") {
          looks.woke("ses_a")
          turn++
          at += Math.floor(next() * 400_000)
          continue
        }
        at += 1_000
        if (step.kind === "sleep" || step.kind === "short") at += step.seconds * 1_000
        const caught = Option.filter(
          slept,
          (last) =>
            (step.kind === "look" && last.turn === turn) ||
            (step.kind === "sleep" && (last.turn === turn || at - step.seconds * 1_000 - last.at <= windowOf(Math.max(step.seconds, last.seconds)))),
        )
        const seen = looks.run("ses_a", inputOf(step, next), at)
        expect({ seed, index, step, caught: Option.isSome(seen) }).toEqual({ seed, index, step, caught: Option.isSome(caught) })
        expect(Option.map(seen, ({ poll }) => poll)).toEqual(Option.map(caught, (last) => ({ seconds: last.seconds })))
        slept = Option.none()
        if (step.kind === "sleep") slept = Option.some({ seconds: step.seconds, at, turn })
      }
    }
  })

  test("sh('sleep 150') then sh('wc -l') is a poll; done twice in a turn it ends the turn", () => {
    const looks = makeLooks()
    looks.woke("ses_a")
    expect(Option.isNone(looks.run("ses_a", { command: "sleep 150" }, 150_000))).toBe(true)
    expect(looks.run("ses_a", { command: "wc -l out.log" }, 151_000)).toEqual(Option.some({ poll: { seconds: 150 }, verdict: "answer" }))
    expect(Option.isNone(looks.run("ses_a", { command: "sleep 150" }, 301_000))).toBe(true)
    expect(looks.run("ses_a", { command: "wc -l out.log" }, 302_000)).toEqual(Option.some({ poll: { seconds: 150 }, verdict: "end-turn" }))
  })

  test("not caught: a sleep under 5 s, a real command beside a backoff sleep, a look in a later turn", () => {
    const looks = makeLooks()
    looks.woke("ses_a")
    looks.run("ses_a", { command: "sleep 4" }, 4_000)
    expect(Option.isNone(looks.run("ses_a", { command: "tail server.log" }, 5_000))).toBe(true)
    looks.run("ses_a", { command: "sleep 10; bun run build" }, 20_000)
    expect(Option.isNone(looks.run("ses_a", { command: "ls dist" }, 21_000))).toBe(true)
    looks.run("ses_a", { command: "sleep 30" }, 60_000)
    looks.woke("ses_a")
    expect(Option.isNone(looks.run("ses_a", { command: "tail build.log" }, 61_000))).toBe(true)
  })

  test("the repeat window is the larger of LOOK_WINDOW_MS and twice the sleep", () => {
    const looks = makeLooks()
    looks.woke("ses_a")
    expect(looks.poll("ses_a", { seconds: 150 }, 0).verdict).toBe("answer")
    looks.woke("ses_a")
    // This sleep starts 250 s after the last poll ended: past LOOK_WINDOW_MS, within 2 * 150 s.
    expect(looks.poll("ses_a", { seconds: 150 }, 400_000).verdict).toBe("end-turn")
    looks.woke("ses_a")
    expect(looks.poll("ses_a", { seconds: 150 }, 400_000 + 150_000 + 300_001).verdict).toBe("answer")
  })
})

describe("looks in a row at running work (law: waits without sleep polls)", () => {
  test("the third look in a row at a still-running shell ends the turn though each shows new output; the second answers", () => {
    const looks = makeLooks()
    const noisy = { running: true, fresh: true }
    const verdicts = [0, 20_000, 40_000].map((at) => looks.look("ses_a", "sh_1", noisy, at).verdict)
    expect(verdicts).toEqual(["answer", "answer", "end-turn"])
    expect(LOOKS_IN_A_ROW).toBe(3)
  })

  test("a row is broken by a look past the window in a later turn, and ends with the work", () => {
    const looks = makeLooks()
    const noisy = { running: true, fresh: true }
    looks.look("ses_a", "sh_1", noisy, 0)
    looks.look("ses_a", "sh_1", noisy, 20_000)
    looks.woke("ses_a")
    expect(looks.look("ses_a", "sh_1", noisy, 20_000 + LOOK_WINDOW_MS + 1).verdict).toBe("answer")
    expect(looks.look("ses_a", "sh_1", { running: false, fresh: true }, 100_000).verdict).toBe("answer")
    expect(looks.look("ses_a", "sh_1", noisy, 101_000).verdict).toBe("answer")
  })

  test("the answer names the shell and the row, and says to end the turn and be woken", () => {
    expect(rowEndsText("sh_1")).toStartWith(`${TURN_ENDS} (sh_1: still running at look 3 in a row`)
    expect(rowEndsText("sh_1")).toContain("End your turn now")
  })
})

describe("a foreground wait refused before it sleeps (law: waits without sleep polls)", () => {
  const refusal = (input: { readonly command: string; readonly background?: boolean }) => Option.getOrUndefined(makeLooks().refuse("ses_a", input, 0))

  test("a wait-until loop over a look that sleeps 5 s or more a round is refused at once, naming background, the handle's wait and a monitor", () => {
    const loops = [
      "while ! grep -q '^EXIT' run.log; do sleep 20; done; tail -3 run.log",
      "until grep -q \"CHAIN2-DONE\" chain.out; do sleep 15; done; sh next.sh",
      "while pgrep -f pager-run.ts >/dev/null; do sleep 5; done; echo done",
      "while kill -0 80966 2>/dev/null || kill -0 99010 2>/dev/null; do sleep 20; done; echo done",
      "for i in $(seq 1 18); do grep -q '^EXIT' pilot.log && break; sleep 30; done; grep -c '^ok' pilot.log",
      "until [ -f find-3.log ] && grep -q ' ok, ' find-3.log; do sleep 15; done",
      "while [ $(grep -c rc= find3.out 2>/dev/null || echo 0) -lt 3 ]; do sleep 15; done",
      "until curl -sf localhost:3000 >/dev/null; do sleep 5; done",
    ]
    for (const command of loops) {
      const text = refusal({ command })
      expect(text, command).toStartWith(LOOP_REFUSED)
      expect(text, command).toContain("background: true")
      expect(text, command).toContain("h.wait(ms)")
      expect(text, command).toContain("monitor")
    }
  })

  test("not refused: the loop run with background: true, a backoff under 5 s, a loop that does work, a first sleep or sleep-then-look", () => {
    for (const input of [
      { command: "while ! grep -q '^EXIT' run.log; do sleep 20; done; tail -3 run.log", background: true },
      { command: "until curl -sf localhost:3000; do sleep 1; done" },
      { command: "while [ $i -lt 100 ]; do bun snap.ts > out/$i.txt; i=$((i+1)); sleep 30; done" },
      { command: "sleep 9" },
    ])
      expect(refusal(input), input.command).toBeUndefined()
    // A first sleep-then-look of 10 s or more is refused (it was allowed before the 2026-12-15 data).
    expect(refusal({ command: "sleep 240; tail -5 gate.log" })).toStartWith(LOOK_POLL_REFUSED)
  })

  test("a repeated sleep or sleep-then-look is refused before it sleeps: in the same turn, or within the repeat window", () => {
    const looks = makeLooks()
    looks.woke("ses_a")
    expect(Option.getOrUndefined(looks.refuse("ses_a", { command: "sleep 280" }, 0))).toStartWith(SLEEP_REFUSED)
    looks.run("ses_a", { command: "sleep 280" }, 280_000)
    looks.woke("ses_a")
    // The WB session's sleep 280 then sleep 240: the second never sleeps.
    expect(Option.getOrUndefined(looks.refuse("ses_a", { command: "sleep 240" }, 281_000))).toStartWith(POLL_REFUSED)
    const other = makeLooks()
    other.woke("ses_a")
    other.run("ses_a", { command: "sleep 240; tail -5 gate.log" }, 240_000)
    other.woke("ses_a")
    const text = Option.getOrUndefined(other.refuse("ses_a", { command: "sleep 230; tail -3 gate2.log" }, 250_000))
    expect(text).toStartWith(POLL_REFUSED)
    expect(text).toContain("background: true")
    // Past the window, in a later turn, a bare sleep is refused as a sleep, not as a repeat.
    expect(Option.getOrUndefined(other.refuse("ses_a", { command: "sleep 230" }, 240_000 + 2 * 240_000 + 1))).toStartWith(SLEEP_REFUSED)
    // A look with no sleep is never refused before it runs.
    expect(Option.isNone(other.refuse("ses_a", { command: "tail -3 gate2.log" }, 250_000))).toBe(true)
  })

  test("the riff's wider lookers count: stat, sed, awk, cut, jq, sqlite3 after a sleep make a poll", () => {
    for (const look of ["stat out.bin", "sed -n 1,5p run.log", "awk '/ok/' run.log", "cut -c1-80 run.log", "jq .state run.json", "sqlite3 db.sqlite 'select 1'"])
      expect(Option.isSome(pollOf({ command: `sleep 30; ${look}` })), look).toBe(true)
  })
})

describe("a poll hidden in a shell's -c script, a gh watch, a first look-poll (law: second look unwraps shell quotes)", () => {
  const refusal = (input: Schema.Json) => Option.getOrUndefined(makeLooks().refuse("ses_a", input, 0))
  const single = (script: string) => `'${script.replaceAll("'", "'\\''")}'`
  const double = (script: string) => `"${script.replaceAll(/[\\"$`]/g, (char) => `\\${char}`)}"`
  const wraps: ReadonlyArray<readonly [string, (script: string) => string]> = [
    ["sh -c single", (script) => `sh -c ${single(script)}`],
    ["bash -c double", (script) => `bash -c ${double(script)}`],
    ["zsh -c single", (script) => `zsh -c ${single(script)}`],
    ["bash -lc", (script) => `bash -lc ${single(script)}`],
    ["/bin/sh -ec", (script) => `/bin/sh -ec ${double(script)}`],
    ["an env prefix", (script) => `CI=1 FORCE_COLOR=0 bash -c ${single(script)}`],
    ["env with a flag", (script) => `env -i PATH=/usr/bin sh -c ${double(script)}`],
    ["a cd && before it", (script) => `cd /nonexistent/loop-probe-x && bash -c ${single(script)}`],
    ["nested once", (script) => `bash -c ${double(`sh -c ${single(script)}`)}`],
    ["nested once, inside out", (script) => `sh -c ${single(`bash -c ${double(script)}`)}`],
  ]
  const loops = [
    "while ! grep -q '^EXIT' run.log; do sleep 20; done",
    "for i in $(seq 1 30); do pgrep -f gate.ts >/dev/null || break; sleep 30; done",
    "until gh run view 123 --json status --jq .status | grep -q completed; do sleep 30; done",
    "until gh pr checks 42; do sleep 30; done",
    'while [ "$(gh api repos/o/r/actions/runs/1 --jq .status)" != completed ]; do sleep 20; done',
    "while kill -0 $pid 2>/dev/null; do sleep 15; done",
    "while kill -0 80966; do sleep 20; done; echo done",
  ]
  const watches = ["gh run watch 123", "gh run watch --exit-status", "gh pr checks 42 --watch", "gh pr checks --watch --interval 30"]
  const lookPolls = ["sleep 30; tail -5 x.log", "sleep 60 && ps aux | grep bun", "sleep 10; gh run view 123", "sleep 45; cat status.json"]

  test("a loop or a gh watch is refused at once, bare or wrapped in any shell's -c, with the same words", () => {
    for (const bare of [...loops, ...watches]) {
      expect(refusal({ command: bare }), bare).toStartWith(LOOP_REFUSED)
      for (const [name, wrap] of wraps) {
        const command = wrap(bare)
        expect(kindOf({ command }), `${name}: ${command}`).toEqual(kindOf({ command: bare }))
        expect(refusal({ command }), `${name}: ${command}`).toBe(refusal({ command: bare }))
      }
    }
  })

  test("a sleep of 10 s or more and then a look is refused at its first use, naming background and the turn's end, wrapped or not", () => {
    for (const bare of lookPolls) {
      const text = refusal({ command: bare })
      expect(text, bare).toStartWith(LOOK_POLL_REFUSED)
      for (const words of ["background: true", "end your turn", "monitor"]) expect(text, bare).toContain(words)
      for (const [name, wrap] of wraps) expect(refusal({ command: wrap(bare) }), `${name}: ${bare}`).toBe(text)
    }
  })

  test("stays allowed: quoted text that names a sleep, a short sleep, a bare first short sleep, a first look-poll under 10 s, background, a script file", () => {
    const allowed: ReadonlyArray<{ readonly command: string; readonly background?: boolean }> = [
      { command: 'echo "sleep 5"' },
      { command: "echo 'while true; do sleep 30; tail x; done' > notes.md" },
      { command: 'grep -rn "sleep 30; tail" src' },
      { command: `git commit -m "fix: bash -c 'while true; do sleep 30; tail x; done' is refused"` },
      { command: `gh pr create --title "watch: gh run watch" --body "sleep 30; tail x"` },
      { command: "sh -c 'sleep 2; tail -5 server.log'" },
      { command: 'bash -c "sleep 0.5 && pgrep -f vite"' },
      { command: "sleep 9" },
      { command: "bash -c 'sleep 9'" },
      { command: "sleep 8; tail -5 gate.log" },
      { command: "bash -c 'while ! grep -q DONE run.log; do sleep 20; done'", background: true },
      { command: "gh run watch 123", background: true },
      { command: "sh ./tests/slow.sh; tail -5 out.log" },
      { command: "bash -c 'bun test scenarios/wait.test.ts'" },
      { command: "bash -c \"echo 'sleep 30; tail x' > notes.txt\"" },
      { command: "gh run view 123 --log-failed" },
    ]
    for (const input of allowed) expect(refusal(input), input.command).toBeUndefined()
    // A job's wait or a monitor's input is no shell command.
    expect(refusal({ action: "wait", id: "job_1", ms: 60_000 })).toBeUndefined()
    expect(refusal({ pattern: "EXIT", path: "run.log" })).toBeUndefined()
  })

  test("property: wrapping any command C in sh -c <C quoted> never changes C's verdict", () => {
    const pieces = [
      ...loops,
      ...watches,
      ...lookPolls,
      "sleep 30",
      "sleep 3",
      "sleep 8; tail x.log",
      "tail -3 x.log",
      'echo "sleep 5"',
      "printf '%s\\n' \"it's done\"",
      "awk '/ok/ { print $1 }' run.log",
      "bun test x.test.ts",
      "nohup bun server.ts > server.log 2>&1 &",
      "bash -c 'sleep 20; tail -1 y.log'",
      "kill -0 12",
      "echo `date` $HOME",
    ]
    const joins = ["; ", " && ", " || ", "\n", " | "]
    let seed = 7
    const next = (bound: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
      return seed % bound
    }
    const pick = (items: ReadonlyArray<string>) => Option.getOrThrow(Arr.get(items, next(items.length)))
    for (let round = 0; round < 400; round += 1) {
      const count = 1 + next(3)
      const command = Array.from({ length: count }, () => pick(pieces)).reduce((line, piece) => `${line}${pick(joins)}${piece}`)
      for (const wrapped of [`sh -c ${single(command)}`, `sh -c ${double(command)}`]) {
        expect(kindOf({ command: wrapped }), wrapped).toEqual(kindOf({ command }))
        expect(refusal({ command: wrapped }), wrapped).toBe(refusal({ command }))
      }
    }
  })
})

describe("a padded sleep, a wrapped watch and a background PID watcher (law: second look catches padded sleeps)", () => {
  const refusal = (input: Schema.Json) => Option.getOrUndefined(makeLooks().refuse("ses_a", input, 0))
  const single = (script: string) => `'${script.replaceAll("'", "'\\''")}'`
  const double = (script: string) => `"${script.replaceAll(/[\\"$`]/g, (char) => `\\${char}`)}"`
  const wraps: ReadonlyArray<readonly [string, (script: string) => string]> = [
    ["sh -c single", (script) => `sh -c ${single(script)}`],
    ["sh -c double", (script) => `sh -c ${double(script)}`],
    ["bash -lc single", (script) => `bash -lc ${single(script)}`],
    ["bash -c double", (script) => `bash -c ${double(script)}`],
  ]

  type SleepCase =
    | { readonly command: string; readonly verdict: "sleep-refused"; readonly seconds: number }
    | { readonly command: string; readonly verdict: "allowed" }
  const sleepCases: ReadonlyArray<SleepCase> = [
    // (1) a foreground sleep of 10 s or more, alone or with only idle companions, at any position and join.
    { command: "sleep 10", verdict: "sleep-refused", seconds: 10 },
    { command: "sleep 90; echo waited", verdict: "sleep-refused", seconds: 90 },
    { command: "sleep 120; date", verdict: "sleep-refused", seconds: 120 },
    { command: "echo waited; sleep 90", verdict: "sleep-refused", seconds: 90 },
    { command: "date && sleep 120", verdict: "sleep-refused", seconds: 120 },
    { command: "sleep 15 && true", verdict: "sleep-refused", seconds: 15 },
    { command: "date\nsleep 15\nprintf done", verdict: "sleep-refused", seconds: 15 },
    { command: "true; sleep 20; :; printf '%s\\n' ok; echo waited; date", verdict: "sleep-refused", seconds: 20 },
    // (4) still allowed: a sleep under 10 s, and a sleep beside a real command.
    { command: "sleep 5", verdict: "allowed" },
    { command: "sleep 9; echo waited", verdict: "allowed" },
    { command: "sleep 0.5 && date", verdict: "allowed" },
    { command: "sleep 5; curl -sf localhost:3000", verdict: "allowed" },
    { command: "sleep 5; bun run build", verdict: "allowed" },
    { command: "sleep 15; bun run build", verdict: "allowed" },
    { command: "sleep 15; bun test x.test.ts", verdict: "allowed" },
    { command: "echo start; sleep 15; git status", verdict: "allowed" },
  ]

  test("table: a foreground sleep of 10 s or more, alone or with only idle companions, is refused as a sleep; short sleeps and sleeps beside real work stay allowed", () => {
    for (const row of sleepCases) {
      const text = refusal({ command: row.command })
      if (row.verdict === "allowed") {
        expect(text, row.command).toBeUndefined()
        continue
      }
      expect(kindOf({ command: row.command }), row.command).toEqual({ is: "sleep", seconds: row.seconds })
      expect(text, row.command).toStartWith(SLEEP_REFUSED)
      for (const words of ["background: true", "end your turn", "h.wait", "monitor", "job"]) expect(text, row.command).toContain(words)
    }
  })

  test("a padded sleep wrapped in sh -c or bash -lc quotes is refused with the same words", () => {
    for (const row of sleepCases) {
      if (row.verdict !== "sleep-refused") continue
      for (const [name, wrap] of wraps) {
        const command = wrap(row.command)
        expect(kindOf({ command }), `${name}: ${command}`).toEqual({ is: "sleep", seconds: row.seconds })
        expect(refusal({ command }), `${name}: ${command}`).toBe(refusal({ command: row.command }))
      }
    }
  })

  const watchCases: ReadonlyArray<{ readonly command: string; readonly base: string }> = [
    { command: "timeout 5400 gh pr checks 22660 --watch", base: "gh pr checks 22660 --watch" },
    { command: "timeout 30 gh run watch 123", base: "gh run watch 123" },
    { command: "env X=1 gh pr checks 42 --watch", base: "gh pr checks 42 --watch" },
    { command: "env X=1 gh run watch 123", base: "gh run watch 123" },
    { command: "timeout 5400 env X=1 gh pr checks 42 --watch", base: "gh pr checks 42 --watch" },
    { command: "env X=1 timeout 30 gh run watch 123", base: "gh run watch 123" },
  ]

  test("table: timeout <dur> and env X=1 are leaders, so a wrapped watch is refused as a loop exactly as the bare watch is; timeout around a real command stays allowed", () => {
    for (const row of watchCases) {
      const text = refusal({ command: row.command })
      expect(kindOf({ command: row.command }), row.command).toEqual(kindOf({ command: row.base }))
      expect(text, row.command).toBe(refusal({ command: row.base }))
      expect(text, row.command).toStartWith(LOOP_REFUSED)
      for (const [name, wrap] of wraps) {
        const command = wrap(row.command)
        expect(kindOf({ command }), `${name}: ${command}`).toEqual(kindOf({ command: row.base }))
        expect(refusal({ command }), `${name}: ${command}`).toBe(refusal({ command: row.base }))
      }
    }
    for (const command of ["timeout 30 some-test", "timeout 30 bun test", "env X=1 bun test x.test.ts", "timeout 30 env X=1 some-test"])
      expect(refusal({ command }), command).toBeUndefined()
  })

  const pidWatchers = [
    "while kill -0 $pid; do sleep 5; done",
    "while kill -0 12345 2>/dev/null; do sleep 15; done",
    "until ! kill -0 $pid 2>/dev/null; do sleep 10; done",
    "while ps -p 12345 >/dev/null; do sleep 10; done",
    "until ps -p $pid >/dev/null; do sleep 20; done",
    "while pgrep -f server >/dev/null; do sleep 30; done",
    "until pgrep -f build; do sleep 5; done",
    "while true; do kill -0 $pid || break; sleep 10; done",
  ]

  test("table: a background while/until PID watcher with a sleep is refused, naming h.wait(), monitor and job; a background log or URL poll stays allowed", () => {
    for (const command of pidWatchers) {
      const text = refusal({ command, background: true })
      expect(text, command).toStartWith(PID_WATCH_REFUSED)
      for (const words of ["h.wait()", "monitor", "job"]) expect(text, command).toContain(words)
      expect(refusal({ command }), command).toStartWith(LOOP_REFUSED)
      for (const [name, wrap] of wraps) {
        const wrapped = wrap(command)
        expect(refusal({ command: wrapped, background: true }), `${name}: ${wrapped}`).toBe(text)
      }
    }
    for (const input of [
      { command: "while ! grep -q '^DONE' run.log; do sleep 15; done", background: true },
      { command: "until curl -sf localhost:3000; do sleep 5; done", background: true },
    ])
      expect(refusal(input), input.command).toBeUndefined()
  })

  test("a started-PID loop's refusal names only ways that run: the work alone in the background, never the whole loop", () => {
    const command = "sleep 12 & P=$!; while kill -0 $P; do sleep 10; done; echo done"
    const text = refusal({ command })
    expect(text).toStartWith(LOOP_REFUSED)
    expect(refusal({ command, background: true })).toStartWith(PID_WATCH_REFUSED)
    expect(text).not.toContain("whole command")
    expect(text).toContain("Run the work alone, without the loop, with background: true")
    expect(refusal({ command: "sleep 12", background: true })).toBeUndefined()
  })

  test("property: generated foreground sleep shapes of 10 s or more with idle padding are always refused as a sleep, wrapped or not", () => {
    const companions = ["echo waited", "date", "true", ":", "printf done", "echo ok"]
    const joins = ["; ", " && ", "\n"]
    let seed = 11
    const next = (bound: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
      return seed % bound
    }
    const pick = <T,>(items: ReadonlyArray<T>): T => Option.getOrThrow(Arr.get(items, next(items.length)))
    for (let round = 0; round < 300; round += 1) {
      const seconds = 10 + next(291)
      const count = next(4)
      const pieces = Array.from({ length: count }, () => pick(companions))
      pieces.splice(next(count + 1), 0, `sleep ${seconds}`)
      let command = pieces[0] ?? `sleep ${seconds}`
      for (const piece of pieces.slice(1)) command += `${pick(joins)}${piece}`
      const expected: RunKind = { is: "sleep", seconds }
      expect(kindOf({ command }), command).toEqual(expected)
      const text = refusal({ command })
      expect(text, command).toStartWith(SLEEP_REFUSED)
      const [name, wrap] = pick(wraps)
      const wrapped = wrap(command)
      expect(kindOf({ command: wrapped }), `${name}: ${wrapped}`).toEqual(expected)
      expect(refusal({ command: wrapped }), `${name}: ${wrapped}`).toBe(text)
    }
  })
})


describe("a loop on a PID the same command started, and watch (law: second look catches padded sleeps, round 2)", () => {
  const refusal = (input: Schema.Json) => Option.getOrUndefined(makeLooks().refuse("ses_a", input, 0))
  const single = (script: string) => `'${script.replaceAll("'", "'\\''")}'`
  const wraps: ReadonlyArray<readonly [string, (script: string) => string]> = [
    ["sh -c", (script) => `sh -c ${single(script)}`],
    ["bash -lc", (script) => `bash -lc ${single(script)}`],
    ["env", (script) => `env X=1 sh -c ${single(script)}`],
  ]
  const startedLoops = [
    "sleep 12 & P=$!; while kill -0 $P 2>/dev/null; do sleep 10; done; echo pid-gone",
    "bun run build & P=$!; while kill -0 $P; do sleep 15; done",
    "./server & until ! ps -p $! >/dev/null; do sleep 10; done",
    "make test & while pgrep -f make >/dev/null; do sleep 20; done; echo done",
    "nohup bun gate.ts > gate.log 2>&1 & P=$!\nwhile kill -0 $P; do sleep 30; done",
  ]
  const watches = ["watch -n 10 ls", "watch -n10 ls", "watch --interval 30 git status", "watch --interval=15 ls", "watch ls", "watch -n 2 ls", "env X=1 watch -n 10 ls", "timeout 30 watch -n 10 ls", "timeout 60 env X=1 watch ls"]

  test("table: a foreground loop polling a PID the same command started, sleeping a round, is refused, naming the work alone with background: true and the handle's wait", () => {
    for (const command of startedLoops) {
      const text = refusal({ command })
      expect(text, command).toStartWith(LOOP_REFUSED)
      for (const words of ["Run the work alone, without the loop, with background: true", "h.wait(ms)"]) expect(text, command).toContain(words)
      for (const [name, wrap] of wraps) expect(refusal({ command: wrap(command) }), `${name}: ${command}`).toBe(text)
    }
  })

  test("table: watch in any wrapper is refused like the other watch forms, saying it never ends", () => {
    for (const command of watches) {
      const text = refusal({ command })
      expect(text, command).toStartWith(LOOP_REFUSED)
      expect(text, command).toContain("never ends")
      for (const [name, wrap] of wraps) expect(refusal({ command: wrap(command) }), `${name}: ${command}`).toBe(text)
    }
  })

  test("still run: round 1's list, a one-shot look at started work, waits under 10 s, a watch bounded under 10 s by timeout", () => {
    const allowed: ReadonlyArray<{ readonly command: string; readonly background?: boolean }> = [
      { command: "sleep 9" },
      { command: "sleep 5; curl -sf localhost:3000" },
      { command: "curl -sf localhost:3000 || (sleep 3; curl -sf localhost:3000)" },
      { command: "timeout 30 bun test x.test.ts" },
      { command: "bun run build & wait" },
      { command: "bun run build & P=$!; wait $P; echo done" },
      { command: "./server & P=$!; sleep 2; kill -0 $P && echo up" },
      { command: "nohup bun server.ts > server.log 2>&1 & sleep 8; tail server.log" },
      { command: "./server & P=$!; while kill -0 $P; do sleep 1; done" },
      { command: "./server & until curl -sf localhost:3000; do sleep 5; done" },
      { command: "timeout 5 watch -n 10 ls" },
      { command: "timeout 9s watch ls" },
      { command: "sh -c 'timeout 5 watch -n 1 ls'" },
      { command: "grep -rn watch src" },
      { command: "bun run watch" },
    ]
    for (const input of allowed) expect(refusal(input), input.command).toBeUndefined()
  })
})

describe("a background loop that only waits for a file (law: a file wait is a monitor)", () => {
  const refusal = (command: string, more: { readonly background?: boolean; readonly workdir?: string } = { background: true }) =>
    Option.getOrUndefined(makeLooks().refuse("ses_a", { command, ...more }, 0))
  const single = (script: string) => `'${script.replaceAll("'", "'\\''")}'`
  const double = (script: string) => `"${script.replaceAll(/[\\"$`]/g, (char) => `\\${char}`)}"`
  const wraps: ReadonlyArray<readonly [string, (script: string) => string]> = [
    ["bare", (script) => script],
    ["bash -lc", (script) => `bash -lc ${single(script)}`],
    ["sh -c double", (script) => `sh -c ${double(script)}`],
    ["nested", (script) => `bash -c ${double(`sh -c ${single(script)}`)}`],
    ["timeout and env", (script) => `timeout 600 env CI=1 bash -c ${single(script)}`],
    ["cd before", (script) => `cd /nonexistent/loop-probe-x && ${script}`],
  ]
  /** A test that passes once FILE is there, and one that passes while it is not. */
  const there = ["[ -f FILE ]", "[ -e FILE ]", "[ -s FILE ]", "test -f FILE", "test -e FILE", "test -s FILE", "[[ -f FILE ]]", '[ -f "FILE" ]', "ls FILE >/dev/null 2>&1", "stat FILE &>/dev/null", '[ -n "$(ls FILE 2>/dev/null)" ]', "[ -f FILE ] && [ -s FILE ]", "[[ -f FILE && -s FILE ]]"]
  const missing = ["[ ! -f FILE ]", "! test -s FILE", "! ls FILE 2>/dev/null", "[[ ! -e FILE ]]"]
  /** Bodies that sleep, the padded ones too. */
  const bodies = ["sleep 7", "sleep 7; true", "echo waiting; sleep 7", "\n  sleep 7\n", "date && sleep 7"]
  const loops: ReadonlyArray<string> = [
    ...there.flatMap((ready) => bodies.map((body) => `until ${ready}; do ${body}; done`.replace("\n; done", "\ndone"))),
    ...missing.flatMap((absent) => bodies.map((body) => `while ${absent}; do ${body}; done`.replace("\n; done", "\ndone"))),
    ...there.flatMap((ready) => [
      `while true; do ${ready} && break; sleep 7; done`,
      `while :; do if ${ready}; then echo there; exit 0; fi; sleep 7; done`,
      `while true; do ${ready} && { echo there; break; }; sleep 7; done`,
      `while sleep 7; do ${ready} && break; done`,
      `until ${ready}; do sleep 7; done; echo there; tail -5 FILE`,
      `(until ${ready}; do sleep 7; done) && cat FILE`,
    ]),
    ...missing.map((absent) => `while true; do ${absent} || break; sleep 7; done`),
  ]

  test("table: every waiting shape, wrapped or not, is refused with a monitor call on the same file", () => {
    for (const loop of loops)
      for (const [name, wrap] of wraps) {
        const command = wrap(loop.replaceAll("FILE", "out/run-3.done"))
        const text = refusal(command)
        expect(text, `${name}: ${command}`).toStartWith(FILE_WAIT_REFUSED)
        expect(text, command).toMatch(/monitor\(\{ command: ".*out\/run-3\.done.*", until: "\^file-wait-over\$", intervalSeconds: 7, (?:timeoutSeconds: 600, )?note: ".*" \}\)/)
        expect(text, command).not.toContain("background: true")
      }
  })

  test("the call keeps what the loop had: its directory, set-up, timeout and what follows it", () => {
    expect(Option.getOrThrow(fileWaitOf({ command: "timeout 90 bash -c 'F=a.log; until [ -s $F ]; do sleep 2m; done; tail -3 $F'", workdir: "/nonexistent/x" }))).toEqual({
      command: "cd '/nonexistent/x' && F=a.log && [ -s $F ] && echo file-wait-over",
      seconds: 120,
      bound: Option.some(90),
      note: "The file wait is over: go on with tail -3 $F",
    })
  })

  test("in the foreground the same loop's refusal gives the monitor call, not a background run that is refused too", () => {
    const text = refusal("until [ -f out/ready ]; do sleep 10; done", {})
    expect(text).toStartWith(LOOP_REFUSED)
    expect(text).toContain("monitor({ command: \"[ -f out/ready ] &&")
    expect(text).not.toContain("background: true")
  })

  test("table: a loop or a line that does any work passes, wrapped or not", () => {
    const works = ["bun run build", "curl -sf localhost:3000", "git fetch -q", "echo tick >> beat.log", "touch beat", "echo $(curl -s localhost:3000)", "echo `make`", "rm -f lock", "ls out > listing.txt", "sleep 1 & make"]
    const working = [
      ...works.flatMap((work) => [
        `until [ -f out/ready ]; do ${work}; sleep 7; done`,
        `while [ ! -f out/ready ]; do sleep 7; ${work}; done`,
        `while true; do [ -f out/ready ] && break; ${work}; sleep 7; done`,
        `while true; do if test -f out/ready; then ${work}; break; fi; sleep 7; done`,
        `until [ -f out/ready ] && ${work}; do sleep 7; done`,
        `until [ -f out/ready ]; do sleep 7; done; ${work}`,
        `${work}; until [ -f out/ready ]; do sleep 7; done`,
      ]),
      "until [ $n -ge 3 ]; do sleep 7; done",
      "until grep -q DONE run.log; do sleep 7; done",
      "until [ -f out/ready ]; do bun step.ts; done",
      "while true; do ls out; sleep 7; done",
      "for f in a b; do bun run $f; sleep 7; done",
      "echo 'until [ -f out/ready ]; do sleep 7; done' && make",
      "cat <<EOF > wait.sh\nuntil [ -f out/ready ]; do sleep 7; done\nEOF",
      "[ -f out/ready ] && bun test",
    ]
    // Substitutions nested deep are read once each.
    working.push(`until [ -f ${"$(cat ".repeat(60)}x${")".repeat(60)} ]; do sleep 7; done`)
    for (const command of working) for (const [name, wrap] of wraps) expect(refusal(wrap(command)), `${name}: ${command}`).toBeUndefined()
  })
})
