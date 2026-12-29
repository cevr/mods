// A child's progress line starts no turn in its root and is read once, at the root's next turn; what a root acts on (a
// hand-back, a question) still starts one. On a ledger across a process (held-ledger.ts), as the host's is: the rows a
// call moved are noted once the root's turn ends, which is where a `resume: false` steer cost a turn. A turn here is one
// execution of the root: what a line costs is an execution, whatever number of requests it makes.
import { Plugin } from "@opencode/plugin/effect"
import { SessionID } from "@opencode/schema/session-id"
import { describe } from "bun:test"
import { Array as Arr, Effect, Option, Predicate } from "effect"
import { expect, it } from "effect-bun-test"
import { ASK_ORCHESTRATOR } from "@dotfiles/opencode-orchestrate/asking"
import { PROGRESS, progressLine } from "@dotfiles/opencode-orchestrate/opencode/progress-line"
import { requestName } from "@dotfiles/opencode-orchestrate/run-docs"
import * as Plugins from "../../sim/plugins.ts"
import { held, type Held } from "./held-ledger.ts"
import { boot, HAND_BACK, type Input, ORCHESTRATE, encodeProbe, PROBE, putDoc, requestHeadFor, WORK } from "./orch-tools-world.ts"

type Item = { readonly type: string; readonly text?: string; readonly metadata?: unknown }
/** The unit rows' lines among a session's messages or inbox, by the state each carries. */
const linesIn = (items: ReadonlyArray<Item>) =>
  items.flatMap((item) => Option.toArray(Option.liftPredicate(item, (each) => each.type === "synthetic" && Predicate.isObject(each.metadata) && "state" in each.metadata && each.metadata.state === PROGRESS))).map((item) => item.text ?? "")

const booted = Effect.gen(function* () {
  const switched: Array<Held> = []
  const run = yield* boot(1, true, {
    unitsAnswer: true,
    ledger: (memory) => {
      const made = held(memory)
      switched.push(made.held)
      return made.layer
    },
  })
  const ledger = yield* Effect.orDie(Effect.fromOption(Arr.head(switched)))
  yield* run.world.load(Plugins.queue(), { directory: WORK })
  yield* run.world.load(Plugins.questions, { directory: WORK })
  yield* ledger.open
  // A turn's end is where the host asks its plugins `experimental.idle`: counted, it is the turns a session had.
  const ended: Array<string> = []
  yield* run.world.load(
    Plugin.define({ id: "test.turns", effect: (ctx) => ctx.session.hook("experimental.idle", (event) => Effect.sync(() => { ended.push(event.sessionID) })) }),
    { directory: WORK },
  )
  const root = yield* run.world.session(WORK, { title: "progress lines" })
  const turns = () => ended.filter((sessionID) => sessionID === root).length
  const quiet = () => [...run.world.sessions.values()].every((session) => !session.running)
  const waiting = () => linesIn(run.world.sessions.get(root)?.inbox ?? [])
  const read = () => linesIn(run.world.messages(root))
  /** One call of the root's, in a turn of its own, waited out until every session is idle. */
  const ask = (input: Input, name: string = ORCHESTRATE) =>
    Effect.gen(function* () {
      yield* run.world.prompt(root, `${PROBE}${encodeProbe({ name, input })}`)
      yield* run.world.until(quiet, 60_000)
      yield* run.world.advance(5_000)
    })
  return { run, ledger, root, turns, quiet, waiting, read, ask }
})

/** The implementor's start of `unit`, whose hand-back is ready. */
const startOf = (unit: string): Input => ({
  agent: "implementor",
  step: { run: "repository", unit, round: 1 },
  description: `work on ${unit}`,
  prompt: `${HAND_BACK} implementor ${unit} r1: ready ${requestName(1)}`,
  background: true,
})

/** `count` progress lines to `sessionID` through the module, at once. */
const sent = (sessionID: string, count: number) =>
  Plugin.define({
    id: "test.lines",
    effect: (ctx) =>
      Effect.forEach(
        Arr.makeBy(count, (index) => progressLine({ sessionID, text: `line ${index}`, id: `line:${index}`, metadata: { record: { index } } })),
        (line) => ctx.session.synthetic({ ...line, sessionID: SessionID.make(line.sessionID), metadata: { ...line.metadata } }).pipe(Effect.orDie),
        { discard: true },
      ),
  })

