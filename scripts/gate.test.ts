// The merge check's lines (scripts/gate.ts `--merge`): which legs a run runs after a red one, what a red leg is laid to, and
// what the runner gets (scripts/merge-run-lines.ts): every line, green or red, in one file written whole.
import { expect, test } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, FileSystem, Option } from "effect"
import { it } from "effect-bun-test"
import { encodeDeepReport } from "./accept-ledger.ts"
import { linked, mergePlan, ranLines, type Leg, type Runner } from "./gate.ts"
import { mergeLegs, type LegSpec, type Repo } from "./merge-check.ts"
import { clearResult, decodeRunLines, decodeRunResult, encodeRunLines, lawLegs, LawsUnread, logsOf, printedLines, unitLaws, writeResult } from "./merge-run-lines.ts"

const POOL = "mods/pool/fleet.ts"
const LEAF = "cmd/leaf/server.ts"
const CHANGED = [POOL, LEAF, "README.md"]
const HEAD = "3b83aa2d930e4e6b5113d235f63377764a579763"

const repo: Repo = {
  packages: [
    { dir: "mods/pool", name: "@dotfiles/opencode-pool", deps: [] },
    { dir: "cmd/leaf", name: "@dotfiles/opencode-cmd-leaf", deps: [] },
  ],
  tests: ["mods/pool/fleet.test.ts", "cmd/leaf/server.test.ts"],
  reads: () => [],
  loads: (file) => new Set([LEAF].filter(() => file === "scripts/daily.ts")),
  accepts: ["tests/leaf.test.ts"],
  reaches: () => new Set([LEAF]),
}

const spec = (name: string, more: Partial<LegSpec> = {}): LegSpec => ({ name, argv: ["true"], note: "", ...more })
const red = (name: string, more: Partial<Leg> = {}): Leg => ({ ...spec(name), ok: false, exit: 1, output: `${name} said`, seconds: 1.5, ...more })
/** A runner that runs nothing: the named legs exit 1, the others 0. */
const runner = (reds: ReadonlyArray<string>): Runner => (leg) => ({ ...leg, ok: !reds.includes(leg.name), exit: Number(reds.includes(leg.name)), output: "", seconds: 0 })
const junit = (file: string) => `<testsuites><testsuite name="${file}" file="${file}" tests="1" failures="1" errors="0"></testsuite></testsuites>`
const scratch = Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectoryScoped({ prefix: "gate-lines-" }))

const plan = (laws: ReadonlyArray<LegSpec> = []) =>
  mergePlan("base", mergeLegs("base", CHANGED, repo, { bun: "bun", oxlint: "oxlint", typecheck: () => ["check"], projects: ["."], exists: () => true, fork: "/fork" }), CHANGED, laws, Option.some("/reports"))

test("one run holds every line, the specs alone on their budget: what the change selects, what no change selects, the built pair, then the units' laws", () => {
  const { checks, serial } = plan(lawLegs([{ unit: "a", command: "bun test ./a.test.ts" }], Option.some("install")))
  expect(checks.map((leg) => leg.name)).toEqual(["lint", "debt", "types", "waits"])
  expect(serial.map((leg) => leg.name)).toEqual(["specs", "tests", "deep", "accept", "owed", "install", "scenarios", "bun test ./a.test.ts"])
  expect(serial.find((leg) => leg.name === "deep")?.argv.slice(1)).toEqual(["scripts/gate.ts", "--deep", "--reports", "/reports"])
  expect(serial.find((leg) => leg.name === "owed")?.argv.slice(1)).toEqual(["scripts/accept.ts", "--owed", "--settled", "--strict", "--json", "/reports/owed.json"])
})

it.effect("a red leg stops none but those that run on what it makes", () =>
  Effect.gen(function* () {
    const { checks, serial } = plan(lawLegs([{ unit: "a", command: "true" }], Option.some("install")))
    const names = (reds: ReadonlyArray<string>) => Effect.map(Effect.promise(() => linked(runner(reds), checks, serial)), (legs) => legs.map((leg) => leg.name))
    const all = ["link", "calibration", ...checks.map((leg) => leg.name), ...serial.map((leg) => leg.name)]
    expect((yield* names(["lint", "tests", "deep", "accept", "scenarios"])).filter((name) => name !== "calibration")).toEqual(all.filter((name) => name !== "calibration"))
    expect(yield* names(["install"])).not.toContain("scenarios")
    expect(yield* names(["install"])).not.toContain("true")
    expect(yield* names(["link"])).toEqual(["link"])
  }))

