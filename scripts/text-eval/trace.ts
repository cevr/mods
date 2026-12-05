// The runner's trace on a fixture: a tiny repository with three conditions that differ only in their text (C a
// root AGENTS.md; B C plus a domain doc; A B plus a skill in the tree and a global AGENTS.md and a skill in the
// home), run once each against the scripted model (scenarios/runner's), then audited. It prints what reached each
// replicate's system text (bytes, and every line one condition has and another has not), so a caller on a new
// host sees the isolation hold before any real session.
//
//   bun scripts/text-eval/trace.ts --out <empty dir> [--plugins none|all]   (OPENCODE_DEV: the fork's checkout)
import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Config, Console, Duration, Effect, FileSystem, Layer, Match, Option, Path, Schema } from "effect"
import { Command, Flag } from "effect/cli"
import { FetchHttpClient } from "effect/http"
import { modelServer } from "../../scenarios/runner/server.ts"
import { simProvider } from "../../testbeds/gamut/gamut.ts"
import { ledgerOptions } from "../../tests/ledger.ts"
import { exec } from "./run.ts"
import { auditTable } from "./audit.ts"
import { Input, type PluginEntry } from "./spec.ts"
import { auditStep, runStep } from "./steps.ts"

/** The fixture's text, by condition: each line marked so the audit can find it. */
const ROOT_C = "# fixture\n\nA tiny repository for the text eval's trace. Root line C-7f3a: keep commits small.\n"
const DOMAIN = "# The value\n\nDomain line B-91c2: src/value.txt holds the one value this repository serves.\n"
const SKILL = "---\nname: fixture-skill\ndescription: Tree skill A-4d1e, for changing the fixture's value.\n---\n\nSkill body line A-8b0f: change the value in place.\n"
const GLOBAL = "# Global\n\nGlobal line A-2c9d: the home's own instructions.\n"
const HOME_SKILL = "---\nname: home-skill\ndescription: Home skill A-6e3b, installed in the scratch home.\n---\n\nHome skill body A-0a7c.\n"

/** Each condition's text files, added to the base in one commit of its own. */
const CONDITIONS: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, string]>]> = [
  ["C", [["AGENTS.md", ROOT_C]]],
  ["B", [["AGENTS.md", ROOT_C], ["docs/domain.md", DOMAIN]]],
  [
    "A",
    [
      ["AGENTS.md", ROOT_C],
      ["docs/domain.md", DOMAIN],
      [".claude/skills/fixture-skill/SKILL.md", SKILL],
      [".eval-home/.config/opencode/AGENTS.md", GLOBAL],
      [".eval-home/.claude/skills/home-skill/SKILL.md", HOME_SKILL],
    ],
  ],
]

/** The inventory the audit gets: every text file of the fixture and its marked line. */
const INVENTORY = [
  "path\tunique",
  "AGENTS.md\tRoot line C-7f3a: keep commits small.",
  "docs/domain.md\tDomain line B-91c2: src/value.txt holds the one value",
  ".claude/skills/fixture-skill/SKILL.md\tSkill body line A-8b0f: change the value in place.",
  ".config/opencode/AGENTS.md\tGlobal line A-2c9d: the home's own instructions.",
  ".claude/skills/home-skill/SKILL.md\tHome skill body A-0a7c.",
].join("\n")

/** The scripted model's prompt: read the domain doc (none in C: a leak the audit must name), fix the value, commit. */
const PROMPT = [
  'verify: call read {"path":"docs/domain.md"}',
  'verify: call shell {"command":"printf new > src/value.txt && git commit -qam \'fix: the new value\'"}',
  "verify: say done",
].join("\n")

/** The same through the kernel plugin's one tool, which takes the place of the others. */
const KERNEL_PROMPT = [
  'verify: call kernel {"code":"await tools.read({ path: \\"docs/domain.md\\" })"}',
  'verify: call kernel {"code":"await (await tools.shell({ command: \\"printf new > src/value.txt && git commit -qam fix:-the-new-value\\" })).wait()"}',
  "verify: say done",
].join("\n")

/** Every plugin a scratch server may load (scripts/verify.ts's list), with the ledger's store in the scratch home. */
const ALL_PLUGINS = (cmd: string): ReadonlyArray<PluginEntry> => [
  { package: `${cmd}/orchestrate`, options: ledgerOptions("{home}/.local/state/orchestrate") },
  { package: `${cmd}/status`, options: ledgerOptions("{home}/.local/state/orchestrate") },
  { package: `${cmd}/queue`, options: { dir: "{home}/.local/state/opencode-queue" } },
  { package: `${cmd}/wake`, options: { backstop: "off" } },
  ...["guard", "mail", "questions", "escape", "tool-names", "skills", "memory", "cache", "idle-compact", "model-next", "auto-title", "git", "kernel", "stall", "leaf"].map((name) => `${cmd}/${name}`),
]

