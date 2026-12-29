// The post-land step (`rift.postLand`): after every pushed land, merge upstream OpenCode into the fork and report the
// fork-update work that calls for. It checks nothing of the land: every test, repo law and owed acceptance file runs as
// a line of the merge check, before the push (scripts/merge-check.ts).
//
// First it makes what the merge's checks read ready (`Steps.ready`): the fork checkout moves to prime-look's commit, the
// one the hosts run (`syncFork`), and this workspace gets every package link bun.lock names (scripts/workspace-links.ts).
// When either cannot be, it runs nothing and says why.
//
// The rift plugin says how loaded the host is in RIFT_POST_LAND_LOAD (`loadOf`): `loaded` merges nothing; `settled`
// (also when absent: a run by hand does everything) and `forced` merge. A merge that moves prime-look ran the fork's own
// checks first (`forkChecks`), and makes every acceptance file due, so the next land's owed line runs them on the new head.
//
// On the Mac that owns the fork (`FORK_OWNER`) it fast-forwards prime-look to origin (`syncFork`),
// merges upstream/dev into it with `mergeUpstream` (the same merge, checks and report as
// `bun run daily`'s step 0, under the same lock), refreshes `upstream.json` for the TUI's corner,
// and writes one outcome line with the fork work (scripts/fork-work.ts) to stdout (the step's log), and
// to `RIFT_POST_LAND_REPORT` only when it needs action (`Report`): the report the land's session is woken
// with. A report that asks for nothing leaves that file empty, and the session is not woken. On any other host (the
// workbox) it merges nothing and says so. Under a land it holds the land's locks (mods/work/process/flock.ts): the checks
// lock for each change to prime-look, which the land's gate and accept read, and the accept lock for the fork's tests, so
// they never run beside an accept check.
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir, hostname } from "node:os"
import { dirname, join, resolve } from "node:path"
import * as BunServices from "@effect/platform-bun/BunServices"
import { Array as Arr, Effect, Option } from "effect"
import { upstreamFile } from "../mods/prime/update.ts"
import { exclusively, exclusivelySync } from "../mods/work/process/flock.ts"
import { type Fork, readyFork } from "./fork.ts"
import { type ForkWork, droppable, forkWork, forkLinks, forkWorkText, ghLookup } from "./fork-work.ts"
import { BRANCH, bunInstall, forkChecks, mergeUpstream, type Outcome, ownsFork, PREFER_UPSTREAM_RULE, staleCheckout, syncFork, UPSTREAM_BRANCH, UPSTREAM_REMOTE, upstreamReading, withUpstreamLock } from "./upstream.ts"
import { readyWorkspace } from "./workspace-links.ts"

/** What the step reaches, so a test runs it with no fork, no network and no push. */
export interface Steps {
  readonly host: string
  /** Makes the fork checkout and this workspace what the hosts run; answers why they are not, none when they are. */
  readonly ready: Effect.Effect<Option.Option<string>>
  /** prime-look's commit now. */
  readonly head: () => string
  /** Fast-forwards prime-look to origin's, under the land's checks lock when a land runs the step. */
  readonly sync: () => void| Promise<void>
  /** The merge, under the lock daily's step 0 takes too; none while daily holds it. */
  readonly merge: () => Promise<Outcome | undefined>
  /** Writes `upstream.json` again; answers its line. */
  readonly refresh: () => string
  /** The fork work after a merge tried from `before`; `full` adds the candidates and the lookups. */
  readonly work: (before: string, full: boolean) => Promise<ForkWork>
  /** The merge's report (conflict, red check). */
  readonly report: string
  /** The commit of the checkout the step runs in (the post-land workspace at main). */
  readonly checkout: () => string
}

/** The outcome's one line. */
export const outcomeLine = (outcome: Outcome, report: string): string => {
  switch (outcome.kind) {
    case "skipped":
      return `upstream: skipped (${outcome.reason}).`
    case "fetch-failed":
      return `upstream: fetching ${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH} failed (${outcome.error}); the next land tries again.`
    case "up-to-date":
      return `upstream: up to date; ${BRANCH} has every commit of ${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}.`
    case "would-merge":
      return `upstream: would merge ${outcome.commits} commits.`
    case "merged":
      return `upstream: merged ${outcome.commits} commits into ${BRANCH} (${outcome.from.slice(0, 10)} -> ${outcome.merge.slice(0, 10)}) and pushed ${BRANCH}; the next install builds it.`
    case "conflict":
      return `upstream: the merge conflicts in ${outcome.files.length} files (${outcome.files.join(", ")}); ${BRANCH} unchanged. Report: ${report}`
    case "red":
      return `upstream: the merge is red: ${outcome.check}; ${BRANCH} unchanged, the merge kept on daily/upstream-merge (${outcome.merge.slice(0, 10)}). Log: ${report}`
    case "stuck":
      return `upstream: the merge is green but did not land (${outcome.reason}); kept on daily/upstream-merge. Report: ${report}`
  }
}

