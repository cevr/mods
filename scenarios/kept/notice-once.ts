// A change in the kernel's tools is told once, in a request something else made: after a restart that adds or takes
// tools (the switch SESSION_SEARCH turned on or off, as an install's hand-off does), a root, an idle session, a parent
// waiting on its child and the child, mid-run across the restart, make exactly the model requests they make across a
// restart that changes nothing. In those, the notice first comes in one request, just before its newest user message;
// every later request carries it byte for byte at that place; none answers it; an idle session makes no request
// until it is prompted. Both ways: tools that join (on) and tools that leave (off).
import { Array as Arr, Clock, Effect, Option } from "effect"
import { cell, context, kernelCall, printed, prompt, quote, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, type Server } from "../runner/server.ts"

/** The words every notice opens with (mods/kernel/frozen.ts `notice`). */
const NOTICE = "The kernel's tools changed since this session's tool list was written."

/** How many times `word` is in `text`. */
const count = (text: string, word: string) => text.split(word).length - 1

/** One set of sessions: a root, an idle one, a parent and the child it starts, each known by a tag in its first prompt. */
interface Set {
  readonly root: string
  readonly idle: string
  readonly parent: string
  readonly child: string
  readonly tags: { readonly root: string; readonly idle: string; readonly parent: string; readonly child: string }
}

/** What one session did after the restart: its request bodies, the notices they carry, and its replies' text. */
interface Seen {
  readonly requests: number
  readonly carrying: number
  /** The first request carrying the notice has it before its newest user message; every later one starts with the same bytes up to its end. */
  readonly placed: boolean
  /** Where a later request first differs from the first one before the notice's end, when it does. */
  readonly differs: string
}

const said = (server: Server, id: string, word: string) =>
  Effect.andThen(prompt(server, id, `verify: say ${word}`), until(context(server, id), (text) => count(text, word) >= 2, 60_000))

/** Waits until `read` has had no new item for `ms`, at most `cap`. */
const quiet = (read: Effect.Effect<ReadonlyArray<string>>, ms: number, cap: number) =>
  Effect.gen(function* () {
    const state = { length: -1, since: yield* Clock.currentTimeMillis }
    yield* until(Effect.zip(read, Clock.currentTimeMillis), ([items, now]) => {
      if (items.length === state.length) return now - state.since >= ms
      state.length = items.length
      state.since = now
      return false
    }, cap)
  })

/** Opens the set's sessions before the restart: each says one word; the parent starts a child whose cell runs on. */
const open = (server: Server, name: string) =>
  Effect.gen(function* () {
    const tags = { root: `${name}ROOTQ`, idle: `${name}IDLEQ`, parent: `${name}PARENTQ`, child: `${name}CHILDQ` }
    const root = yield* session(server)
    const idle = yield* session(server)
    const parent = yield* session(server)
    yield* said(server, root, tags.root)
    yield* said(server, idle, tags.idle)
    // The child's cell waits just under the kernel's waiting bound, so the restart comes while its turn runs: the
    // server resumes it, the child ends, and its parent hears of it.
    const task = `${kernelCall("await new Promise((done) => setTimeout(done, 3800)); console.log('SLEPT=1')")}\nverify: say ${tags.child}_DONE`
    const child = Option.getOrElse(yield* cell(server, parent, printed("CHILD", `tools.subagent({ agent: "worker", model: "sim/sim-model", description: "Busy child", prompt: ${quote(task)} }).then((h) => h.sessionID)`), "CHILD"), () => "")
    // The child is mid-run: its first request was made, and its cell waits.
    yield* until(server.requests, (bodies) => bodies.some((body) => body.includes(tags.child) && !body.includes(tags.parent)), 30_000)
    return { root, idle, parent, child, tags } satisfies Set
  })

/** Whose a request is: a body holds its session's tag; the parent's also holds its child's task, so a child's is one without the parent's. */
const owners = (tags: Set["tags"]) => ({
  root: (body: string) => body.includes(tags.root),
  idle: (body: string) => body.includes(tags.idle),
  parent: (body: string) => body.includes(tags.parent),
  child: (body: string) => body.includes(tags.child) && !body.includes(tags.parent),
})

