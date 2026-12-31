// @reads cmd/*
// accept: deep (49.5 s alone on a quiet host: 1-minute load 4.4–10.3 on 12 cores; a fork service from source, started again beside the one before it, or killed under commands that outlive it)
// accept: one at a time (each run's shells must outlast the server's end)
// A lost cell is told in the first turn its session has after the loss, and that turn is the only one the loss gives
// (owner, 2026-12-28). Three worlds where the loss, or the end of the shell the cell awaited, is not plain as that turn
// starts: the server that ran the cell still runs as the next one starts, which gives the sessions that server claimed no
// turn until it is gone (a session has one owner), and then tells each what is true of its command; the command outlives
// its server and the daemon that ran it; the plugins reload under another session's turn while the command runs on. The
// model's answers are held until all that is owed has come: a letter that comes meanwhile is a turn more.
// tests/one-lost-cause.test.ts holds the law where the server and its commands are gone; the model of it is
// mods/wake/ShellEndTold.tla.
import { describe } from "bun:test"
import { Clock, Deferred, Effect, FileSystem, Option, Schema } from "effect"
import { expect, it } from "effect-bun-test"
import { ranOf } from "../mods/wake/process/supervise.ts"
import { kernel, pidOf, readable, say, toJson, until, world } from "./cell-world.ts"
import { hangGuard } from "./hang-guard.ts"
import { Platform } from "./reconnect/host.ts"
import { forkRuns, keptScratch } from "./scratch.ts"

