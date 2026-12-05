// The fork-work finder (scripts/fork-work.ts) on fixture repositories: an upstream with new commits
// and a fork branch with its own, never the real fork.
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { initScratchGit, spawnScratchGitSync } from "../tests/scratch-child.ts"
import { Schema } from "effect"
import { dropMarkers, ForkLinks, forkLinks, type ForkWorkInput, forkWorkUsing, forkWorkText, linkedIssues, type Lookup } from "./fork-work.ts"
import { hangGuard } from "../tests/hang-guard.ts"

/** The fork's links as scripts/fork-links.json holds them: issues and PRs filed for fork changes, and no drop yet. */
const LINKS: ForkLinks = {
  issues: [
    { what: "`ui.composerTab`", number: 59650, pr: false },
    { what: "`rowGap` `messageID`, the layout `gutter`", number: 61697, pr: false },
    { what: "`rowGap` `messageID`, the layout `gutter`", number: 61699, pr: true },
    { what: "shell `action` and handles", number: 63364, pr: false },
    { what: "shell `action` and handles", number: 62363, pr: false },
    { what: "shell `action` and handles", number: 60707, pr: true },
    { what: "form actions", number: 63363, pr: false },
  ],
  drops: [],
}
const NONE: ForkLinks = { issues: [], drops: [] }