const seen = (bodies: ReadonlyArray<string>): Seen => {
  const carrying = bodies.filter((body) => body.includes(NOTICE))
  const first = Option.fromUndefinedOr(carrying[0])
  const placed = Option.match(first, {
    onNone: () => true,
    onSome: (body) => {
      const end = body.indexOf(NOTICE) + NOTICE.length
      const lastUser = body.lastIndexOf('"role":"user"')
      // Every later request carries the same notice before the same message: the bytes from the notice's start to the
      // end of the user message after it.
      const start = body.indexOf(NOTICE)
      const stretch = body.slice(start, body.indexOf("}]", body.indexOf('"role":"user"', end)))
      return lastUser > end && carrying.every((later) => later.includes(stretch) && count(later, NOTICE) === 1)
    },
  })
  const differs = Option.match(first, {
    onNone: () => "",
    onSome: (body) => {
      const end = body.indexOf(NOTICE) + NOTICE.length
      return carrying.slice(1).map((later) => {
        const at = Arr.findFirstIndex(Arr.makeBy(end, (index) => index), (index) => later.charAt(index) !== body.charAt(index))
        return Option.match(at, { onNone: () => "", onSome: (index) => `at ${index}: first ${body.slice(Math.max(0, index - 80), index + 120)} | later ${later.slice(Math.max(0, index - 80), index + 120)}` })
      }).join(" ; ")
    },
  })
  return { requests: bodies.length, carrying: carrying.length, placed, differs }
}

/** Runs a set across a restart to `knobs`: what each session did from the restart until all is quiet, the idle one prompted last. */
const across = (server: Server, set: Set, knobs: typeof DEFAULT_KNOBS) =>
  Effect.gen(function* () {
    const from = (yield* server.requests).length
    yield* server.restart(knobs)
    const fresh = Effect.map(server.requests, (bodies) => bodies.slice(from))
    const own = owners(set.tags)
    // Quiet: no new request for 6 s (whatever the restart left running goes on and ends).
    yield* quiet(fresh, 5000, 90_000)
    const idleBefore = (yield* fresh).filter(own.idle).length
    // This server does not resume a turn a restart cut: the child, cut mid-cell, and its parent, waiting on it, each
    // get a word, as their next input after the restart.
    yield* said(server, set.child, `${set.tags.child}_AFTER`)
    yield* said(server, set.parent, `${set.tags.parent}_AFTER`)
    yield* said(server, set.root, `${set.tags.root}_AFTER`)
    yield* said(server, set.idle, `${set.tags.idle}_AFTER`)
    yield* quiet(fresh, 4000, 30_000)
    const bodies = yield* fresh
    const texts = yield* Effect.forEach([set.root, set.idle, set.parent, set.child], (id) => context(server, id))
    const answered = texts.some((text) => text.includes("no directive; you said - " + NOTICE.slice(0, 20)) || /you said - (- )?tools\./.test(text))
    return {
      idleBefore,
      root: seen(bodies.filter(own.root)),
      idle: seen(bodies.filter(own.idle)),
      parent: seen(bodies.filter(own.parent)),
      child: seen(bodies.filter(own.child)),
      answered,
    }
  })

const KINDS = ["root", "idle", "parent", "child"] as const

const noticeOnce = (name: string, from: boolean): Scenario => ({
  name,
  covers: ["mods/kernel/frozen.ts", "cmd/kernel/server.ts"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const start = { ...DEFAULT_KNOBS, sessionSearch: from }
    if ((yield* server.knobs).sessionSearch !== from) yield* server.restart(start)
    // The control: the same sessions across a restart that changes no tool.
    const control = yield* across(server, yield* open(server, "CTL"), start)
    const changed = yield* across(server, yield* open(server, "CHG"), { ...DEFAULT_KNOBS, sessionSearch: !from })
    const counts = (run: typeof control) => KINDS.map((kind) => `${kind} ${run[kind].requests}`).join(", ")
    return outcomeOf([
      [KINDS.every((kind) => control[kind].carrying === 0), `across a restart that changes no tool, no request carries a notice (${counts(control)})`],
      [KINDS.every((kind) => changed[kind].requests === control[kind].requests), `across the change each session makes as many requests as across no change (changed: ${counts(changed)}; control: ${counts(control)})`],
      [changed.idleBefore === 0 && control.idleBefore === 0, `an idle session makes no request until it is prompted (${changed.idleBefore})`],
      [KINDS.every((kind) => changed[kind].requests > 0 && control[kind].requests > 0), `each session made a request after the restart, so each was put to the test (changed: ${counts(changed)})`],
      [KINDS.every((kind) => changed[kind].requests === 0 || changed[kind].carrying >= 1), `every session that made a request after the change was told (${KINDS.map((kind) => `${kind} ${changed[kind].carrying}/${changed[kind].requests}`).join(", ")})`],
      [KINDS.every((kind) => changed[kind].placed), "the notice first comes just before the newest user message, and every later request carries it byte for byte at that place, once"],
      [!changed.answered && !control.answered, "no reply answers the notice"],
    ], KINDS.flatMap((kind) => Arr.filter([`note: ${kind}'s later request differs ${changed[kind].differs.slice(0, 900)}`], () => changed[kind].differs !== "")))
  }),
})

/** Tools that join (the switch turned on) and tools that leave (turned off). */
export const noticeJoined = noticeOnce("notice-joined", false)
export const noticeLeft = noticeOnce("notice-left", true)
