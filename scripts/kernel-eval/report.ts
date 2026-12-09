// The report: a row per task and engine, the totals per engine, the failure classes with their counts, every Luau
// failure's cell and answer verbatim, and what to change, ranked by how many Luau failures each change would have
// spared, each naming the description text or the worker behaviour and the episodes that show it.
import { Array as Arr, Match, Option, Order } from "effect"
import { CLASSES } from "./classify.ts"
import type { CellRecord, Engine, EpisodeResult } from "./episode.ts"

const ENGINES: ReadonlyArray<Engine> = ["bun", "luau"]

/** What each failure class asks of the Luau engine, in the description's words or the worker's behaviour. */
const CHANGES = new Map<string, string>(Object.entries({
  "missing-helper":
    "Worker: answer `tools.list()` and `tools.docs(name)` from the catalog the description froze (the line-JSON `open` can carry it), or description: open the \"Not on this engine\" line (LUAU_MISSING) with what to do instead: \"the tools are the list below; there is no tools.list or tools.docs\".",
  "no-handles":
    "Worker: give `tools.shell` a result with `wait`, `read` and `kill` (the Bun worker's shell-handle.ts over the same shell actions), or description: say in LUAU_CALLS how to wait on a background command: `tools.shell({ action = \"wait\", id = h.id, ms = 20000 })`.",
  "no-attach": "Worker: carry attach over the line-JSON protocol (a frame naming the files), or description: say where an image goes instead.",
  "bindings-lost":
    "Worker and host: keep data globals across a restart (the host stores values for Bun; the line-JSON `snapshot` stores names only), or description: make the restart notice (\"the first result after one names each global it lost\") say to rebuild them from their files.",
  worker: "Worker: the failure was the worker's own (lost, cut, out of compute); see the answers below.",
  syntax: "Description: one line of the Luau that differs from TypeScript, where the model slipped (`~=` not `!=`, `..` joins strings, `local`, 1-based tables, `string.split` exists, no JSON library).",
  idiom: "Description: name the idioms the model reached for and missed (the slips below), next to the call example in LUAU_CALLS.",
  "tool-failed": "Neither, mostly: a failed tool call the model met and recovered from (the recover task wants one). Change nothing unless the answers below show a call the description taught wrong.",
  other: "Read the answers below: no rule names them yet.",
}))

const seconds = (ms: number) => (ms / 1000).toFixed(1)
const tokens = (result: EpisodeResult) => `${result.usage.input}/${result.usage.output}/${result.usage.cacheWrite}/${result.usage.cacheRead}`
const failed = (result: EpisodeResult) => result.cells.filter((cell) => !cell.ok)
const yesNo = (value: boolean) => Match.value(value).pipe(Match.when(true, () => "yes"), Match.orElse(() => "no"))
const fence = (text: string) => ["~~~~", text, "~~~~"].join("\n")
const classOf = (cell: CellRecord) => Option.getOrElse(Option.map(cell.failure, (failure) => failure.id), () => "")

const row = (result: EpisodeResult) =>
  `| ${result.task} | ${result.engine} | ${yesNo(result.passed)} | ${result.stop} | ${result.cells.length} | ${failed(result).length} | ${result.requests} | ${tokens(result)} | ${seconds(result.wallMs)} | ${result.restarts} | ${result.maxInFlight} |`

const totals = (results: ReadonlyArray<EpisodeResult>, engine: Engine) => {
  const mine = results.filter((result) => result.engine === engine)
  const sum = (of: (result: EpisodeResult) => number) => mine.reduce((total, result) => total + of(result), 0)
  return `| ${engine} | ${mine.filter((result) => result.passed).length}/${mine.length} | ${sum((result) => result.cells.length)} | ${sum((result) => failed(result).length)} | ${sum((result) => result.requests)} | ${sum((result) => result.usage.input)}/${sum((result) => result.usage.output)}/${sum((result) => result.usage.cacheWrite)}/${sum((result) => result.usage.cacheRead)} | ${seconds(sum((result) => result.wallMs))} |`
}