/** The session whose turn runs through a reload: its model answers when the test lets it. */
const BUSY = "BUSY:"
/** Session `name`'s command: it says its pid and ends when the test opens its gate; `ignores`: no stop ends it before. */
const command = (name: string, ignores: boolean) => {
  const gated = `mkfifo gate-${name}; echo $$ > pid-${name}; : < gate-${name}; exit 5`
  if (ignores) return `trap '' HUP TERM INT; ${gated}`
  return gated
}
/** A session's cell: it awaits its shell's call, or (WAITS) the handle of a shell it left in the background. */
const cell = (run: string, waits: boolean) => {
  if (waits) return `const shell = await tools.shell({ command: ${toJson(run)}, description: "Awaited", background: true })\nawait shell.wait(600_000)\nconsole.log("after")`
  return `await tools.shell({ command: ${toJson(run)}, description: "Awaited" })\nconsole.log("after")`
}
const answering = (ignores: boolean) => (body: string) => {
  if (body.includes("You name conversations")) return say("Title")
  if (body.includes(BUSY)) return say("Done.")
  const [, kind = "", way = ""] = /(PARENT|KID|OPEN|CUT) (AWAITS|WAITS):/.exec(body) ?? []
  if (kind === "PARENT") {
    if (body.includes("call_kid")) return say("Noted.")
    return kernel("call_kid", `await tools.subagent({ agent: "general", description: "Kid", prompt: "KID ${way}: run the cell", background: true })`)
  }
  if (body.includes("call_kept")) return say("Noted.")
  return kernel("call_kept", cell(command(`${kind}-${way}`, ignores), way === "WAITS"))
}
/** A handle's letter that tells a lost call. */
const LOST = /- cont_\w+ call \w+ `[^`]*`[^\n]*: lost at /g
/** The host's notice of a shell, by its metadata: what it says of the command, and whether a later one tells its end. */
const Noticed = Schema.Struct({ source: Schema.Literal("shell"), shellID: Schema.String, state: Schema.String, endFollows: Schema.optionalKey(Schema.Boolean) })
const decodeMessage = Schema.decodeUnknownOption(Schema.Struct({ metadata: Noticed }))
/** What only a session whose command is gone, or whose end a later notice tells, may read. */
const UNTRUE = /To run it again so that it survives a restart|own notice tells its end/g
/** What a letter says beside the host's notice of a command that still runs, whose end no one will tell. */
const LAST = "the shell still ran when its own notice was written, and no record of its end will come"
/** What only a session whose command still runs may read. */
const RUNS = /<background-result kind="shell" id="[^"]*" state="running"|the shell still r[au]ns?\b|which is still running under pid/g
/** What a letter says of an awaited command that went with its server. */
const GONE = "no record of how the shell ended was found"
/** How long the next server is watched beside the one it follows: past its start, and one of its looks (each 5 s) for a server that is gone. */
const BESIDE = "6 seconds"
const count = (text: string, what: RegExp) => [...text.matchAll(what)].length

/** The world with its model held by mark, and what each session's requests since `from` told. */
const holding = (root: string, ignores: boolean) =>
  Effect.gen(function* () {
    /** The marks the model holds its answer from once their cell was called (BUSY: at once), until each one's latch opens. */
    const holds = new Map<string, Deferred.Deferred<void>>()
    const waits = (body: string) =>
      Effect.forEach([...holds].filter(([mark]) => body.includes(mark) && (mark === BUSY || body.includes("call_kept"))), ([, latch]) => Deferred.await(latch), { discard: true })
    const hold = (mark: string) => Effect.map(Deferred.make<void>(), (latch) => holds.set(mark, latch))
    const release = (mark: string) => Effect.forEach(Option.toArray(Option.fromUndefinedOr(holds.get(mark))), (latch) => Deferred.succeed(latch, void 0), { discard: true })
    const here = yield* world(root, { answer: answering(ignores), waits, kernel: { engine: "bun", waitMs: 2_000 } })
    const fs = yield* FileSystem.FileSystem
    // The model's server closes once it has answered all it took.
    yield* Effect.addFinalizer(() => Effect.forEach([...holds.values()], (latch) => Deferred.succeed(latch, void 0), { discard: true }))
    // What ignores a stop outlives its server: ended here, by the pid it said.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        for (const file of (yield* fs.readDirectory(here.work)).filter((each) => each.startsWith("pid-"))) {
          const pid = Number(yield* fs.readFileString(`${here.work}/${file}`))
          if (pid > 1) yield* Effect.ignore(Effect.try(() => process.kill(pid, "SIGKILL")))
        }
      }).pipe(Effect.ignore),
    )
    const start = (mark: string) =>
      Effect.gen(function* () {
        const { id } = yield* Effect.promise(() => here.client.session.create({ location: { directory: here.work }, title: mark }))
        yield* Effect.promise(() => here.client.session.prompt({ sessionID: id, text: `${mark} run the cell` }))
        return { id, mark }
      })
    const since = (mark: string, from: number) =>
      Effect.sync(() => here.taken.filter(({ at }) => at > from).map(({ body }) => readable(body)).filter((body) => body.includes(mark) && !body.includes("PARENT ") && !body.includes("You name conversations")))
    const asked = (mark: string, from: number, holds = "") => until(since(mark, from), (all) => all.some((body) => body.includes(holds)), `${mark} had no turn`, 60_000)
    /** The host's notices of shells the session has read. */
    const notices = (client: typeof here.client, sessionID: string) =>
      Effect.map(Effect.promise(() => client.session.context({ sessionID })), (messages) => messages.flatMap((message) => Option.toArray(Option.map(decodeMessage(message), ({ metadata }) => metadata))))
    /** In each request: the letters, and the notices whose metadata says `state`. */
    const told = (client: typeof here.client, { id, mark }: { readonly id: string; readonly mark: string }, from: number, state: string) =>
      Effect.gen(function* () {
        const shells = (yield* notices(client, id)).filter((notice) => notice.state === state).map(({ shellID }) => shellID)
        return (yield* since(mark, from)).map((text) => [count(text, LOST), shells.reduce((sum, shell) => sum + count(text, new RegExp(`<background-result kind="shell" id="${shell}"`, "g")), 0)])
      })
    /** Let the command of session `name` end. */
    const open = (name: string) => Effect.orDie(fs.writeFileString(`${here.work}/gate-${name}`, ""))
    const running = (name: string) => until(Effect.orDie(fs.exists(`${here.work}/pid-${name}`)), Boolean, `${name}'s command never ran`, 60_000)
    return { ...here, hold, release, start, since, asked, told, notices, open, running }
  })