/** The to-do an outcome hands the orchestrator, before the fork work. */
const outcomeWork = (outcome: Outcome, report: string): ReadonlyArray<string> => {
  switch (outcome.kind) {
    case "conflict":
      return [
        `- resolve the conflicts as a fork unit: a lane of the fork on a branch off ${BRANCH}, \`git merge ${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}\`, resolve ${outcome.files.join(", ")} preferring upstream (${PREFER_UPSTREAM_RULE}), the fork's checks green; the merge joins the next batch, whose one run checks and lands it. Report: ${report}`,
      ]
    case "red":
    case "stuck":
      return [`- make the merge land as a fork unit: start a fork lane from daily/upstream-merge (${outcome.merge.slice(0, 10)}), fix it, the merge joins the next batch, whose one run checks and lands it. Report: ${report}`]
    default:
      return []
  }
}

/** The upstream merge and its report. */
const upstream = Effect.fn("PostLand.upstream")(function* (steps: Steps) {
  yield* Effect.promise(async () => steps.sync())
  const before = steps.head()
  const merged = Option.fromUndefinedOr(yield* Effect.promise(steps.merge))
  if (Option.isNone(merged)) return { text: "upstream: skipped; bun run daily is merging upstream now, and the next land runs this again.", action: false }
  const outcome = merged.value
  const refreshed = steps.refresh()
  const tried = outcome.kind === "merged" || outcome.kind === "conflict" || outcome.kind === "red" || outcome.kind === "stuck"
  const work = yield* Effect.promise(() => steps.work(before, tried))
  const todo = [...outcomeWork(outcome, steps.report), ...forkWorkText(work)]
  const workLines = Arr.match(todo, { onEmpty: () => ["fork work: none."], onNonEmpty: (items) => ["fork work (report only; nothing dropped or asked yet):", ...items] })
  return { text: [outcomeLine(outcome, steps.report), refreshed, ...workLines].join("\n"), action: todo.length > 0 }
})

/** What `RIFT_POST_LAND_LOAD` allows (absent reads as `settled`, so the step run by hand does everything): `loaded` merges nothing, `settled` and `forced` merge. */
export type Load = "loaded" | "settled" | "forced"

/** Reads `RIFT_POST_LAND_LOAD`: absent, or anything but `loaded` and `forced`, is `settled`. */
export const loadOf = (word: string | undefined): Load => {
  if (word === "loaded" || word === "forced") return word
  return "settled"
}

/** A commit as the report names it: 12 hex. */
const short = (head: string) => head.slice(0, 12)

/**
 * The step's report, and whether it needs action: the step could not be made ready, or there is work for the
 * orchestrator (a conflict, a red or stuck merge, fork work). Only a report that needs action goes to the land,
 * which wakes the session on it; any other goes to the step's log alone.
 */
export interface Report {
  readonly text: string
  readonly action: boolean
}

/** What the step writes to RIFT_POST_LAND_REPORT, which the land wakes its session on: a report that needs action, else nothing. */
export const landReport = ({ text, action }: Report): string => Arr.filter([`${text}\n`], () => action).join("")

/** Runs the step at `load`; answers the report. */
export const postLand = (steps: Steps, load: Load = "settled"): Promise<string> => reportOf(steps, load).then((report) => report.text)

/** Runs the step at `load`; answers the report and whether it needs action. */
export const reportOf = (steps: Steps, load: Load = "settled"): Promise<Report> => Effect.runPromise(step(steps, load))

const step = Effect.fn("PostLand.step")(function* (steps: Steps, load: Load) {
  // Made ready on every host, whatever the load: the next batch's checks read this fork checkout.
  const unready = yield* steps.ready
  if (Option.isSome(unready)) return { text: `post-land: NOT RUN at ${short(steps.checkout())} on ${steps.host}: ${unready.value}\nThe step merged nothing; fix this first.`, action: true }
  if (!ownsFork(steps.host)) return { text: `post-land: nothing to do on ${steps.host}; the fork's owner merges upstream.`, action: false }
  if (load === "loaded") return { text: "upstream: waits for a settled host", action: false }
  return yield* upstream(steps)
})

