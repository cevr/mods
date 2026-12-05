// The fork-update work an upstream merge calls for, as a short to-do the orchestrator acts on
// (scripts/post-land.ts puts it in a land's post-land report). It reports and never acts: no fork
// commit is dropped and no one is asked from here.
//
// - Prefer-upstream candidates: fork commits (`upstream..prime-look`, merges left out) whose added
//   lines upstream's new commits (`merge-base..upstream`, the commits this merge brings) also add in
//   the same file (files the fork's .gitattributes marks linguist-generated left out), and upstream's new commits that name an issue or PR
//   scripts/fork-links.json links to a fork change. Each is one to ask the owner about before dropping ours.
// - Linked issues and PRs (scripts/fork-links.json's `issues`) that upstream has closed or merged since,
//   read through `lookup` (gh in production).
// - Drop markers (scripts/fork-links.json's `drops`): a fork commit and the upstream PR that does what it does; the
//   fork commit is droppable once upstream holds the PR's commit (its subject or body names `#N`).
import { Schema } from "effect"
import declared from "./fork-links.json" with { type: "json" }

const decoder = new TextDecoder()
/** Runs git with `stdin` as its input (empty for the commands that read none). */
const gitWith = (stdin: string, dir: string, ...args: ReadonlyArray<string>) => {
  const ran = Bun.spawnSync(["git", "-C", dir, ...args], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  })
  return { ok: ran.exitCode === 0, out: decoder.decode(ran.stdout).trim() }
}
/** The Git operations consumed by the analysis, on the given checkout. */
type ReadGit = typeof gitWith

/** An upstream issue or PR filed for a fork change. */
const Linked = Schema.Struct({
  /** The fork change it is filed for. */
  what: Schema.String,
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  pr: Schema.Boolean,
  /** What would let the fork change move out (the fork rule's note), where one is known. */
  exit: Schema.optionalKey(Schema.String),
})
export type Linked = typeof Linked.Type

/** A fork commit to drop once an upstream PR merges. */
const DropMarker = Schema.Struct({
  commit: Schema.String.check(Schema.isPattern(/^[0-9a-f]{7,40}$/)),
  pr: Schema.Int.check(Schema.isGreaterThan(0)),
  what: Schema.String,
})
export type DropMarker = typeof DropMarker.Type

/** scripts/fork-links.json: the upstream issues and PRs filed for the fork's changes, and the fork commits marked to drop. */
export const ForkLinks = Schema.Struct({ issues: Schema.Array(Linked), drops: Schema.Array(DropMarker) })
export type ForkLinks = typeof ForkLinks.Type

/** scripts/fork-links.json, decoded; a malformed file throws at load. */
export const forkLinks: ForkLinks = Schema.decodeUnknownSync(ForkLinks)(declared)

/** The issues and PRs linked to fork changes. */
export const linkedIssues = (links: ForkLinks): ReadonlyArray<Linked> => links.issues

/** The fork commits marked to drop, each with its upstream PR. */
export const dropMarkers = (links: ForkLinks): ReadonlyArray<DropMarker> => links.drops

/** One commit of a `git log -p`: its subject, message and the lines it adds, per file. */
interface Commit {
  readonly hash: string
  readonly subject: string
  readonly message: string
  readonly added: ReadonlyMap<string, ReadonlySet<string>>
}

const COMMIT = "\u0001"
const FIELD = "\u0002"

/** A line worth matching: long enough, and not punctuation alone. */
const significant = (line: string) => line.length >= 8 && /[A-Za-z0-9]{3}/.test(line)

