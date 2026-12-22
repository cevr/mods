// The plan the real-host law (real-host.test.ts) and the proofs (prove.ts, prove-agy.ts) run on the built host
// (testbeds/box/real-host.fixture.ts): the children, their scripts and the cells they run.
import { Schema } from "effect"
import type { Plan } from "../../testbeds/box/real-host.fixture.ts"

/** A string as a JavaScript string literal (JSON's quoting is JavaScript's). */
const quoted = Schema.encodeSync(Schema.fromJsonString(Schema.String))

/** What a tool answered, as text (a shell's answer is its handle, an object). */
export const SAID = "const said = (value) => (typeof value === \"string\" ? value : JSON.stringify(value))"

/** A cell that writes a file with node:fs where it runs, and says where its shell is. */
export const FIRST_CELL = [
  SAID,
  'import { writeFileSync } from "node:fs"',
  'writeFileSync("cell-made.txt", "made by the first cell\\n")',
  // A binding the next cell reads (the box's kernel keeps it), and a mark the last cell compares the worker's install to.
  "let kept = 41",
  'await tools.shell({ command: "touch \\"$HOME/first-cell-mark\\"", description: "mark" })',
  'said(await tools.shell({ command: "pwd", description: "where the cell is" }))',
].join(";\n")

/** A cell that calls every routed tool, job too, and answers what each said, as JSON. */
export const TOOLS_CELL = [
  SAID,
  "const out = {}",
  "out.kept = String(kept + 1)",
  'out.shell = said(await tools.shell({ command: "pwd", description: "where" }))',
  'out.write = said(await tools.write({ path: "w.txt", content: "alpha\\n" }))',
  'out.read = said(await tools.read({ path: "w.txt" }))',
  'out.edit = said(await tools.edit({ path: "w.txt", oldString: "alpha", newString: "beta" }))',
  'out.glob = said(await tools.glob({ pattern: "*.txt" }))',
  'out.grep = said(await tools.grep({ pattern: "beta" }))',
  'const started = said(await tools.job({ command: "pwd; echo job-ran" }))',
  'const id = (/job_[A-Za-z0-9_-]+/.exec(started) ?? ["none"])[0]',
  'out.job = started + "\\n" + said(await tools.job({ action: "wait", id, ms: 30000 }))',
  "JSON.stringify(out)",
].join(";\n")

/**
 * What in the box's worker folder is newer than the first cell's mark. A carry in writes VERSION last (worker.ts
 * INSTALL), so a worker carried in again names it; a version folder alone moved by its own use is not a second carry.
 */
export const SECOND_INSTALL = 'echo "newer than the first cell: [$(find "$HOME/.box/kernel" -mindepth 1 -maxdepth 1 -newer "$HOME/first-cell-mark" -exec basename {} \\; | tr "\\n" " ")]"'

export const COMMIT = "git add -A && git -c user.name=boxed -c user.email=boxed@example.invalid commit -q -m 'box commit' && git rev-parse HEAD"

/** What a plan adds: a size for every box (none: the plugin's), the agy child (the prove's). */
export interface PlanOptions {
  readonly limitMs: number
  readonly size?: { readonly vcpus: number; readonly memMib: number }
  readonly agy?: boolean
  /** A start with an out-of-range setup limit (R): refused by name, no box made. */
  readonly refusedStart?: boolean
}

/** The agy child's cell (the fake agy runs its prompt as its cell): where it runs, a job, a home-only tool (wake_list), a commit. */
export const AGY_CELL = [
  'import { writeFileSync } from "node:fs"',
  'writeFileSync("agy-cell.txt", "written by the boxed agy cell\\n")',
  'const shell = await tools.shell({ command: "pwd; hostname", description: "where" })',
  'const started = String(await tools.job({ command: "sleep 2; echo agy-job-$((40 + 2))" }))',
  'const id = (/job_[A-Za-z0-9_-]+/.exec(started) ?? ["none"])[0]',
  'const ended = String(await tools.job({ action: "wait", id, ms: 60000 }))',
  'const todo = String(await tools.wake_list({}))',
  `const commit = await tools.shell({ command: "git add agy-cell.txt && git -c user.name=agy -c user.email=agy@example.invalid commit -q -m 'agy commit' && echo committed", description: "commit" })`,
  '["where=" + process.cwd(), "shell=" + shell.output.replace(/\\n/g, " "), "job=" + ended.replace(/\\n/g, " "), "todo=" + todo.replace(/\\n/g, " "), "commit=" + commit.output.trim()].join("\\n")',
].join(";\n")

/** The agy child alone (prove-agy.ts): one box, no restart. */
export const agyPlanOf = (workspace: string, options: PlanOptions): Plan => ({
  // workspace: its own (the proofs' second workspace), as G's in planOf
  limitMs: options.limitMs,
  children: [{ agent: "agy", model: "antigravity/gemini-4-neon#high", prompt: AGY_CELL, box: { workspace, ...options.size }, script: { name: "G", steps: [] } }],
})

