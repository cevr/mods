// @reads cmd/*
// accept: deep (39.5 s alone on a quiet host: 1-minute load 4.5–5.2 on 12 cores; a fork service from source, started again beside the one before it, or killed under commands that outlive it)
// accept: one at a time (each run's shells must outlast the server's end)
// A lost cell is told in the first turn its session has after the loss, and that turn is the only one the loss gives
// (owner, 2026-12-28). Three worlds where the loss, or the end of the shell the cell awaited, is not plain as that turn
// starts: the server that ran the cell still runs as the next one starts and resumes its sessions; the command outlives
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
    "law: a server that still runs as the next one starts leaves each session one turn, whose first request has the notice and the letter",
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
        // The root whose cell awaited the call gets its turn for the letter, once the host had its time: that may come later.
        yield* Effect.forEach(all.filter(({ mark }) => mark !== "OPEN AWAITS:"), ({ mark }) => asked(mark, before))
        yield* gone
        yield* Effect.forEach(all, ({ id }) => lettered(id))
        yield* Effect.forEach(all, ({ mark }) => release(mark))
        yield* Effect.forEach([...roots, ...cut], ({ id }) => over(id))
        yield* Effect.forEach(parents, ({ id }) => ended(id).pipe(Effect.andThen(Effect.promise(() => client.experimental.session.wait({ sessionID: id })))))
        const turns = Object.fromEntries(yield* Effect.forEach(all, (session) => Effect.map(told(client, session, before, "running"), (requests) => [session.mark, requests] as const)))
        // The host tells a subagent no shell its own call awaited: the letter alone tells both.
        expect(turns).toEqual({ "OPEN AWAITS:": [[1, 1]], "OPEN WAITS:": [[1, 1]], "CUT AWAITS:": [[1, 1]], "CUT WAITS:": [[1, 1]], "KID AWAITS:": [[1, 0]], "KID WAITS:": [[1, 1]] })
        // The command ran on as each was told: none is offered a second run of it, or promised its end.
        for (const { mark } of all) expect(count((yield* since(mark, before)).join(), UNTRUE)).toBe(0)
        for (const mark of ["OPEN AWAITS:", "CUT AWAITS:"]) expect((yield* since(mark, before)).join()).toContain(LAST)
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