const scratch = mkdtempSync(join(tmpdir(), "fork-work-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

/** The fixtures' git env: a fixed identity, and no global config. */
const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }
const sh = (dir: string, ...args: ReadonlyArray<string>) => {
  const ran = spawnScratchGitSync(dir, args, GIT_ENV)
  if (ran.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr.toString()}`)
  return ran.stdout.toString().trim()
}

const forkWork = (input: ForkWorkInput) => forkWorkUsing(input, (stdin, dir, ...args) => {
  const ran = spawnScratchGitSync(dir, args, GIT_ENV, stdin)
  return { ok: ran.exitCode === 0, out: ran.stdout.toString().trim() }
})

/** Writes `files` and commits them; answers the commit. */
const commit = (dir: string, message: string, files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  sh(dir, "add", "-A")
  sh(dir, "commit", "-q", "-m", message)
  return sh(dir, "rev-parse", "HEAD")
}

const WAIT = ["export const waitsOnOwnWork = (job: Job) => job.background.length > 0", "if (waitsOnOwnWork(job)) return yield* awaitBackground(job)", "const pending = job.background.filter((item) => item.running)"]

/**
 * A fork repository: `dev` is upstream, `prime-look` the fork. The fork adds a wait (later made by
 * upstream too) and a theme (upstream never touches); upstream then adds the wait and a fix naming
 * a linked issue and the drop marker's PR.
 */
const fixture = () => {
  const dir = mkdtempSync(join(scratch, "repo-"))
  initScratchGit(dir, ["-q", "-b", "dev"], GIT_ENV)
  commit(dir, "base", { "src/job.ts": "export {}\n", "src/theme.ts": "export {}\n" })
  sh(dir, "checkout", "-q", "-b", "prime-look")
  const wait = commit(dir, "feat: a subagent waits on its own background work", { "src/job.ts": `export {}\n${WAIT.join("\n")}\n` })
  const theme = commit(dir, "feat: the Prime theme's composer tab hook", { "src/theme.ts": "export {}\nexport const composerTab = (tab: Tab) => registerComposerTab(tab.id, tab)\n" })
  const before = sh(dir, "rev-parse", "HEAD")
  sh(dir, "checkout", "-q", "dev")
  const theirs = commit(dir, "fix(job): wait for background work (#63209)", { "src/job.ts": `export {}\n// upstream's\n${WAIT.join("\n")}\nexport const more = true\n` })
  const forms = commit(dir, "feat(tui): form actions\n\nCloses #63363.", { "src/form.ts": "export const formActions = ['submit', 'cancel', 'retry']\n" })
  commit(dir, "chore: unrelated", { "README.md": "hello upstream readers\n" })
  sh(dir, "checkout", "-q", "prime-look")
  return { dir, wait, theme, before, theirs, forms, links: { ...LINKS, drops: [{ commit: wait.slice(0, 10), pr: 63209, what: "a subagent waiting on its own background work" }] } }
}

const lookup =
  (states: Record<number, "open" | "closed" | "merged">): Lookup =>
  async (number) =>
    states[number] === undefined ? undefined : { state: states[number], title: `title ${number}` }

describe("scripts/fork-links.json", () => {
  test("decodes, and linkedIssues and dropMarkers read it as it is", () => {
    expect(forkLinks.issues.length).toBeGreaterThan(0)
    expect(linkedIssues(forkLinks)).toEqual(forkLinks.issues)
    expect(dropMarkers(forkLinks)).toEqual(forkLinks.drops)
    expect(linkedIssues(NONE)).toEqual([])
  })

  test("its schema refuses a drop with no commit hash and a number that is not a positive integer", () => {
    const decode = Schema.decodeUnknownExit(ForkLinks)
    expect(decode({ issues: [], drops: [{ commit: "FORKWAIT", pr: 63209, what: "a wait" }] })._tag).toBe("Failure")
    expect(decode({ issues: [{ what: "a slot", number: 1.5, pr: false }], drops: [] })._tag).toBe("Failure")
    expect(decode({ issues: [{ what: "a slot", number: 61729, pr: false }], drops: [{ commit: "80da76e442", pr: 63209, what: "a wait" }] })._tag).toBe("Success")
  })

  test("an issue's exit, what would let its fork change move out, decodes; a non-string one is refused", () => {
    const decode = Schema.decodeUnknownSync(ForkLinks)
    const exit = "it moves out once OpenCode publishes a slot for that box"
    expect(decode({ issues: [{ what: "a slot", number: 63362, pr: false, exit }], drops: [] }).issues[0]?.exit).toBe(exit)
    expect(Schema.decodeUnknownExit(ForkLinks)({ issues: [{ what: "a slot", number: 63362, pr: false, exit: 1 }], drops: [] })._tag).toBe("Failure")
    expect(forkLinks.issues.find((link) => link.number === 63362)?.exit).toBe(exit)
  })
})

describe("forkWork on a fixture fork", () => {
  test("after a merge: the fork commit upstream now makes is a candidate, an untouched one is not; a linked issue an upstream commit names, the closed and merged links, and the drop-marked commit droppable", async () => {
    const made = fixture()
    sh(made.dir, "merge", "-q", "--no-edit", "-X", "theirs", "dev")
    const work = await forkWork({
      fork: made.dir,
      branch: "prime-look",
      upstream: "dev",
      before: made.before,
      links: made.links,
      lookup: lookup({ 59650: "open", 61697: "open", 61699: "merged", 63364: "open", 62363: "open", 60707: "open", 63363: "closed" }),
    })
    expect(work.candidates).toEqual([
      {
        fork: { hash: made.wait, subject: "feat: a subagent waits on its own background work" },
        upstream: { hash: made.theirs, subject: "fix(job): wait for background work (#63209)" },
        why: "3 of its 3 added lines in src/job.ts",
      },
      { fork: { hash: "", subject: "form actions" }, upstream: { hash: made.forms, subject: "feat(tui): form actions" }, why: "it names #63363, filed for form actions" },
    ])
    expect(work.closed.map((link) => [link.number, link.state])).toEqual([
      [61699, "merged"],
      [63363, "closed"],
    ])
    expect(work.unread).toBe(0)
    expect(work.droppable).toEqual([{ commit: made.wait.slice(0, 10), pr: 63209, what: "a subagent waiting on its own background work", by: made.theirs, merged: true }])
    const text = forkWorkText(work)
    expect(text[0]).toStartWith(`- drop fork commit ${made.wait.slice(0, 10)} (a subagent waiting on its own background work): upstream PR #63209 is merged into the fork`)
    expect(text.filter((line) => line.startsWith("- prefer upstream?"))).toHaveLength(4)
    expect(text.some((line) => line.includes(made.theme.slice(0, 10)))).toBe(false)
  }, hangGuard("local-fixture"))

  test("after a conflict (nothing merged): the same candidates against the commits tried, the marked commit droppable once the merge lands; a lookup that fails is counted, not fatal", async () => {
    const made = fixture()
    const work = await forkWork({ fork: made.dir, branch: "prime-look", upstream: "dev", before: made.before, links: made.links, lookup: async () => undefined })
    expect(work.candidates.map((candidate) => candidate.upstream.hash)).toEqual([made.theirs, made.forms])
    expect(work.droppable).toEqual([expect.objectContaining({ by: made.theirs, merged: false })])
    expect(work.closed).toEqual([])
    expect(work.unread).toBe(7)
    expect(forkWorkText(work).at(-1)).toBe("- 7 linked upstream issues or PRs could not be read (gh); their state is unchecked.")
  }, hangGuard("local-fixture"))

  test("lines shared only in files the fork's .gitattributes marks linguist-generated make no candidate", () => {
    const dir = mkdtempSync(join(scratch, "repo-"))
    initScratchGit(dir, ["-q", "-b", "dev"], GIT_ENV)
    const SCHEMA = ['"McpConnected": {', '"type": "object",', '"required": ["server", "status"],', '"$ref": "#/components/schemas/McpStatus"']
    commit(dir, "base", {
      ".gitattributes": "packages/protocol/openapi.json linguist-generated\npackages/client/src/promise/generated/** linguist-generated\n",
      "packages/protocol/openapi.json": "{}\n",
      "packages/client/src/promise/generated/types.ts": "export {}\n",
      "src/mcp.ts": "export {}\n",
    })
    sh(dir, "checkout", "-q", "-b", "prime-look")
    commit(dir, "feat: the fork's MCP status route", {
      "packages/protocol/openapi.json": `${SCHEMA.join("\n")}\n`,
      "packages/client/src/promise/generated/types.ts": "export type McpConnected = { server: string; status: McpStatus }\n",
      "src/mcp.ts": "export const forkStatus = (server: Server) => server.status\n",
    })
    const before = sh(dir, "rev-parse", "HEAD")
    sh(dir, "checkout", "-q", "dev")
    commit(dir, "feat(core): publish MCP events on the bus (#63261)", {
      "packages/protocol/openapi.json": `${SCHEMA.join("\n")}\n"extra": true\n`,
      "packages/client/src/promise/generated/types.ts": "export type McpConnected = { server: string; status: McpStatus }\n",
      "src/mcp.ts": "export const publishOnBus = (event: McpEvent) => bus.publish(event)\n",
    })
    sh(dir, "checkout", "-q", "prime-look")
    return expect(forkWork({ fork: dir, branch: "prime-look", upstream: "dev", before, links: NONE, lookup: lookup({}) })).resolves.toMatchObject({ candidates: [] })
  }, hangGuard("local-fixture"))

  test("nothing new upstream and no marker: no fork work", async () => {
    const made = fixture()
    sh(made.dir, "merge", "-q", "--no-edit", "-X", "theirs", "dev")
    const after = sh(made.dir, "rev-parse", "HEAD")
    const work = await forkWork({ fork: made.dir, branch: "prime-look", upstream: "dev", before: after, links: NONE, lookup: lookup({}) })
    expect(work).toEqual({ candidates: [], closed: [], unread: 0, droppable: [] })
    expect(forkWorkText(work)).toEqual([])
  }, hangGuard("local-fixture"))
})