/** The children: A (a boxed worker), B (a boxed agent offered its tools directly), D (the worker unboxed), G (agy). */
export const planOf = (workspace: string, unit: string, options: PlanOptions, second = workspace): Plan => ({
  limitMs: options.limitMs,
  restartAt: "restart",
  // The home restarts once the other children are done, so a call of theirs is not cut by it.
  restartAfter: ["B", "D"],
  // and B handed back: a child whose turn ends as the home closes is not handed back after it (a Follow-up of this
  // unit: the base has it too), so the restart waits for B's box to go.
  // (and G's, when it runs: its turn ends on its own)
  restartAfterRemoves: 1 + Number(options.agy === true),
  agents: {
    "plain-tools": {
      mode: "subagent",
      description: "A scratch agent without the kernel: the host offers it its tools directly.",
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "kernel", resource: "*", effect: "deny" },
      ],
    },
  },
  children: [
    {
      agent: "worker",
      box: { workspace, unit, ...options.size },
      script: {
        name: "A",
        steps: [
          { tool: "kernel", input: { code: FIRST_CELL } },
          { tool: "shell", input: { command: "pwd", description: "a direct call" } },
          { tool: "kernel", input: { code: TOOLS_CELL } },
          { hold: "restart", tool: "kernel", input: { code: '"after the restart"' } },
          { tool: "kernel", input: { code: `${SAID};\nsaid(await tools.shell({ command: ${quoted(COMMIT)}, description: "commit" })) + "\\n" + said(await tools.shell({ command: ${quoted(SECOND_INSTALL)}, description: "installs since" }))` } },
          { text: "A: done" },
        ],
      },
    },
    {
      agent: "plain-tools",
      box: { workspace, ...options.size },
      script: {
        name: "B",
        steps: [
          { tool: "shell", input: { command: "pwd", description: "where" } },
          { tool: "write", input: { path: "w.txt", content: "alpha\n" } },
          { tool: "read", input: { path: "w.txt" } },
          { tool: "edit", input: { path: "w.txt", oldString: "alpha", newString: "beta" } },
          { tool: "glob", input: { pattern: "*.txt" } },
          { tool: "grep", input: { pattern: "beta" } },
          { text: "B: done" },
        ],
      },
    },
    {
      agent: "worker",
      script: { name: "D", steps: [{ tool: "shell", input: { command: "pwd", description: "a direct call" } }, { text: "D: done" }] },
    },
    ...[{ agent: "worker", refused: true, box: { workspace, setupTimeoutSeconds: 0, setup: "true" }, script: { name: "R", steps: [] } }].filter(() => options.refusedStart === true),
    ...[{ agent: "agy", model: "antigravity/gemini-4-neon#high", prompt: AGY_CELL, box: { workspace: second, ...options.size }, script: { name: "G", steps: [] } }].filter(() => options.agy === true),
  ],
})


/** A cell that says where its shell runs. */
export const WHERE_CELL = `${SAID};\nsaid(await tools.shell({ command: "pwd", description: "where" }))`

/** A cell that says where it runs and leaves the box's branch with no commit to carry home (its carry out fails). */
export const UNCARRIED_CELL = `${SAID};\nsaid(await tools.shell({ command: "pwd; git checkout -q --orphan nothing-to-carry", description: "where" }))`

/**
 * Boxed workers whose sessions are deleted after their first cell ran in the box, each box's carry out failing: E at
 * its hold (its turn still running), H once its turn ended (its hand-back under way).
 */
export const deletePlanOf = (workspace: string, limitMs: number): Plan => ({
  limitMs,
  deleteAtHold: { delete: "E" },
  deleteAfterDone: ["H"],
  children: [
    { agent: "worker", box: { workspace }, script: { name: "E", steps: [{ tool: "kernel", input: { code: UNCARRIED_CELL } }, { hold: "delete", text: "E: done" }] } },
    { agent: "worker", box: { workspace }, script: { name: "H", steps: [{ tool: "kernel", input: { code: UNCARRIED_CELL } }, { text: "H: done" }] } },
  ],
})

/**
 * The home killed while C's and F's boxes are being made, then started again: C's first cell is in flight at the kill
 * (the host ends it interrupted), its next two are made after the restart and run in its box; F's session is deleted
 * while the home is down.
 */
export const killedPlanOf = (workspace: string, limitMs: number): Plan => ({
  limitMs,
  stopWhenCreatingMs: 3_000,
  deleteWhileDown: ["F"],
  children: [
    { agent: "worker", box: { workspace }, script: { name: "C", steps: [{ tool: "kernel", input: { code: WHERE_CELL } }, { tool: "kernel", input: { code: WHERE_CELL } }, { tool: "kernel", input: { code: WHERE_CELL } }, { text: "C: done" }] } },
    { agent: "worker", box: { workspace }, script: { name: "F", steps: [{ tool: "kernel", input: { code: WHERE_CELL } }, { text: "F: done" }] } },
  ],
})