describe.skipIf(!forkRuns)("the first turn after a cell was lost", () => {
  const kept = keptScratch(forkRuns, "next-turn-")

  it.scopedLive.layer(Platform)(
    "law: a server that still runs as the next one starts keeps the sessions it claimed: the next one gives them no turn until it is gone, then each session has had one turn, whose first request has the letter and says truly whether its command runs",
    () =>
      Effect.gen(function* () {
        const { client: first, overlapped, waitingChild, hold, release, start, since, asked, told, lettered, over, ended } = yield* holding(kept.dir("overlap"), false)
        const parents = yield* Effect.all([start("PARENT AWAITS:"), start("PARENT WAITS:")])
        const roots = yield* Effect.all([start("OPEN AWAITS:"), start("OPEN WAITS:")])
        yield* Effect.forEach(roots, ({ id }) => Effect.promise(() => first.experimental.session.wait({ sessionID: id })))
        const kids = yield* Effect.forEach(parents, ({ id, mark }) => Effect.map(waitingChild(id), (child) => ({ id: child, mark: mark.replace("PARENT", "KID") })))
        yield* Effect.forEach(["CUT AWAITS:", "CUT WAITS:"], hold)
        const cut = yield* Effect.all([start("CUT AWAITS:"), start("CUT WAITS:")])
        yield* Effect.forEach(cut, ({ mark }) => asked(mark, 0, "call_kept"))
        yield* Effect.forEach([...roots, ...kids], ({ mark }) => hold(mark))
        const before = yield* Clock.currentTimeMillis
        const { client, gone } = yield* overlapped
        const all = [...roots, ...cut, ...kids]
        const claimed = [...cut, ...kids]
        // When a root the old server claims no more (its turn is over, its cell runs on) gets its turn is no part of this law.
        const resumed = Effect.map(Effect.forEach(claimed, ({ mark }) => Effect.map(since(mark, before), (requests) => requests.map(() => mark))), (marks) => marks.flat())
        expect(yield* until(resumed, (marks) => marks.length > 0, "no turn beside the old server", 60_000).pipe(Effect.timeoutOption(BESIDE))).toEqual(Option.none())
        yield* gone
        yield* Effect.forEach(claimed, ({ mark }) => asked(mark, before))
        yield* Effect.forEach(all, ({ id }) => lettered(id))
        yield* Effect.forEach(all, ({ mark }) => release(mark))
        yield* Effect.forEach([...roots, ...cut], ({ id }) => over(id))
        yield* Effect.forEach(parents, ({ id }) => ended(id).pipe(Effect.andThen(Effect.promise(() => client.experimental.session.wait({ sessionID: id })))))
        // In each request: the letters, the notices of a command that runs on, and those of one that is gone.
        const turns = Object.fromEntries(
          yield* Effect.forEach(all, (session) =>
            Effect.gen(function* () {
              const cancelled = yield* told(client, session, before, "cancelled")
              return [session.mark, (yield* told(client, session, before, "running")).map((seen, at) => [...seen, cancelled[at]?.[1]])] as const
            }),
          ),
        )
        // The old server's commands end with it. What a claimed session awaited is told gone by the letter alone.
        expect(turns).toEqual({ "OPEN AWAITS:": [[1, 1, 0]], "OPEN WAITS:": [[1, 1, 0]], "CUT AWAITS:": [[1, 0, 0]], "CUT WAITS:": [[1, 0, 1]], "KID AWAITS:": [[1, 0, 0]], "KID WAITS:": [[1, 0, 1]] })
        for (const { mark } of claimed) expect(count((yield* since(mark, before)).join(), RUNS)).toBe(0)
        for (const mark of ["CUT AWAITS:", "KID AWAITS:"]) expect((yield* since(mark, before)).join()).toContain(GONE)
        // The roots' commands ran on as each notice was written: neither is offered a second run of it, or promised its end.
        for (const { mark } of roots) expect(count((yield* since(mark, before)).join(), UNTRUE)).toBe(0)
        expect((yield* since("OPEN AWAITS:", before)).join()).toContain(LAST)
      }),
    hangGuard("fork-session"),
  )

  it.scopedLive.layer(Platform)(
    "law: a command that outlives its server and its daemon holds no letter back from the turn the server's end resumes, and gives no turn more once it ends",
    () =>
      Effect.gen(function* () {
        const { client, opencode, service, waitingChild, hold, release, start, since, asked, told, lettered, over, ended, open, running } = yield* holding(kept.dir("outlives"), true)
        const parent = yield* start("PARENT AWAITS:")
        const root = yield* start("OPEN AWAITS:")
        const wait = (sessionID: string) => Effect.promise(() => client.experimental.session.wait({ sessionID }))
        yield* wait(root.id)
        const kid = { id: yield* waitingChild(parent.id), mark: "KID AWAITS:" }
        yield* hold("CUT AWAITS:")
        const cut = yield* start("CUT AWAITS:")
        yield* asked(cut.mark, 0, "call_kept")
        yield* Effect.forEach(["OPEN-AWAITS", "KID-AWAITS", "CUT-AWAITS"], running)
        yield* hold(kid.mark)
        const before = yield* Clock.currentTimeMillis
        const pid = yield* pidOf(service)
        const daemons = Option.match(ranOf(["/bin/ps", "-axo", "pid=,ppid=,command="]), {
          onNone: () => [],
          onSome: (ran) => ran.stdout.toString().split("\n").flatMap((line) => {
            const [own, from] = line.trim().split(/\s+/)
            return [Number(own)].filter(() => Number(from) === pid && line.includes(" daemon --"))
          }),
        })
        expect(daemons.length).toBe(1)
        for (const each of [pid, ...daemons]) process.kill(each, "SIGKILL")
        expect(yield* opencode("service", "start")).toMatchObject({ code: 0 })
        yield* Effect.forEach([cut, kid], ({ mark }) => asked(mark, before))
        // Each command ends while the model still answers: what its end brings is there as that turn ends.
        yield* Effect.forEach(["CUT-AWAITS", "KID-AWAITS", "OPEN-AWAITS"], open)
        yield* Effect.forEach([root, cut, kid], ({ id }) => lettered(id))
        yield* Effect.forEach([cut, kid], ({ mark }) => release(mark))
        yield* Effect.forEach([root, cut], ({ id }) => over(id))
        yield* ended(parent.id).pipe(Effect.andThen(wait(parent.id)))
        const turns = Object.fromEntries(yield* Effect.forEach([root, cut, kid], (session) => Effect.map(told(client, session, before, "running"), (requests) => [session.mark, requests] as const)))
        expect(turns).toEqual({ "OPEN AWAITS:": [[1, 1]], "CUT AWAITS:": [[1, 1]], "KID AWAITS:": [[1, 0]] })
        for (const { mark } of [root, cut, kid]) expect(count((yield* since(mark, before)).join(), UNTRUE)).toBe(0)
        for (const { mark } of [root, cut]) expect((yield* since(mark, before)).join()).toContain(LAST)
        expect((yield* since(kid.mark, before)).join()).toContain("the shell still ran when this was written, and no record of its end exists yet")
      }),
    hangGuard("fork-session"),
  )

  it.scopedLive.layer(Platform)(
    "law: a reload of the plugins under another session's turn is told in the next turn of a session whose awaited command runs on, once, with no turn of its own",
    () =>
      Effect.gen(function* () {
        const { client, heard, hold, release, start, since, asked, told, notices, over, ended, open, running } = yield* holding(kept.dir("reload"), false)
        const wait = (sessionID: string) => Effect.promise(() => client.experimental.session.wait({ sessionID }))
        const root = yield* start("OPEN AWAITS:")
        yield* wait(root.id)
        yield* running("OPEN-AWAITS")
        yield* hold(BUSY)
        const busy = yield* start(BUSY)
        yield* asked(BUSY, 0)
        const before = yield* Clock.currentTimeMillis
        yield* Effect.promise(() => client.location.reload())
        yield* ended(root.id)
        yield* Effect.promise(() => client.session.prompt({ sessionID: root.id, text: "Any news?" }))
        yield* asked(root.mark, before, "Any news?")
        yield* wait(root.id)
        yield* open("OPEN-AWAITS")
        yield* until(Effect.sync(() => heard.some((event) => toJson(event).includes('"shell.exited"'))), Boolean, "the command never ended", 30_000)
        yield* release(BUSY)
        yield* wait(busy.id)
        yield* over(root.id)
        expect(yield* told(client, root, before, "cancelled")).toEqual([[1, 0]])
        expect(yield* notices(client, root.id)).toEqual([])
        expect((yield* since(root.mark, before)).join()).toMatch(/the shell still runs as sh_\w+: its `check` or `wait` tells its end/)
      }),
    hangGuard("fork-session"),
  )
})
