// Reply links (mods/prime/links.ts, tui/links.tsx) on the simulated TUI: the
// fork's real TUI with Prime loaded by path, in front of the server double,
// whose `rpc` stands in for Prime's server half (`LINKS`, the same answers
// opencode/link-resolver.ts gives on real files, proved apart in its own test).
// A reply names an existing Markdown file, a missing one, a commit on the
// default branch, a commit only on a lane, and a pull request URL:
//
// - the four real ones draw as tokens (underlined, same characters, nothing
//   reflows), the missing path as typed; the file carries its `file://`
//   hyperlink and the missing path none;
// - a click on each, in a Rex pane (the TUI's REX_SESSION/REX_BLOCK, Rex's tool
//   the fake cmd/prime/fake-rex/rex), splits a pane beside it running the fake
//   Leaf with the argv stated here, in the target's folder;
// - a target gone since it was drawn opens nothing;
// - outside a Rex pane a click says so in one toast and starts nothing.
import { TextAttributes } from "@opentui/core"
import * as TuiDirs from "../../decider/tui-dirs.ts"
import { Candidate, Resolution, ResolveInput } from "@dotfiles/opencode-prime/links"
import { Array as Arr, Config, ConfigProvider, Effect, FileSystem, Option, Path, Schema } from "effect"
import { hostServices } from "../../sim/host-services.ts"
import * as App from "../../sim-tui/app.ts"
import { type Model, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-links.sim.test.tsx"
/** Seeds this file runs: sim-tui's measured headroom rule (a file keeps half its 5 s of CPU). */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 110, height: 36 }

App.bootTest(BOOT)

const ASK = "Where did the plan and the fix go?"
const LANDED = "4f3c2a1b".padEnd(40, "5")
const LANE = "9e8d7c6a".padEnd(40, "6")
const PULL = "https://github.com/cevr/dotfiles/pull/12"
const REPLY = [
  "The plan is in docs/plan.md and docs/missing.md is gone.",
  "",
  `The fix landed as ${LANDED.slice(0, 8)} and the lane holds ${LANE.slice(0, 8)} still.`,
  "",
  `Review it at ${PULL} today.`,
].join("\n")
const model: Model = ({ step }) => [[text(REPLY)]][step] ?? []
const HOST = "simhost"

const decodeInput = Schema.decodeUnknownOption(ResolveInput)

/** The server half's answers, as link-resolver.ts gives them for such a project; `gone` names paths since removed. */
const resolver = (gone: ReadonlyArray<string>) => (candidate: Candidate, directory: string): Resolution => {
  if (candidate._tag === "Path" && candidate.path === "docs/plan.md" && !gone.includes(candidate.path)) return Resolution.cases.File.make({ path: `${directory}/docs/plan.md` })
  if (candidate._tag === "Hash" && LANDED.startsWith(candidate.raw)) return Resolution.cases.Commit.make({ sha: LANDED, checkout: directory, parent: true, base: "origin/main", landed: true })
  if (candidate._tag === "Hash" && LANE.startsWith(candidate.raw)) return Resolution.cases.Commit.make({ sha: LANE, checkout: `${directory}-lane`, parent: true, base: "origin/main", landed: false })
  return Resolution.cases.Missing.make({})
}

/** The env the plugins read (decider/tui-dirs.ts): the file's dirs, and with `pane` a Rex pane whose tool is the fake. */
const withEnv = <A, E, R>(pane: Option.Option<string>, body: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const dirs = TuiDirs.dirs()
      const rex = Option.match(pane, { onNone: () => ({}), onSome: (bin) => ({ REX_SESSION: "session:sim", REX_BLOCK: "block:sim", REX_BIN_DIR: bin }) })
      return TuiDirs.install(
        ConfigProvider.fromEnv({ env: { HOME: dirs.home, XDG_STATE_HOME: dirs.state, XDG_DATA_HOME: dirs.data, XDG_CONFIG_HOME: dirs.config, XDG_CACHE_HOME: dirs.cache, ...rex } }),
      )
    }),
    () => body,
    (undo) => Effect.sync(undo),
  )

/** Where the fake Rex and the fake Leaf write: this process's TMPDIR (the scratch home's). */
const scratch = Effect.map(
  Config.String("TMPDIR").pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv())),
  (dir) => ({ rex: `${dir}/fake-rex.log`, leaf: `${dir}/fake-leaf.argv` }),
)

