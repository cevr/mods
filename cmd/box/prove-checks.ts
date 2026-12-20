// What the proofs (prove.ts, prove-agy.ts) check of a run on the built host: the law's checks (real-host.test.ts),
// read for a real box as well as the fake. "In the box" is: not the home workspace, and no box refusal.
import { Option } from "effect"
import type { Checked, Ran } from "./prove-run.ts"

const check = (item: string, pass: boolean, detail: string): Checked => ({ item, pass, detail: detail.slice(0, 1200) })
const resultsOf = (ran: Ran, name: string) => Option.getOrElse(Option.fromUndefinedOr(ran.result.results[name]), (): ReadonlyArray<string> => [])
const inBox = (ran: Ran, said: string) => said !== "" && !said.includes("box:") && !said.includes(ran.workspace + "\n") && !said.includes(ran.workspace + '"')

/** Each child's session, as the root's cell said it started it (its description is the child's name). */
const sessionOf = (ran: Ran, name: string) =>
  Option.fromUndefinedOr(
    resultsOf(ran, "root")
      .flatMap((said) => said.split("\n"))
      .map((line) => /"sessionID":"(ses_[A-Za-z0-9]+)","description":"([^"]*)"/.exec(line))
      .find((found) => found?.[2] === name)?.[1],
  )
/** The box made for that child: the create whose lineage names its session. */
const boxFor = (ran: Ran, name: string) =>
  Option.flatMap(sessionOf(ran, name), (session) =>
    Option.fromUndefinedOr(ran.calls.find((call) => call.argv[0] === "create" && call.argv.includes(`opencode_box_session=${session}`))?.argv.find((_, index, argv) => argv[index - 1] === "--name")),
  )

/** One create and one rm per boxed child, each rm after that child's last step. */
export const boxesChecked = (ran: Ran, children: ReadonlyArray<string>): ReadonlyArray<Checked> => {
  const creates = ran.calls.filter((call) => call.argv[0] === "create").map((call) => call.argv[call.argv.indexOf("--name") + 1] ?? "")
  const rms = ran.calls.filter((call) => call.argv[0] === "rm").map((call) => call.argv[1] ?? "")
  return [
    check("one create per boxed child", creates.length === children.length && new Set(creates).size === creates.length, `creates: ${creates.join(", ")}`),
    check("each box removed once", rms.toSorted().join(",") === creates.toSorted().join(","), `rms: ${rms.join(", ")}`),
    ...children.map((name) => {
      const box = Option.getOrElse(boxFor(ran, name), () => "none")
      const removed = Option.fromUndefinedOr(ran.calls.find((call) => call.argv[0] === "rm" && call.argv[1] === box))
      const done = Option.getOrElse(Option.fromUndefinedOr(ran.result.doneAt[name]), () => Infinity)
      return check(`${name}'s box (${box}) removed after its last step`, Option.exists(removed, (call) => call.at >= done), `removed: ${Option.getOrElse(Option.map(removed, (call) => String(call.at)), () => "never")}, done: ${done}`)
    }),
  ]
}

/** The agy child's cell: in its box, a job there, the home-only tool at home, its commit home after hand-back. */
export const agyChecked = (ran: Ran): ReadonlyArray<Checked> => {
  const said = resultsOf(ran, "G")[0] ?? ""
  return [
    check("the agy run finished with no problem", ran.result.problems.length === 0 && said !== "", `problems: ${ran.result.problems.join("; ")}; the root said: ${resultsOf(ran, "root").join("\n")}; ${ran.said}`),
    check("agy's cell ran in its box", /where=\//.test(said) && !said.includes(`where=${ran.second}`), said.slice(-1200)),
    check("agy's cell's job ran in its box", said.includes("agy-job-42") && !said.includes("box: "), said.slice(-1200)),
    check("agy's cell's home-only tool answered at home", /todo=[^"\\]/.test(said) && !said.includes("todo=Error") && !said.includes("todo=box:"), said.slice(-1200)),
    check("agy's cell committed in its box", said.includes("commit=committed"), said.slice(-1200)),
    check("agy's commit came home", ran.secondLog.split("\n").includes("agy commit"), ran.secondLog),
  ]
}

/** The law's checks of A, B and D. */
export const childrenChecked = (ran: Ran): ReadonlyArray<Checked> => {
  const [first = "", direct = "", tools = "", after = ""] = resultsOf(ran, "A")
  const b = resultsOf(ran, "B")
  return [
    check("the run finished with no problem and one home restart", ran.result.problems.length === 0 && ran.result.restarted, ran.result.problems.join("; ")),
    check("A's first cell ran in its box while it was being made", inBox(ran, first), first),
    check("A's direct shell answers as the unboxed worker's", direct === (resultsOf(ran, "D")[0] ?? "missing") && !direct.includes("box:"), `A: ${direct}\nD: ${resultsOf(ran, "D")[0] ?? ""}`),
    check("A's cell's shell, write, read, edit, glob, grep and job ran in its box", inBox(ran, tools) && ["alpha", "w.txt", "beta", "job-ran"].every((word) => tools.includes(word)), tools),
    check("A's binding from its first cell is read in its next (the box's kernel kept it)", tools.includes('"kept":"42"'), tools),
    check("A's cell after the home restart ran", after.includes("after the restart"), after),
    check("A's kernel worker was carried in once, not again after the home restart", /newer than the first cell: \[[^\]]*\]/.test(resultsOf(ran, "A")[4] ?? "") && !/newer than the first cell: \[[^\]]*VERSION/.test(resultsOf(ran, "A")[4] ?? ""), resultsOf(ran, "A")[4] ?? ""),
    check("A's commit came home", ran.homeLog.split("\n").includes("box commit"), ran.homeLog),
    check("B's direct shell, write, read, edit, glob and grep ran in its box", b.length >= 6 && b.every((said) => !said.includes("box:")) && inBox(ran, b[0] ?? "") && (b[2] ?? "").includes("alpha") && (b[5] ?? "").includes("beta"), b.join("\n")),
  ]
}

/** The start whose setup limit is out of range (R): refused by name, before any box. */
export const refusedChecked = (ran: Ran): ReadonlyArray<Checked> => {
  const said = resultsOf(ran, "root").join("\n")
  return [check("a start with an out-of-range setup limit is refused by name, no box made", /refused R: .*setup/i.test(said), said.slice(-1200))]
}