const classCounts = (results: ReadonlyArray<EpisodeResult>) =>
  CLASSES.map((each) => {
    const count = (engine: Engine) => results.filter((result) => result.engine === engine).flatMap(failed).filter((cell) => classOf(cell) === each.id).length
    return { ...each, bun: count("bun"), luau: count("luau") }
  })

const luauFailures = (results: ReadonlyArray<EpisodeResult>) =>
  results
    .filter((result) => result.engine === "luau")
    .flatMap((result) =>
      failed(result).map((cell) =>
        [`### ${result.task}, cell ${cell.index + 1} (turn ${cell.turn + 1}): ${Option.getOrElse(Option.map(cell.failure, (failure) => `${failure.owner}: ${failure.label}`), () => "unclassified")}`, "", fence(cell.code), "", "Answer:", "", fence(cell.answer), ""].join("\n"),
      ),
    )

/** The tasks that passed on Bun and not on Luau, with the grader's failed checks. */
const gaps = (results: ReadonlyArray<EpisodeResult>) =>
  results
    .filter((result) => result.engine === "luau" && !result.passed)
    .flatMap((result) =>
      Arr.filter(
        [`- ${result.task}: ${result.checks.filter((check) => !check.ok).map((check) => check.detail).join("; ")} (stop: ${result.stop}${Match.value(result.stopDetail).pipe(Match.when("", () => ""), Match.orElse((detail) => `, ${detail}`))})`],
        () => results.some((other) => other.engine === "bun" && other.task === result.task && other.passed),
      ),
    )

const changes = (results: ReadonlyArray<EpisodeResult>) => {
  const luau = results.filter((result) => result.engine === "luau")
  const ranked = Arr.sort(
    classCounts(results).filter((each) => each.luau > 0),
    Order.mapInput(Order.flip(Order.Number), (each: { readonly luau: number }) => each.luau),
  )
  return ranked.map((each, index) => {
    const shown = luau.flatMap((result) => failed(result).filter((cell) => classOf(cell) === each.id).map((cell) => `${result.task} cell ${cell.index + 1}`))
    return `${index + 1}. **${each.label}** (${each.owner}; ${each.luau} Luau failures against ${each.bun} on Bun): ${Option.getOrElse(Option.fromUndefinedOr(CHANGES.get(each.id)), () => "")} Shown by: ${shown.join(", ")}.`
  })
}

/** The whole report; `header` names the model, the transport and the spend. */
export const report = (results: ReadonlyArray<EpisodeResult>, header: string): string => {
  const byTask = Arr.sort(results, Order.combine(Order.mapInput(Order.String, (result: EpisodeResult) => result.task), Order.mapInput(Order.String, (result: EpisodeResult) => result.engine)))
  const ranked = changes(results)
  const gap = gaps(results)
  return [
    "# Kernel eval: the Luau engine against the Bun engine",
    "",
    header,
    "",
    "## Episodes",
    "",
    "Tokens are input/output/cache write/cache read. In flight: the most tool calls a cell had running at once.",
    "",
    "| task | engine | passed | stop | cells | failed cells | requests | tokens | wall s | restarts | in flight |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...byTask.map(row),
    "",
    "## Totals",
    "",
    "| engine | passed | cells | failed cells | requests | tokens | wall s |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...ENGINES.map((engine) => totals(results, engine)),
    "",
    "## Failure classes",
    "",
    "| class | owner | bun | luau |",
    "| --- | --- | --- | --- |",
    ...classCounts(results).map((each) => `| ${each.label} | ${each.owner} | ${each.bun} | ${each.luau} |`),
    "",
    "## What to change",
    "",
    ...Match.value(ranked.length + gap.length).pipe(Match.when(0, () => ["Nothing: no Luau cell failed and no task passed on Bun alone."]), Match.orElse(() => ranked)),
    ...Match.value(gap.length).pipe(Match.when(0, () => []), Match.orElse(() => ["", "Tasks Bun passed and Luau did not:", "", ...gap])),
    "",
    "## Every Luau failure",
    "",
    ...Match.value(luauFailures(results)).pipe(Match.when((all) => all.length === 0, () => ["None."]), Match.orElse((all) => all)),
    "",
  ].join("\n")
}