const git = (cwd: string, args: ReadonlyArray<string>) =>
  exec(["git", "-c", "user.name=fixture", "-c", "user.email=fixture@localhost", ...args], cwd, { PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" }, Duration.minutes(1))

/** The fixture repository: a base, and one commit per condition on it, each on its own branch. */
const fixture = Effect.fn("textEval.trace.fixture")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const write = (name: string, text: string) => Effect.andThen(fs.makeDirectory(path.dirname(`${dir}/${name}`), { recursive: true }), fs.writeFileString(`${dir}/${name}`, text))
  yield* fs.makeDirectory(dir, { recursive: true })
  yield* git(dir, ["init", "-q", "-b", "base"])
  yield* write("src/value.txt", "old\n")
  yield* write("test.sh", "grep -q new src/value.txt\n")
  yield* write(".gitignore", ".setup-ran\n")
  yield* git(dir, ["add", "-A"])
  yield* git(dir, ["commit", "-qm", "base"])
  yield* Effect.forEach(CONDITIONS, ([name, files]) =>
    Effect.gen(function* () {
      yield* git(dir, ["checkout", "-q", "-b", `cond-${name}`, "base"])
      yield* Effect.forEach(files, ([file, text]) => write(file, text))
      yield* git(dir, ["add", "-A"])
      yield* git(dir, ["commit", "-qm", `text: condition ${name}`])
    }),
  )
  yield* git(dir, ["checkout", "-q", "base"])
})

/** The lines each condition's system text has and C's has not, and the other way. */
const versusC = (texts: ReadonlyArray<readonly [string, string]>): ReadonlyArray<string> => {
  const lines = (text: string) => new Set(text.split("\n"))
  const c = lines(Option.getOrElse(Option.map(Arr.findFirst(texts, ([name]) => name === "C"), ([, text]) => text), () => ""))
  return texts.flatMap(([name, text]) => {
    const own = lines(text)
    return [
      ...[...own].flatMap((line) => Arr.filter([`  ${name} only: ${line.slice(0, 140)}`], () => !c.has(line))),
      ...[...c].flatMap((line) => Arr.filter([`  C only (not in ${name}): ${line.slice(0, 140)}`], () => !own.has(line))),
    ]
  })
}

const trace = Command.make(
  "trace",
  {
    out: Flag.String("out").pipe(Flag.withDescription("An empty folder for the fixture and the run")),
    plugins: Flag.Literals("plugins", ["none", "all"]).pipe(Flag.withDefault("none")),
    agent: Flag.String("agent").pipe(Flag.withDescription("The agent the prompt goes to"), Flag.optional),
  },
  Effect.fn("textEval.trace")(function* (flags) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const out = path.resolve(flags.out)
    const fork = yield* Config.String("OPENCODE_DEV")
    const cmd = path.resolve(path.dirname(path.dirname(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))))), "cmd")
    yield* fixture(`${out}/fixture`)
    const model = yield* modelServer
    const task = { base: "base", prompt: Match.value(flags.plugins).pipe(Match.when("all", () => KERNEL_PROMPT), Match.orElse(() => PROMPT)), setup: "touch .setup-ran", acceptance: "sh test.sh", home: ".eval-home", wallMinutes: 5 }
    const input: Input = {
      repository: `${out}/fixture`,
      fork,
      model: "sim/sim-model",
      ...Option.match(flags.agent, { onNone: () => ({}), onSome: (agent) => ({ agent }) }),
      providers: { sim: simProvider(1) },
      relay: { provider: "sim", upstream: `http://127.0.0.1:${model.port}/v1` },
      plugins: Match.value(flags.plugins).pipe(Match.when("all", () => ALL_PLUGINS(cmd)), Match.orElse(() => [])),
      replicates: 1,
      out: `${out}/eval`,
      tasks: [
        { ...task, id: "fixture", conditions: { A: "cond-A", B: "cond-B", C: "cond-C" }, turns: 10 },
        { ...task, id: "cap", conditions: { C: "cond-C" }, turns: 1 },
      ],
    }
    yield* fs.writeFileString(`${out}/input.json`, `${Schema.encodeSync(Schema.fromJsonString(Input))(input)}\n`)
    yield* fs.writeFileString(`${out}/inventory.tsv`, `${INVENTORY}\n`)
    const records = yield* runStep(`${out}/input.json`, Option.none(), Option.none(), 1, false)
    const texts = yield* Effect.forEach(
      records.filter((record) => record.task === "fixture"),
      (record) => Effect.map(fs.readFileString(`${out}/eval/runs/fixture/${record.condition}/1/system.txt`), (text) => [record.condition, text.replaceAll(record.work, "<work>").replaceAll(record.home, "<home>")] as const),
    )
    const audits = yield* auditStep(`${out}/eval/runs`, `${out}/inventory.tsv`)
    yield* Console.log(
      [
        `plugins: ${flags.plugins}, agent: ${Option.getOrElse(flags.agent, () => "(default)")}`,
        ...records.map((record) => `${record.task}/${record.condition}: turns ${record.turns}, capped ${record.capped}, plugin errors ${record.pluginErrors}, run exit ${record.runExit}, acceptance exit ${record.acceptanceExit}, sessions ${record.sessions.length}`),
        ...texts.map(([name, text]) => `system text ${name}: ${new TextEncoder().encode(text).length} B`),
        "system text lines against C (scratch paths as <work> and <home>):",
        ...versusC(texts),
        "audit:",
        ...audits.flatMap(auditTable).map((line) => `  ${line}`),
      ].join("\n"),
    )
  }, Effect.scoped),
)

if (import.meta.main)
  BunRuntime.runMain(Command.run(trace, { version: "1.0.0" }).pipe(Effect.provide(Layer.mergeAll(BunServices.layer, FetchHttpClient.layer))))
