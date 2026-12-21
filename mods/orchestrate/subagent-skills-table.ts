// The one table of skills an implementor, a verifier and a worker are offered, id to the description their prompt lists
// it by (subagent-skills.ts says how it is used). It imports no agents.json, which scripts/agents.ts writes from it: run
// `bun run agents` after an edit.
import { Record as Rec } from "effect"
import { immutable } from "./immutable.ts"

export const SUBAGENT_SKILLS: Readonly<Record<string, string>> = immutable({
  "code-review": 'Review a diff, branch, PR, API design, performance change or test suite, and clean it up when asked ("review", "deslop", "look over").',
  "writing-tests": "Write or change tests, including test-first features and bug fixes: which behavior, at which seam, and what not to test.",
  effect: "Write or review Effect v4 TypeScript: architecture, services, layers, schemas, errors, config, streams, HTTP, tests.",
  "diagnosing-bugs": "Find the cause of a hard bug, a flaky failure or a performance regression.",
  opencode: "OpenCode itself: configuration, V1 to V2 migration, plugins, SDK, server API, troubleshooting, its codebase.",
  "writing-for-agents": "Write or edit a skill, AGENTS.md or CLAUDE.md.",
  browse: "Any website or localhost page in the owner's logged-in Chrome: click, fill, screenshot, extract, test, record, capture network.",
  ui: "Build, review or polish an interface on web, Apple, Android or a terminal: components, theming, motion, accessibility, copy, a Figma design.",
  cli: "Design or review a command-line tool: commands, flags, output, errors, config, use by agents.",
  repo: "Read the source of an outside repo or package (GitHub, npm, PyPI, crates) with `okra repo`.",
  "codebase-design": "Design a module's interface: depth, seams, testability.",
  prototype: "Build a throwaway prototype to settle a logic or UI question.",
  pilotty: "Drive a terminal app (TUI) in a managed PTY: keys, snapshots, waits.",
  "create-pr": "Commit, push and open a pull request with proof that it works.",
  reclaim: "Free disk space on a Mac.",
})

/** The roles' skill permissions: none but the table's. The last rule that matches wins. */
export const SKILL_RULES = immutable([
  { action: "skill", resource: "*", effect: "deny" as const },
  ...Rec.keys(SUBAGENT_SKILLS).map((resource) => ({ action: "skill", resource, effect: "allow" as const })),
])