const readOr = (fs: FileSystem.FileSystem, file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""))
const remove = (fs: FileSystem.FileSystem, file: string) => fs.remove(file, { force: true }).pipe(Effect.orDie)

/** The cell a stretch of text starts at on screen. */
const cellOf = (shown: ReadonlyArray<string>, needle: string) => {
  const y = shown.findIndex((line) => line.includes(needle))
  return { x: Math.max(0, Option.getOrElse(Option.fromNullishOr(shown[y]), () => "").indexOf(needle)), y }
}

/** Whether every cell of `needle` on screen draws underlined. */
const underlined = (frame: App.Frame, needle: string) => {
  const at = cellOf(App.textOf(frame), needle)
  const spans = Option.getOrElse(Option.fromNullishOr(frame.lines[at.y]), () => ({ spans: [] })).spans
  const cells = spans.flatMap((span) => Array.from(span.text, () => (span.attributes & TextAttributes.UNDERLINE) !== 0))
  return at.y >= 0 && cells.slice(at.x, at.x + needle.length).every(Boolean) && cells.slice(at.x, at.x + needle.length).length === needle.length
}

/** <leader>o (ctrl+x, then o) from the prompt: the open-link list as drawn, closed again with Escape. */
const listed = Effect.fn("listed")(function* (tui: App.Tui) {
  yield* tui.press({ name: "x", ctrl: true })
  yield* tui.press({ name: "o" })
  yield* tui.until("the list", (shown) => shown.join("\n").includes("Open in Leaf"), 3000)
  const shown = tui.text().join("\n")
  yield* tui.press({ name: "escape" })
  yield* tui.until("the list closed", (frame) => !frame.join("\n").includes("Open in Leaf"), 3000)
  return shown
})

/**
 * Plays the reply, then clicks each of `clicks` in turn, reading what Rex and Leaf were asked each time; with
 * `goneAtPress`, docs/plan.md is gone once the reply has drawn (the press asks again).
 */
const play = (seed: number, pane: boolean, clicks: ReadonlyArray<string>, goneAtPress: boolean, leader = false) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const state = { gone: Arr.empty<string>() }
    const files = yield* scratch
    const directory = { seen: "" }
    const rpc = (call: { readonly rpcID: string; readonly method: string; readonly input: unknown }) =>
      Option.flatMap(
        Option.filter(decodeInput(call.input), () => call.rpcID === "dotfiles-opencode.prime.links"),
        (asked) => {
          directory.seen = asked.directory
          return Option.some({ host: HOST, resolutions: asked.candidates.map((candidate) => resolver(state.gone)(candidate, asked.directory)) })
        },
      )
    return yield* withEnv(
      Option.liftPredicate(path.resolve("cmd/prime/fake-rex"), () => pane),
      App.seed(BOOT, { key: `prime-links-${pane}-${goneAtPress}-${leader}-${clicks.length}`, seed, model, rpc, title: () => "links" }, (tui) =>
        Effect.gen(function* () {
          yield* tui.type(ASK)
          yield* tui.press({ name: "enter" })
          yield* tui.until("reply", (shown) => shown.join("\n").includes("today."))
          yield* tui.until("tokens", () => ["docs/plan.md", LANDED.slice(0, 8), LANE.slice(0, 8), PULL].every((needle) => underlined(tui.frame(), needle)))
          const drawn = { text: tui.text(), frame: tui.frame() }
          const plan = cellOf(drawn.text, "docs/plan.md")
          const missing = cellOf(drawn.text, "docs/missing.md")
          const links = { plan: tui.linkAt(plan.x, plan.y), missing: tui.linkAt(missing.x, missing.y) }
          state.gone = Arr.filter(["docs/plan.md"], () => goneAtPress)
          // With `leader`, <leader>o (ctrl+x, then o) from the prompt: the open-link list.
          const picker = yield* Effect.when(listed(tui), Effect.succeed(leader))
          const pressed: Array<{ readonly rex: string; readonly leaf: string; readonly shown: string }> = []
          yield* Effect.forEach(clicks, (needle) =>
            Effect.gen(function* () {
              yield* remove(fs, files.rex)
              yield* remove(fs, files.leaf)
              const at = cellOf(tui.text(), needle)
              yield* tui.mouse({ action: "move", ...at })
              yield* tui.mouse({ action: "down", ...at })
              yield* tui.mouse({ action: "up", ...at })
              // Real child processes (fake-rex -> fake-leaf.sh) run on wall time, not virtual time.
              yield* App.within([{ what: "the press", done: () => /Leaf: |No Rex pane|no longer there|did not open/.test(tui.text().join("\n")) }], tui.settle, 10_000)
              pressed.push({ rex: (yield* readOr(fs, files.rex)).trim(), leaf: (yield* readOr(fs, files.leaf)).trim(), shown: tui.text().join("\n") })
              yield* tui.advance(6000)
            }),
          )
          return { drawn, links, picker, pressed, directory: directory.seen }
        }),
      ),
    )
  })