it.live.layer(BunServices.layer)("each red leg prints `red <line>: <paths>`, the changed paths what failed in it reads; a green one prints only its exit", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dir = yield* scratch
    yield* fs.writeFileString(`${dir}/tests-0.xml`, junit("mods/pool/fleet.test.ts"))
    yield* fs.writeFileString(`${dir}/deep-tests.xml`, junit("cmd/leaf/server.test.ts"))
    const outcome = { status: "failed" as const, why: "", seconds: 1, log: "", second: false }
    yield* fs.writeFileString(`${dir}/accept.json`, encodeDeepReport({ head: HEAD, host: "h", load: { start: 0, end: 0 }, files: [{ ...outcome, file: "tests/leaf.test.ts" }] }))
    const installs = [POOL, LEAF]
    const ran = yield* ranLines(
      [
        red("link"),
        { ...red("debt"), ok: true, exit: 0 },
        red("types", { reads: installs, output: "scripts/daily.ts(3,1): error TS2322: no\n" }),
        red("tests"),
        red("deep"),
        red("accept"),
        red("owed"),
        red("install", { reads: installs, exit: 7 }),
        red("scenarios", { reads: installs }),
        red("bun test ./a.test.ts", { units: ["a", "b"] }),
      ],
      CHANGED,
      repo,
      dir,
    )
    expect(printedLines(ran)).toEqual([
      "line link: exit 1",
      "line debt: exit 0",
      "line types: exit 1",
      "line tests: exit 1",
      "line deep: exit 1",
      "line accept: exit 1",
      "line owed: exit 1",
      "line install: exit 7",
      "line scenarios: exit 1",
      "line bun test ./a.test.ts: exit 1",
      // The link reads no path of the change: it is nobody's, as a test leg that names no failed file is.
      "red link",
      `red types: ${LEAF}`,
      `red tests: ${POOL}`,
      `red deep: ${LEAF}`,
      `red accept: ${LEAF}`,
      "red owed",
      `red install: ${POOL}, ${LEAF}`,
      // It ended before any verdict: it is laid to all it ran on.
      `red scenarios: ${POOL}, ${LEAF}`,
      "red bun test ./a.test.ts",
    ])
    expect(ran.at(-1)?.units).toEqual(["a", "b"])
  }).pipe(Effect.scoped))

it.live.layer(BunServices.layer)("the result holds every line of a red run with its log, and an earlier run's is gone before the next one's", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const file = `${yield* scratch}/result.json`
    const ran = yield* ranLines([{ ...red("debt"), ok: true, exit: 0 }, red("install", { reads: [POOL] })], CHANGED, repo, "/nonexistent")
    yield* writeResult(file, HEAD, ran)
    const result = Option.getOrThrow(decodeRunResult(yield* fs.readFileString(file)))
    expect(result.head).toBe(HEAD)
    expect(result.lines.map(({ name, exit, seconds, units, paths }) => ({ name, exit, seconds, units, paths }))).toEqual([
      { name: "debt", exit: 0, seconds: 1.5, units: [], paths: [] },
      { name: "install", exit: 1, seconds: 1.5, units: [], paths: [POOL] },
    ])
    expect(yield* Effect.forEach(result.lines, (line) => fs.readFileString(line.log))).toEqual(["debt said", "install said"])
    expect(yield* fs.exists(`${file}.tmp`)).toBe(false)
    yield* clearResult(file)
    expect([yield* fs.exists(file), yield* fs.exists(logsOf(file))]).toEqual([false, false])
  }).pipe(Effect.scoped))

test("a result that is cut short or names no whole commit is no result", () => {
  expect(decodeRunResult('{"head":"3b83aa2d","lines":[]}')).toEqual(Option.none())
  expect(decodeRunResult(`{"head":"${HEAD}","lines":[`)).toEqual(Option.none())
})

test("a command two units give is one line with both units, run once", () => {
  const legs = lawLegs([{ unit: "a", command: "bun x.ts" }, { unit: "b", command: "bun y.ts" }, { unit: "c", command: " bun x.ts " }], Option.none())
  expect(legs.map((leg) => ({ name: leg.name, argv: leg.argv, units: leg.units }))).toEqual([
    { name: "bun x.ts", argv: ["/bin/sh", "-c", "bun x.ts"], units: ["a", "c"] },
    { name: "bun y.ts", argv: ["/bin/sh", "-c", "bun y.ts"], units: ["b"] },
  ])
})

it.live.layer(BunServices.layer)("the units' laws come from the file the runner names; none named is no law, and one that does not read is refused", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const file = `${yield* scratch}/lines.json`
    const laws = [{ unit: "a", command: "true" }]
    yield* fs.writeFileString(file, encodeRunLines({ laws }))
    expect(yield* unitLaws(Option.some(file))).toEqual(laws)
    expect(yield* unitLaws(Option.none())).toEqual([])
    expect(decodeRunLines("{}")).toEqual(Option.none())
    expect(yield* Effect.flip(unitLaws(Option.some(`${file}.gone`)))).toBeInstanceOf(LawsUnread)
  }).pipe(Effect.scoped))