/** The commits of `range`, merges left out, with their added lines. */
const commits = (read: ReadGit, dir: string, range: string): ReadonlyArray<Commit> => {
  const log = read("", dir, "log", "--no-merges", "-p", "--unified=0", "--no-color", "--no-ext-diff", `--format=${COMMIT}%H${FIELD}%s${FIELD}%B${FIELD}`, range)
  if (!log.ok) return []
  return log.out
    .split(COMMIT)
    .filter((chunk) => chunk.trim() !== "")
    .map((chunk) => {
      const [hash = "", subject = "", message = "", patch = ""] = chunk.split(FIELD)
      const added = new Map<string, Set<string>>()
      let file: string | undefined
      for (const line of patch.split("\n")) {
        if (line.startsWith("+++ ")) {
          file = line === "+++ /dev/null" ? undefined : line.replace(/^\+\+\+ b\//, "")
          continue
        }
        if (file === undefined || !line.startsWith("+")) continue
        const text = line.slice(1).trim()
        if (!significant(text)) continue
        const lines = added.get(file) ?? new Set<string>()
        lines.add(text)
        added.set(file, lines)
      }
      return { hash, subject, message, added }
    })
}

/**
 * The files of `files` that the `.gitattributes` at `source` marks `linguist-generated` (the fork's
 * generated list: packages/protocol/openapi.json, the client's generated types). Both sides regenerate
 * them, so a line they share there says nothing about the change itself.
 */
const generated = (read: ReadGit, dir: string, source: string, files: ReadonlyArray<string>): ReadonlySet<string> => {
  if (files.length === 0) return new Set()
  const ran = read(files.join("\0"), dir, "check-attr", "-z", "--stdin", `--source=${source}`, "linguist-generated")
  if (!ran.ok) return new Set()
  const fields = ran.out.split("\0")
  const marked = new Set<string>()
  for (let at = 0; at + 2 < fields.length; at += 3) {
    const [file = "", , value = ""] = fields.slice(at, at + 3)
    if (value === "set" || value === "true") marked.add(file)
  }
  return marked
}

/** The commit with its generated files' lines left out. */
const authored = (commit: Commit, skip: ReadonlySet<string>): Commit => ({ ...commit, added: new Map([...commit.added].filter(([file]) => !skip.has(file))) })

/** Names `#n`, not a longer number starting with it. */
const names = (text: string, number: number) => new RegExp(`#${number}(?!\\d)`).test(text)

/** A fork commit upstream's new commits now also make. */
export interface Candidate {
  readonly fork: { readonly hash: string; readonly subject: string }
  readonly upstream: { readonly hash: string; readonly subject: string }
  /** Why: `<n> of its <m> added lines in <files>`, or the linked issue the upstream commit names. */
  readonly why: string
}

/** The state `lookup` answers for an upstream issue or PR. */
export interface Looked {
  readonly state: "open" | "closed" | "merged"
  readonly title: string
}

/** Reads an upstream issue or PR; nothing when it cannot be read. */
export type Lookup = (number: number) => Promise<Looked | undefined>

export interface ForkWorkInput {
  /** The fork checkout (any worktree of its repository). */
  readonly fork: string
  /** The fork's branch (`prime-look`), as it is now. */
  readonly branch: string
  /** Upstream's tip (`upstream/dev`), as merged or as tried. */
  readonly upstream: string
  /** The fork's branch before the merge: upstream's new commits are those it lacked. */
  readonly before: string
  /** The fork's upstream links (`forkLinks`). */
  readonly links: ForkLinks
  readonly lookup: Lookup
}

export interface ForkWork {
  readonly candidates: ReadonlyArray<Candidate>
  /** Linked issues and PRs upstream has closed or merged. */
  readonly closed: ReadonlyArray<Linked & Looked>
  /** How many linked issues and PRs `lookup` could not read. */
  readonly unread: number
  /** Drop-marked fork commits upstream's PR now covers; `merged` once the fork's branch holds upstream's commit. */
  readonly droppable: ReadonlyArray<DropMarker & { readonly by: string; readonly merged: boolean }>
}

/** Drop-marked fork commits still on the branch whose upstream PR is in `upstream`. Git only, no lookup. */
const droppableUsing = (input: Pick<ForkWorkInput, "fork" | "branch" | "upstream" | "links">, read: ReadGit): ForkWork["droppable"] =>
  dropMarkers(input.links).flatMap((marker) => {
    if (!read("", input.fork, "merge-base", "--is-ancestor", marker.commit, input.branch).ok) return []
    const found = read("", input.fork, "log", "--format=%H%x02%B%x01", "--fixed-strings", `--grep=#${marker.pr}`, input.upstream)
    const by = found.out
      .split("\u0001")
      .map((entry) => entry.trim().split("\u0002"))
      .find(([, message = ""]) => names(message, marker.pr))?.[0]
    if (by === undefined || by === "") return []
    return [{ ...marker, by, merged: read("", input.fork, "merge-base", "--is-ancestor", by, input.branch).ok }]
  })

export const droppable = (input: Parameters<typeof droppableUsing>[0]) => droppableUsing(input, gitWith)

export const forkWorkUsing = async (input: ForkWorkInput, read: ReadGit): Promise<ForkWork> => {
  const since = read("", input.fork, "merge-base", input.before, input.upstream).out
  const theirs = since === "" ? [] : commits(read, input.fork, `${since}..${input.upstream}`)
  const mine = commits(read, input.fork, `${input.upstream}..${input.branch}`)
  const skip = generated(read, input.fork, input.branch, [...new Set(mine.flatMap((commit) => [...commit.added.keys()]))])
  const fresh = theirs.map((commit) => authored(commit, skip))
  const ours = mine.map((commit) => authored(commit, skip))
  const linked = linkedIssues(input.links)
  const candidates: Array<Candidate> = []
  for (const fork of ours) {
    const lines = [...fork.added.values()].reduce((sum, set) => sum + set.size, 0)
    if (lines === 0) continue
    let best: { commit: Commit; shared: number; files: ReadonlyArray<string> } | undefined
    for (const commit of fresh) {
      let shared = 0
      const files: Array<string> = []
      for (const [file, added] of fork.added) {
        const theirs = commit.added.get(file)
        if (theirs === undefined) continue
        const both = [...added].filter((line) => theirs.has(line)).length
        if (both > 0) files.push(file)
        shared += both
      }
      if (shared >= Math.min(3, lines) && (best === undefined || shared > best.shared)) best = { commit, shared, files }
    }
    if (best !== undefined)
      candidates.push({
        fork: { hash: fork.hash, subject: fork.subject },
        upstream: { hash: best.commit.hash, subject: best.commit.subject },
        why: `${best.shared} of its ${lines} added lines in ${best.files.join(", ")}`,
      })
  }
  const markers = dropMarkers(input.links)
  for (const commit of fresh)
    for (const link of linked)
      if (names(commit.message, link.number) && !markers.some((marker) => marker.pr === link.number))
        candidates.push({ fork: { hash: "", subject: link.what }, upstream: { hash: commit.hash, subject: commit.subject }, why: `it names #${link.number}, filed for ${link.what}` })

  const looked = await Promise.all(
    [...new Map(linked.map((link) => [link.number, link])).values()].map(async (link) => ({ link, state: await input.lookup(link.number).catch(() => undefined) })),
  )
  return {
    candidates,
    closed: looked.flatMap(({ link, state }) => (state !== undefined && state.state !== "open" ? [{ ...link, ...state }] : [])),
    unread: looked.filter(({ state }) => state === undefined).length,
    droppable: droppableUsing(input, read),
  }
}

export const forkWork = (input: ForkWorkInput) => forkWorkUsing(input, gitWith)

const short = (hash: string) => hash.slice(0, 10)

/** The to-do lines, one per item; none when there is no fork work. */
export const forkWorkText = (work: ForkWork): ReadonlyArray<string> => [
  ...work.droppable.map((drop) =>
    drop.merged
      ? `- drop fork commit ${short(drop.commit)} (${drop.what || "marked in scripts/fork-links.json"}): upstream PR #${drop.pr} is merged into the fork (${short(drop.by)}). Revert ours in a fork Rift unit, and take its entry out of scripts/fork-links.json.`
      : `- fork commit ${short(drop.commit)} (${drop.what || "marked in scripts/fork-links.json"}) is droppable once upstream PR #${drop.pr} (${short(drop.by)}) is merged in: drop ours in the merge.`,
  ),
  ...work.candidates.map((candidate) =>
    candidate.fork.hash === ""
      ? `- prefer upstream? upstream ${short(candidate.upstream.hash)} "${candidate.upstream.subject}": ${candidate.why}. Ask the owner (ask_user_async) before dropping ours.`
      : `- prefer upstream? fork ${short(candidate.fork.hash)} "${candidate.fork.subject}" ~ upstream ${short(candidate.upstream.hash)} "${candidate.upstream.subject}": ${candidate.why}. Ask the owner (ask_user_async) before dropping ours.`,
  ),
  ...work.closed.map(
    (link) =>
      `- prefer upstream? upstream ${link.pr ? "PR" : "issue"} #${link.number} ("${link.title}"), filed for ${link.what}, is ${link.state}. Ask the owner (ask_user_async) before dropping ours, and update its entry in scripts/fork-links.json.`,
  ),
  ...(work.unread > 0 ? [`- ${work.unread} linked upstream issues or PRs could not be read (gh); their state is unchecked.`] : []),
]

/** Reads an issue or PR of anomalyco/opencode through gh. */
export const ghLookup =
  (repo = "anomalyco/opencode"): Lookup =>
  async (number) => {
    const child = Bun.spawn(["gh", "api", `repos/${repo}/issues/${number}`, "--jq", "[.state, .title, (.pull_request.merged_at // \"\")] | @tsv"], {
      stdout: "pipe",
      stderr: "pipe",
    })
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    if (code !== 0) return undefined
    const [state = "", title = "", merged = ""] = out.trim().split("\t")
    if (state !== "open" && state !== "closed") return undefined
    return { state: merged !== "" ? "merged" : state, title }
  }