seeded("the four real targets draw as tokens as wide as their source, the missing path as typed; the file carries its hyperlink", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* play(seed, true, [], false)
    const shown = run.drawn.text.join("\n")
    REPLY.split("\n").filter((line) => line !== "").forEach((line) => expect(shown).toContain(line))
    expect(["docs/plan.md", LANDED.slice(0, 8), LANE.slice(0, 8), PULL].map((needle) => underlined(run.drawn.frame, needle))).toEqual([true, true, true, true])
    expect(underlined(run.drawn.frame, "docs/missing.md")).toBe(false)
    expect(run.links.plan).toEqual(Option.some(`file://${HOST}${run.directory}/docs/plan.md`))
    expect(run.links.missing).toEqual(Option.none())
  }).pipe(Effect.provide(hostServices)),
)

seeded("<leader>o from the prompt lists the reply's links to open in Leaf", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* play(seed, true, [], false, true)
    const shown = Option.getOrElse(run.picker, () => "")
    expect(shown).toContain("Open in Leaf")
    // Each real target a row of the list: its source, then its label.
    expect(shown).toContain(`docs/plan.md ${run.directory}/docs/plan.md`)
    expect(shown).toContain(`${PULL} https://`)
    ;[LANDED, LANE].forEach((sha) => expect(shown).toContain(`${sha.slice(0, 8)} ${sha.slice(0, 12)} · `))
  }).pipe(Effect.provide(hostServices)),
)

seeded("a click on each opens the fake Leaf beside the TUI's pane with the stated argv, in the target's folder", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* play(seed, true, ["docs/plan.md", LANDED.slice(0, 8), LANE.slice(0, 8), PULL], false)
    const dir = run.directory
    const split = (cwd: string, argv: ReadonlyArray<string>) =>
      ["split -s session:sim -b block:sim --split=right --ratio=40 --label=leaf --focus=false -c", cwd, "--json -- leaf", ...argv].join(" ")
    expect(run.pressed.map((press) => press.rex)).toEqual([
      split(dir, ["open", `${dir}/docs/plan.md`]),
      split(dir, ["diff", "--range", `${LANDED}^..${LANDED}`]),
      split(`${dir}-lane`, ["diff", "--range", `origin/main...${LANE}`]),
      split(dir, ["pr", PULL]),
    ])
    expect(run.pressed.map((press) => press.leaf.split("\n"))).toEqual([
      ["open", `${dir}/docs/plan.md`],
      ["diff", "--range", `${LANDED}^..${LANDED}`],
      ["diff", "--range", `origin/main...${LANE}`],
      ["pr", PULL],
    ])
  }).pipe(Effect.provide(hostServices)),
)

seeded("a target gone since it was drawn opens nothing, and says so", ({ seed, expect }) =>
  Effect.gen(function* () {
    // Drawn while the file is there, pressed after it went: the press asks again and opens nothing.
    const run = yield* play(seed, true, ["docs/plan.md"], true)
    expect(underlined(run.drawn.frame, "docs/plan.md")).toBe(true)
    expect(run.pressed[0]?.rex).toBe("")
    expect(run.pressed[0]?.leaf).toBe("")
    expect(run.pressed[0]?.shown).toContain("docs/plan.md is no longer there")
  }).pipe(Effect.provide(hostServices)),
)

seeded("outside a Rex pane a click says so in one toast and starts nothing", ({ seed, expect }) =>
  Effect.gen(function* () {
    const run = yield* play(seed, false, ["docs/plan.md"], false)
    expect(run.pressed[0]?.rex).toBe("")
    expect(run.pressed[0]?.leaf).toBe("")
    expect(run.pressed[0]?.shown).toContain("No Rex pane here")
  }).pipe(Effect.provide(hostServices)),
)

App.closeTest()