/** The fork post-land works on: `OPENCODE_DEV`, checked (`readyFork`); unset, it throws `NO_FORK`, with no guessed default. */
export const landForkBy = (env: NodeJS.ProcessEnv, check: (dev: NodeJS.ProcessEnv[string]) => Fork): string => {
  const checked = check(env.OPENCODE_DEV)
  if ("problem" in checked) throw new Error(checked.problem)
  return checked.fork
}

export const landFork = (env: NodeJS.ProcessEnv): string => landForkBy(env, readyFork)

if (import.meta.main) {
  const home = homedir()
  const opencode = resolve(import.meta.dir, "..")
  const env = process.env
  const fork = landFork(env)
  const state = join(home, ".local/state/opencode-daily")
  const report = join(state, "upstream-conflict.md")
  /** A command run to its end, its output piped. */
  const run = (argv: ReadonlyArray<string>) => Bun.spawnSync([...argv], { cwd: opencode, stdout: "pipe", stderr: "pipe" })
  const git = (...args: ReadonlyArray<string>) => run(["git", "-C", fork, ...args]).stdout.toString().trim()
  // A fork move holds the checks lock and the fork lock, as `bun run daily`'s does (mods/work/process/landing.ts's `hostLocks`).
  const checksOnly = exclusivelySync(env.RIFT_LAND_CHECKS_LOCK || "")
  const forkLock = exclusivelySync(env.RIFT_LAND_FORK_LOCK || "")
  const checksLock = <A>(step: () => A): A => checksOnly(() => forkLock(step))
  const acceptLock = exclusively(env.RIFT_LAND_ACCEPT_LOCK || "")
  const log = console.log
  const checkout = () => run(["git", "rev-parse", "HEAD"]).stdout.toString().trim()
  const sync = () => void syncFork({ fork, dryRun: false, log })
  const link = Effect.sync(() => {
    const ran = run([process.execPath, "scripts/link-fork.ts"])
    return { ok: ran.exitCode === 0, err: ran.stderr.toString().trim() }
  })
  const done = await reportOf({
    ready: Effect.sync(() =>
      checksLock(() => {
        sync()
        return staleCheckout(fork)
      }),
    ).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => readyWorkspace({ root: opencode, install: Effect.sync(() => bunInstall(opencode, env)), link, log }),
          onSome: (why) => Effect.succeed(Option.some(why)),
        }),
      ),
      Effect.provide(BunServices.layer),
    ),
    checkout,
    host: hostname(),
    head: () => git("rev-parse", `refs/heads/${BRANCH}`),
    sync: () => checksLock(sync),
    merge: () =>
      withUpstreamLock(state, () =>
        mergeUpstream({
          fork,
          host: hostname(),
          skip: false,
          dryRun: false,
          checks: (dir) => acceptLock(() => forkChecks(opencode, fork)(dir)),
          landing: checksLock,
          worktree: join(state, "upstream-merge"),
          report,
          log,
        }),
      ),
    refresh: () => {
      const file = upstreamFile(home, env.XDG_STATE_HOME)
      const reading = upstreamReading(fork, report, false)
      if (reading === undefined) {
        rmSync(file, { force: true })
        return "upstream.json: removed (no upstream/dev to count against)."
      }
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, `${JSON.stringify(reading, null, 2)}\n`, { mode: 0o600 })
      return `upstream.json: ${reading.commits} commits past the fork's checkout${reading.blocked ? ", merge blocked" : ""}.`
    },
    work: async (before, full) => {
      const upstream = `refs/remotes/${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}`
      const input = { fork, branch: `refs/heads/${BRANCH}`, upstream, before, links: forkLinks, lookup: ghLookup() }
      return full ? forkWork(input) : { candidates: [], closed: [], unread: 0, droppable: droppable(input) }
    },
    report,
  }, loadOf(env.RIFT_POST_LAND_LOAD))
  const out = env.RIFT_POST_LAND_REPORT
  // The report goes to the step's log; only one that needs action goes to the land, and an empty one wakes no one.
  if (done.text !== "") log(done.text)
  if (out !== undefined && out !== "") writeFileSync(out, landReport(done))
}