describe("a child's progress line", () => {
  it.scopedLive("the line noted as the root's turn ends starts no turn; the next turn reads it once, across a restart too", () =>
    Effect.gen(function* () {
      const { run, root, turns, waiting, read, ask } = yield* booted
      yield* ask({ action: "lane", unit: "read-once" })
      expect({ turns: turns(), waiting: waiting(), read: read() }).toEqual({ turns: 1, waiting: ["read-once: new r0"], read: [] })
      yield* run.world.down
      yield* run.world.up
      yield* run.world.advance(5_000)
      expect({ turns: turns(), waiting: waiting(), read: read() }).toEqual({ turns: 1, waiting: ["read-once: new r0"], read: [] })
      yield* run.probe(root, "sim", {})
      yield* run.probe(root, "sim", {})
      expect({ turns: turns(), waiting: waiting(), read: read() }).toEqual({ turns: 3, waiting: [], read: ["read-once: new r0"] })
    }),
  )

  it.scopedLive("many lines to an idle root start no turn, and its next turn reads every one once, in order", () =>
    Effect.gen(function* () {
      const { run, root, turns, waiting, read } = yield* booted
      const lines = Arr.makeBy(5, (index) => `line ${index}`)
      yield* run.world.load(sent(root, lines.length), { directory: WORK })
      yield* run.world.advance(60_000)
      expect({ turns: turns(), waiting: waiting(), read: read() }).toEqual({ turns: 0, waiting: lines, read: [] })
      yield* run.probe(root, "sim", {})
      expect({ turns: turns(), waiting: waiting(), read: read() }).toEqual({ turns: 1, waiting: [], read: lines })
    }),
  )

  it.scopedLive("a question of a child starts one turn, which reads the line that waited", () =>
    Effect.gen(function* () {
      const { run, root, turns, read, ask } = yield* booted
      yield* ask({ action: "lane", unit: "asks" })
      const before = turns()
      const child = yield* run.world.session(WORK, { parentID: root, title: "asker", agent: "worker" })
      yield* run.world.prompt(child, `${PROBE}${encodeProbe({ name: ASK_ORCHESTRATOR, input: { questions: [{ question: "Which port?", assume: "8080" }] } })}`)
      yield* run.world.advance(20_000)
      expect({ turns: turns() - before, read: read() }).toEqual({ turns: 1, read: ["asks: new r0"] })
    }),
  )

  it.scopedLive("a child's report that comes while a line waits starts one turn, which reads both", () =>
    Effect.gen(function* () {
      const { run, root, turns, waiting, read, ask } = yield* booted
      yield* ask({ action: "lane", unit: "reports" })
      const before = turns()
      const child = yield* run.world.session(WORK, { parentID: root, title: "reporter", agent: "worker" })
      yield* run.world.prompt(child, "go")
      yield* run.world.advance(20_000)
      const reports = run.world.messages(root).filter((message) => message.type === "synthetic" && message.metadata["source"] === "subagent").length
      expect({ turns: turns() - before, reports, waiting: waiting(), read: read() }).toEqual({ turns: 1, reports: 1, waiting: [], read: ["reports: new r0"] })
    }),
  )

  // The rows of a start and of its hand-back land at any point of the root's turn, its end, the child's run and its
  // report: wherever the ledger's writes land, the root's turns are the start, the hand-back and nothing for a line.
  it.scopedLive("wherever a line lands beside a hand-back, the hand-back starts its one turn and no line is lost or read twice", () =>
    Effect.gen(function* () {
      const seen = yield* Effect.forEach(Arr.makeBy(16, (index) => index * 250), (delay) =>
        Effect.gen(function* () {
          const { run, ledger, root, turns, quiet, waiting, read, ask } = yield* booted
          yield* ask({ action: "lane", unit: "races" })
          putDoc(run, "races", requestName(1), `Head: ${requestHeadFor("races", 1)}\n`, run.world.now())
          yield* ledger.close
          const before = turns()
          yield* run.world.prompt(root, `${PROBE}${encodeProbe({ name: "subagent", input: startOf("races") })}`)
          yield* run.world.advance(delay)
          yield* ledger.open
          yield* run.world.until(quiet, 60_000)
          yield* run.world.advance(5_000)
          const reports = run.world.messages(root).filter((message) => message.type === "synthetic" && message.metadata["source"] === "subagent").length
          const lines = read()
          return {
            delay, turns: turns() - before, reports, waiting: waiting(),
            // The host cancels an input it drops: none was. Two moves whose writes land together are one line, the newer state.
            dropped: run.world.trace().includes("session.inbox.cancelled"),
            twice: lines.length - new Set(lines).size,
            first: lines[0] ?? "", last: lines.at(-1) ?? "",
          }
        }).pipe(Effect.scoped))
      // Three turns: the start's, the hand-back's, and the nudge of a root idle with a unit to verify.
      const expected: typeof seen = Arr.map(seen, ({ delay }) => ({ delay, turns: 3, reports: 1, waiting: [], dropped: false, twice: 0, first: "races: new r0", last: "races: verify r1" }))
      expect(seen).toEqual(expected)
    }),
  )
})
