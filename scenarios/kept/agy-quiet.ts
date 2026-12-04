// A host where agy cannot run stays quiet: with no agy on PATH (a login folder present, and none), and with an agy
// older than the plugin's flags, the server starts with no agy error or warning and no repeated agy line, the pool
// report never lists a login as open (one line, `agy: not set up`, when a login is there), and an agy subagent's
// start answers held with the reason. The server is started again as the other scenarios have it after.
import { Array as Arr, Clock, Effect, FileSystem, Option, Schema } from "effect"
import { cell, printed, session, until } from "../runner/drive.ts"
import { outcomeOf, type Scenario, Scratch } from "../runner/scenario.ts"
import { DEFAULT_KNOBS, type Knobs, type Server } from "../runner/server.ts"

interface Case {
  readonly name: string
  readonly knobs: Knobs
  /** What the pool report says for agy once it has read the host. */
  readonly report: RegExp
  /** The reason an agy subagent's start is held for. */
  readonly reason: RegExp
}

const CASES: ReadonlyArray<Case> = [
  { name: "no agy, a login", knobs: { agy: "absent", login: "signed-in", sessionSearch: true }, report: /agy: not set up/, reason: /agy is not set up on this host/ },
  { name: "no agy, no login", knobs: { agy: "absent", login: "none", sessionSearch: true }, report: /^(?![\s\S]*agy \/ main)/, reason: /no agy login yet/ },
  { name: "an old agy, a login", knobs: { agy: "old", login: "signed-in", sessionSearch: true }, report: /agy: not set up/, reason: /agy is not set up on this host: this agy does not take the plugin's flags/ },
]

/** The agy lines of the logs written since `from` characters: errors and warnings, and any said more than three times. */
export const agyNoise = (logs: string) => {
  // A line is agy's by what it says, not by a path it names: the host's own watcher and loader lines name the plugin's
  // folder (`…/entries/server/acp-agent`), and under load the watcher's 10 s subscribe timeout is logged as an error.
  const lines = logs.split("\n").filter((line) => /agy|acp-agent/i.test(line.replace(/\b(?:directory|path|id|cwd)=\S+/g, "")))
  const loud = lines.filter((line) => /level=(ERROR|WARN)/.test(line))
  const messages = lines.map((line) => /message="([^"]*)"/.exec(line)?.[1] ?? line.replace(/^timestamp=\S+/, ""))
  const counts = new Map<string, number>()
  for (const message of messages) counts.set(message, (counts.get(message) ?? 0) + 1)
  return { loud, repeated: [...counts].flatMap(([message, count]) => Arr.filter([message], () => count > 3)) }
}

/** An agy subagent's start, as its handle first reads: its phase and the reason, else the error. */
const START = `tools.subagent({ agent: "agy", description: "worker agy q1 — quiet (lane: /nonexistent/loop-probe-x/q1)", prompt: "say hi" }).then((h) => [h.observation?.phase?._tag ?? "none", h.observation?.phase?.reason ?? ""].join(" "), (e) => "ERR " + e.message)`

const report = (server: Server, id: string, mark: string) =>
  Effect.map(cell(server, id, printed(mark, 'tools.pool_push({ action: "status" })'), mark), (said) => Option.getOrElse(said, () => ""))

const UsageRecord = Schema.fromJsonString(Schema.Struct({ at: Schema.Number }))

/** When login `main`'s usage was last read, by its record in the plugin's folder (beside the home); 0 when none. */
const usageAt = (server: Server) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(`${server.home.replace(/\/home$/, "")}/acp/usage/main.json`)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(UsageRecord)),
    Effect.map((record) => record.at),
    Effect.orElseSucceed(() => 0),
  )

const quiet = (server: Server, each: Case) =>
  Effect.gen(function* () {
    const before = (yield* server.logs).length
    const startedAt = yield* Clock.currentTimeMillis
    yield* server.restart(each.knobs)
    const id = yield* session(server)
    const first = yield* report(server, id, "POOL1")
    // With a login, the first report starts its usage read; the read's record, written by this start, is the event that
    // it answered (a report asked meanwhile would show it reading).
    if (each.knobs.login === "signed-in") yield* until(usageAt(server), (at) => at >= startedAt, 20_000)
    const settled = yield* until(report(server, id, "POOL2"), (text) => each.report.test(text) && !/agy \/ main · open/.test(text), 20_000)
    const start = Option.getOrElse(
      yield* cell(server, id, printed("AGY", START), "AGY"),
      () => "no answer",
    )
    // Any agy line the start began is logged by the time a later report has round-tripped through the same plugin (the
    // held agy subagent stays active, so the server never settles): read the logs after that report.
    yield* report(server, id, "POOL3")
    const noise = agyNoise((yield* server.logs).slice(before))
    const agyLines = (text: string) => text.split(/\\n|\n/).filter((line) => /agy/.test(line)).join(" | ").slice(0, 300)
    return [
      [!/agy \/ main · open/.test(first), `${each.name}: the first report lists no login as open ("${agyLines(first)}")`],
      [settled.held, `${each.name}: the report says ${each.report.source} ("${agyLines(settled.value)}")`],
      [/^Held /.test(start) && each.reason.test(start), `${each.name}: an agy subagent's start is held with the reason ("${start.slice(0, 240)}")`],
      [noise.loud.length === 0 && noise.repeated.length === 0, `${each.name}: no agy error, warning or repeated line (${[...noise.loud, ...noise.repeated].slice(0, 3).join(" | ") || "none"})`],
    ] as const
  })

export const agyQuiet: Scenario = {
  name: "agy-quiet",
  covers: ["mods/acp-agent/", "cmd/acp-agent/", "scenarios/fake-agy.ts", "mods/pool/", "cmd/pool/"],
  always: false,
  server: true,
  run: Effect.gen(function* () {
    const server = yield* (yield* Scratch).server
    const checks = yield* Effect.forEach(CASES, (each) => quiet(server, each)).pipe(Effect.ensuring(Effect.ignore(server.restart(DEFAULT_KNOBS))))
    return outcomeOf(checks.flat())
  }),
}
